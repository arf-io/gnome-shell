// READ THIS FIRST
// Background handling is a maze of objects, both objects in this file, and
// also objects inside Mutter. They all have a role.
//
// BackgroundManager
//   The only object that other parts of GNOME Shell deal with; a
//   BackgroundManager creates background actors and adds them to
//   the specified container. When the background is changed by the
//   user it will fade out the old actor and fade in the new actor.
//   (This is separate from the fading for an animated background,
//   since using two actors is quite inefficient.)
//
// BackgroundTextureCache
//   Shell-side cache from filename to CoglTexture. Handles image loading
//   using glycin, creates textures, and manages GL video memory purge events.
//
// BackgroundSource
//   An object that is created for each GSettings schema (separate
//   settings schemas are used for the lock screen and main background),
//   and holds a reference to shared Background objects.
//
// MetaBackground
//   Holds the specification of a background - a background color
//   or gradient and one or two textures blended together.
//
// Background
//   JS delegate object that connects a MetaBackground to the GSettings
//   schema for the background. Loads images via BackgroundTextureCache
//   and provides textures to MetaBackground.
//
// Animation
//   A helper object that handles loading a XML-based animation; it is a
//   wrapper for GnomeDesktop.BGSlideShow
//
// MetaBackgroundActor
//   An actor that draws the background for a single monitor
//
// BackgroundCache
//   A cache of Settings schema => BackgroundSource and of a single Animation.
//   Also used to share file monitors.
//
// A static image, background color or gradient is relatively straightforward. The
// calling code creates a separate BackgroundManager for each monitor. Since they
// are created for the same GSettings schema, they will use the same BackgroundSource
// object, which provides a single Background and correspondingly a single
// MetaBackground object.
//
// BackgroundManager               BackgroundManager
//        |        \               /        |
//        |         BackgroundSource        |        looked up in BackgroundCache
//        |                |                |
//        |            Background           |
//        |                |                |
//   MetaBackgroundActor   |    MetaBackgroundActor
//         \               |               /
//          `------- MetaBackground ------'
//                         |
//                   CoglTexture                 looked up in BackgroundTextureCache
//
// The animated case is trickier because the animation XML file can specify different
// files for different monitor resolutions and aspect ratios. For this reason,
// the BackgroundSource provides different Background objects that share a single
// Animation object, which tracks the animation, but use different MetaBackground
// objects. In the common case, the different MetaBackground objects will be created
// for the same filename and look up the *same* CoglTexture object, so there is
// little wasted memory:
//
// BackgroundManager               BackgroundManager
//        |        \               /        |
//        |         BackgroundSource        |        looked up in BackgroundCache
//        |             /      \            |
//        |     Background   Background     |
//        |       |     \      /   |        |
//        |       |    Animation   |        |        looked up in BackgroundCache
// MetaBackgroundA|tor           Me|aBackgroundActor
//         \      |                |       /
//      MetaBackground           MetaBackground
//                 \                 /
//                   CoglTexture                 looked up in BackgroundTextureCache
//                   CoglTexture
//
// But the case of different filenames and different background images
// is possible as well:
//                        ....
//      MetaBackground              MetaBackground
//             |                          |
//        CoglTexture                CoglTexture
//        CoglTexture                CoglTexture

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GDesktopEnums from 'gi://GDesktopEnums';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Glycin from 'gi://Gly';
import GnomeBG from 'gi://GnomeBG';
import GnomeDesktop from 'gi://GnomeDesktop';
import Meta from 'gi://Meta';
import * as Signals from '../misc/signals.js';
import * as Config from '../misc/config.js';
import * as DynamicWallpaper from '../misc/dynamicWallpaper.js';

import * as LoginManager from '../misc/loginManager.js';
import * as LiveWallpaper from './liveWallpaper.js';
import * as Main from './main.js';
import * as Params from '../misc/params.js';

const DEFAULT_BACKGROUND_COLOR = new Cogl.Color({red: 40, green: 40, blue: 40, alpha: 255});

const BACKGROUND_SCHEMA = 'org.gnome.desktop.background';
const PRIMARY_COLOR_KEY = 'primary-color';
const SECONDARY_COLOR_KEY = 'secondary-color';
const COLOR_SHADING_TYPE_KEY = 'color-shading-type';
const BACKGROUND_STYLE_KEY = 'picture-options';
const PICTURE_URI_KEY = 'picture-uri';
const PICTURE_URI_DARK_KEY = 'picture-uri-dark';

const INTERFACE_SCHEMA = 'org.gnome.desktop.interface';
const COLOR_SCHEME_KEY = 'color-scheme';

// the look's: one picture per equal part of the day, or each at its own time
const PACE_SCHEMA = 'org.arch-mac.look.wallpaper';

function _getPaceSettings() {
    const schema = Gio.SettingsSchemaSource.get_default().lookup(PACE_SCHEMA, true);
    // a schema or key that is missing would end the Shell, not raise
    return schema?.has_key('pace') ? new Gio.Settings({settings_schema: schema}) : null;
}

export const FADE_ANIMATION_TIME = 1000;

// These parameters affect how often we redraw.
// The first is how different (percent crossfaded) the slide show
// has to look before redrawing and the second is the minimum
// frequency (in seconds) we're willing to wake up
const ANIMATION_OPACITY_STEP_INCREMENT = 4.0;
const ANIMATION_MIN_WAKEUP_INTERVAL = 1.0;

let _backgroundCache = null;
let _backgroundTextureCache = null;

function _fileEqual0(file1, file2) {
    if (file1 === file2)
        return true;

    if (!file1 || !file2)
        return false;

    return file1.equal(file2);
}

class BackgroundCache extends Signals.EventEmitter {
    constructor() {
        super();

        this._fileMonitors = {};
        this._backgroundSources = {};
        this._animations = {};
    }

    monitorFile(file) {
        const key = file.hash();
        if (this._fileMonitors[key])
            return;

        const monitor = file.monitor(Gio.FileMonitorFlags.NONE, null);
        monitor.connect('changed',
            (obj, theFile, otherFile, eventType) => {
                // Ignore CHANGED and CREATED events, since in both cases
                // we'll get a CHANGES_DONE_HINT event when done.
                if (eventType !== Gio.FileMonitorEvent.CHANGED &&
                    eventType !== Gio.FileMonitorEvent.CREATED)
                    this.emit('file-changed', file);
            });

        this._fileMonitors[key] = monitor;
    }

    getAnimation(params) {
        params = Params.parse(params, {
            file: null,
            settingsSchema: null,
            onLoaded: null,
        });

        let animation = this._animations[params.settingsSchema];
        if (animation && _fileEqual0(animation.file, params.file)) {
            if (params.onLoaded) {
                const id = GLib.idle_add_once(GLib.PRIORITY_DEFAULT, () => {
                    params.onLoaded(this._animations[params.settingsSchema]);
                });
                GLib.Source.set_name_by_id(id, '[gnome-shell] params.onLoaded');
            }
            return;
        }

        animation = new Animation({file: params.file});

        animation.load_async(null, () => {
            this._animations[params.settingsSchema] = animation;

            if (params.onLoaded) {
                const id = GLib.idle_add_once(GLib.PRIORITY_DEFAULT, () => {
                    params.onLoaded(this._animations[params.settingsSchema]);
                });
                GLib.Source.set_name_by_id(id, '[gnome-shell] params.onLoaded');
            }
        });
    }

    getBackgroundSource(layoutManager, settingsSchema) {
        // The layoutManager is always the same one; we pass in it since
        // Main.layoutManager may not be set yet

        if (!(settingsSchema in this._backgroundSources)) {
            this._backgroundSources[settingsSchema] = new BackgroundSource(layoutManager, settingsSchema);
            this._backgroundSources[settingsSchema]._useCount = 1;
        } else {
            this._backgroundSources[settingsSchema]._useCount++;
        }

        return this._backgroundSources[settingsSchema];
    }

    releaseBackgroundSource(settingsSchema) {
        if (settingsSchema in this._backgroundSources) {
            const source = this._backgroundSources[settingsSchema];
            source._useCount--;
            if (source._useCount === 0) {
                delete this._backgroundSources[settingsSchema];
                source.destroy();
            }
        }
    }
}

/**
 * @returns {BackgroundCache}
 */
function getBackgroundCache() {
    if (!_backgroundCache)
        _backgroundCache = new BackgroundCache();
    return _backgroundCache;
}

class BackgroundTextureCache {
    constructor() {
        this._textures = new Map(); // uri -> {texture, colorState}
    }

    async load(file, cancellable) {
        const uri = file.get_uri();

        if (this._textures.has(uri))
            return this._textures.get(uri);

        // Load image using glycin
        const [frameData, colorState] = await this._loadGlycinFrame(file, cancellable);

        // Create CoglTexture from glycin frame data
        const texture = this._createTexture(frameData);

        const entry = {texture, colorState};
        this._textures.set(uri, entry);
        return entry;
    }

    async _loadGlycinFrame(file, cancellable) {
        const stream = await file.read_async(GLib.PRIORITY_DEFAULT, cancellable);
        const loader = Glycin.Loader.new_for_stream(stream);

        loader.set_accepted_memory_formats(
            Glycin.MemoryFormatSelection.B8G8R8A8_PREMULTIPLIED |
            Glycin.MemoryFormatSelection.A8R8G8B8_PREMULTIPLIED |
            Glycin.MemoryFormatSelection.R8G8B8A8_PREMULTIPLIED |
            Glycin.MemoryFormatSelection.B8G8R8A8 |
            Glycin.MemoryFormatSelection.A8R8G8B8 |
            Glycin.MemoryFormatSelection.R8G8B8A8 |
            Glycin.MemoryFormatSelection.A8B8G8R8 |
            Glycin.MemoryFormatSelection.R8G8B8 |
            Glycin.MemoryFormatSelection.B8G8R8 |
            Glycin.MemoryFormatSelection.R16G16B16A16_PREMULTIPLIED |
            Glycin.MemoryFormatSelection.R16G16B16A16 |
            Glycin.MemoryFormatSelection.R16G16B16A16_FLOAT |
            Glycin.MemoryFormatSelection.R32G32B32A32_FLOAT_PREMULTIPLIED |
            Glycin.MemoryFormatSelection.R32G32B32A32_FLOAT
        );

        const image = loader.load();
        const frame = image.next_frame();

        const width = frame.get_width();
        const height = frame.get_height();
        const stride = frame.get_stride();
        const bytes = frame.get_buf_bytes();
        const format = frame.get_memory_format();
        const cicp = frame.get_color_cicp();

        let colorState = null;
        if (cicp) {
            const clutterCicp = new Clutter.Cicp({
                primaries: cicp.color_primaries,
                transfer: cicp.transfer_characteristics,
                matrix_coefficients: cicp.matrix_coefficients,
                video_full_range_flag: cicp.video_full_range_flag,
            });

            try {
                const clutterContext = global.stage.context;
                colorState = Clutter.ColorStateParams.new_from_cicp(clutterContext, clutterCicp);
            } catch (e) {
                logError(e, 'Failed to create color state from CICP');
            }
        }

        return [{width, height, stride, bytes, format}, colorState];
    }

    _glyMemoryFormatToCogl(format) {
        switch (format) {
        case Glycin.MemoryFormat.B8G8R8A8_PREMULTIPLIED:
            return Cogl.PixelFormat.BGRA_8888_PRE;
        case Glycin.MemoryFormat.A8R8G8B8_PREMULTIPLIED:
            return Cogl.PixelFormat.ARGB_8888_PRE;
        case Glycin.MemoryFormat.R8G8B8A8_PREMULTIPLIED:
            return Cogl.PixelFormat.RGBA_8888_PRE;
        case Glycin.MemoryFormat.B8G8R8A8:
            return Cogl.PixelFormat.BGRA_8888;
        case Glycin.MemoryFormat.A8R8G8B8:
            return Cogl.PixelFormat.ARGB_8888;
        case Glycin.MemoryFormat.R8G8B8A8:
            return Cogl.PixelFormat.RGBA_8888;
        case Glycin.MemoryFormat.A8B8G8R8:
            return Cogl.PixelFormat.ABGR_8888;
        case Glycin.MemoryFormat.R8G8B8:
            return Cogl.PixelFormat.RGB_888;
        case Glycin.MemoryFormat.B8G8R8:
            return Cogl.PixelFormat.BGR_888;
        case Glycin.MemoryFormat.R16G16B16A16_PREMULTIPLIED:
            return Cogl.PixelFormat.RGBA_16161616_PRE;
        case Glycin.MemoryFormat.R16G16B16A16:
            return Cogl.PixelFormat.RGBA_16161616;
        case Glycin.MemoryFormat.R16G16B16A16_FLOAT:
            return Cogl.PixelFormat.RGBA_FP_16161616;
        case Glycin.MemoryFormat.R32G32B32A32_FLOAT_PREMULTIPLIED:
            return Cogl.PixelFormat.RGBA_FP_32323232_PRE;
        case Glycin.MemoryFormat.R32G32B32A32_FLOAT:
            return Cogl.PixelFormat.RGBA_FP_32323232;
        default:
            throw new Error(`Unsupported glycin memory format: ${format}`);
        }
    }

    _createTexture(frameData) {
        const {width, height, stride, bytes, format} = frameData;

        const coglFormat = this._glyMemoryFormatToCogl(format);
        const data = bytes.get_data();
        const clutterContext = global.stage.context;
        const clutterBackend = clutterContext.get_backend();
        const ctx = clutterBackend.get_cogl_context();

        const hasAlpha = Glycin.memory_format_has_alpha(format);
        const components = hasAlpha
            ? Cogl.TextureComponents.RGBA
            : Cogl.TextureComponents.RGB;

        let texture = Cogl.Texture2D.new_with_size(ctx, width, height);
        texture.set_components(components);

        // Try to allocate
        // if it fails (texture too large), use sliced
        try {
            texture.allocate();
        } catch {
            texture = Cogl.Texture2DSliced.new_with_size(ctx, width, height, Cogl.TEXTURE_MAX_WASTE);
            texture.set_components(components);
        }

        if (!texture.set_data(coglFormat, stride, data, 0))
            throw new Error('Failed to set texture data');

        return texture;
    }

    purge(file) {
        this._textures.delete(file.get_uri());
    }
}

/**
 * @returns {BackgroundTextureCache}
 */
function getBackgroundTextureCache() {
    if (!_backgroundTextureCache)
        _backgroundTextureCache = new BackgroundTextureCache();
    return _backgroundTextureCache;
}

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

const DYNAMIC_TOOL = 'gnome-shell-dynamic-wallpaper';
const DYNAMIC_TOOL_TIMEOUT_S = 120;

// Runs the dynamic (HEIC) wallpaper tool out of process: decoding a 6K frame
// takes a second and over 200 MB, so it never happens in the compositor, and
// decodes run one at a time and are shared between backgrounds.
class DynamicFrameCache {
    constructor() {
        this._pending = new Map(); // output path -> Promise
        this._queue = Promise.resolve();
        this._dir = GLib.build_filenamev([GLib.get_user_cache_dir(),
            'gnome-shell', 'dynamic-wallpapers']);
    }

    get toolPath() {
        // Like the perf helper, run it from the build directory in tests
        const path = GLib.getenv('GNOME_SHELL_BUILDDIR') ?? Config.LIBEXECDIR;
        return GLib.build_filenamev([path, DYNAMIC_TOOL]);
    }

    async _run(args, cancellable) {
        const proc = Gio.Subprocess.new([this.toolPath, ...args],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
        const timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
            DYNAMIC_TOOL_TIMEOUT_S, () => {
                proc.force_exit();
                return GLib.SOURCE_REMOVE;
            });
        try {
            const [stdout, stderr] = await proc.communicate_utf8_async(null, cancellable);
            if (!proc.get_successful())
                throw new Error(stderr?.trim() || `${DYNAMIC_TOOL} failed`);
            return stdout;
        } finally {
            GLib.source_remove(timeoutId);
        }
    }

    async getInfo(file, cancellable) {
        const stdout = await this._run(['info', file.get_path()], cancellable);
        const info = JSON.parse(stdout);
        info.key = await this.getKey(file, cancellable);
        return info;
    }

    // Another key means another file under the same name
    async getKey(file, cancellable) {
        const fileInfo = await file.query_info_async('time::modified,standard::size',
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, cancellable);
        return GLib.compute_checksum_for_string(GLib.ChecksumType.SHA1,
            `${file.get_uri()}\n${fileInfo.get_modification_date_time()?.to_unix()}\n` +
            `${fileInfo.get_size()}`, -1);
    }

    /**
     * @param {Gio.File} file the HEIF file
     * @param {object} info the result of getInfo()
     * @param {number} index the frame to decode
     * @param {number} width
     * @param {number} height
     * @returns {Promise<Gio.File>} the frame as a PNG covering width x height
     */
    decode(file, info, index, width, height) {
        const dir = GLib.build_filenamev([this._dir, info.key]);
        const path = GLib.build_filenamev([dir, `frame-${index}-${width}x${height}.png`]);
        const out = Gio.File.new_for_path(path);

        if (this._pending.has(path))
            return this._pending.get(path);

        const promise = this._queue.then(async () => {
            if (out.query_exists(null))
                return out;
            GLib.mkdir_with_parents(dir, 0o700);
            await this._run(['decode', file.get_path(), `${index}`, `${width}`, `${height}`, path], null);
            return out;
        });
        this._queue = promise.catch(() => {});
        this._pending.set(path, promise);
        promise.finally(() => this._pending.delete(path)).catch(() => {});
        return promise;
    }
}

let _dynamicFrameCache = null;

function getDynamicFrameCache() {
    if (!_dynamicFrameCache)
        _dynamicFrameCache = new DynamicFrameCache();
    return _dynamicFrameCache;
}

const Background = GObject.registerClass({
    Signals: {'loaded': {}, 'bg-changed': {}},
}, class Background extends Meta.Background {
    _init(params) {
        params = Params.parse(params, {
            monitorIndex: 0,
            layoutManager: Main.layoutManager,
            settings: null,
            file: null,
            style: null,
            still: false,
            liveSibling: null,
        });

        super._init({meta_display: global.display});

        this._settings = params.settings;
        this._file = params.file;
        this._style = params.style;
        // A still background (lock screen) shows a live wallpaper as a copy of
        // the frame its live sibling (the desktop's) currently shows.
        this._still = params.still;
        this._liveSibling = params.liveSibling;
        this._live = null;
        this._monitorIndex = params.monitorIndex;
        this._layoutManager = params.layoutManager;
        this._fileWatches = {};
        this._cancellable = new Gio.Cancellable();
        this.isLoaded = false;

        this._interfaceSettings = new Gio.Settings({schema_id: INTERFACE_SCHEMA});
        this._paceSettings = _getPaceSettings();
        // at once, without logging out
        this._paceSettings?.connectObject('changed::pace',
            () => this._refreshAnimation(), this);

        this._clock = new GnomeDesktop.WallClock();
        this._clock.connectObject('notify::timezone',
            () => {
                if (this._animation)
                    this._loadAnimation(this._animation.file);
                else if (this._dynamic)
                    this._refreshAnimation();
            }, this);

        const loginManager = LoginManager.getLoginManager();
        loginManager.connectObject('prepare-for-sleep',
            (lm, aboutToSuspend) => {
                if (aboutToSuspend)
                    return;
                this._refreshAnimation();
            }, this);

        this._settings.connectObject('changed',
            this._emitChangedSignal.bind(this), this);

        this._interfaceSettings.connectObject(`changed::${COLOR_SCHEME_KEY}`,
            this._emitChangedSignal.bind(this), this);

        this._load();
    }

    destroy() {
        this._cancellable.cancel();
        this._removeAnimationTimeout();
        this._removeDynamicTimeout();
        LiveWallpaper.getManager().disconnectObject(this);

        if (this._live && !this._still)
            this._stopLive();

        let i;
        const keys = Object.keys(this._fileWatches);
        for (i = 0; i < keys.length; i++)
            this._cache.disconnect(this._fileWatches[keys[i]]);

        this._fileWatches = null;

        this._clock.disconnectObject(this);
        this._clock = null;

        LoginManager.getLoginManager().disconnectObject(this);
        this._settings.disconnectObject(this);
        this._interfaceSettings.disconnectObject(this);
        this._paceSettings?.disconnectObject(this);

        if (this._changedIdleId) {
            GLib.source_remove(this._changedIdleId);
            this._changedIdleId = 0;
        }
    }

    _emitChangedSignal() {
        if (this._changedIdleId)
            return;

        this._changedIdleId = GLib.idle_add_once(GLib.PRIORITY_DEFAULT, () => {
            this._changedIdleId = 0;
            this.emit('bg-changed');
        });
        GLib.Source.set_name_by_id(this._changedIdleId,
            '[gnome-shell] Background._emitChangedSignal');
    }

    updateResolution() {
        if (this._animation || this._dynamic)
            this._refreshAnimation();
    }

    _refreshAnimation() {
        if (this._dynamic) {
            this._updateDynamic().catch(logError);
            return;
        }

        if (!this._animation)
            return;

        this._removeAnimationTimeout();
        this._updateAnimation();
    }

    _setLoaded() {
        if (this.isLoaded)
            return;

        this.isLoaded = true;
        if (this._cancellable?.is_cancelled())
            return;

        const id = GLib.idle_add_once(GLib.PRIORITY_DEFAULT, () => {
            this.emit('loaded');
        });
        GLib.Source.set_name_by_id(id, '[gnome-shell] Background._setLoaded Idle');
    }

    _loadPattern() {
        let colorString = this._settings.get_string(PRIMARY_COLOR_KEY);
        const [, color] = Cogl.Color.from_string(colorString);
        colorString = this._settings.get_string(SECONDARY_COLOR_KEY);
        const [, secondColor] = Cogl.Color.from_string(colorString);

        const shadingType = this._settings.get_enum(COLOR_SHADING_TYPE_KEY);

        if (shadingType === GDesktopEnums.BackgroundShading.SOLID)
            this.set_color(color);
        else
            this.set_gradient(shadingType, color, secondColor);
    }

    _watchFile(file) {
        const key = file.hash();
        if (this._fileWatches[key])
            return;

        this._cache.monitorFile(file);
        const signalId = this._cache.connect('file-changed',
            (cache, changedFile) => {
                if (changedFile.equal(file)) {
                    const textureCache = getBackgroundTextureCache();
                    textureCache.purge(changedFile);
                    this._emitChangedSignal();
                }
            });
        this._fileWatches[key] = signalId;
    }

    _removeAnimationTimeout() {
        if (this._updateAnimationTimeoutId) {
            GLib.source_remove(this._updateAnimationTimeoutId);
            this._updateAnimationTimeoutId = 0;
        }
    }

    async _updateAnimation() {
        this._updateAnimationTimeoutId = 0;

        this._animation.update(this._layoutManager.monitors[this._monitorIndex]);
        const files = this._animation.keyFrameFiles;

        if (files.length === 0) {
            this.set_file(null, this._style);
            this._setLoaded();
            this._queueUpdateAnimation();
            return;
        }

        const cache = getBackgroundTextureCache();

        try {
            const entries = await Promise.all(
                files.map(f => {
                    this._watchFile(f);
                    return cache.load(f, this._cancellable);
                })
            );

            const textures = entries.map(e => e.texture);
            const colorState = entries[0]?.colorState || null;

            if (textures.length > 1) {
                this.set_blend_textures(
                    textures[0],
                    textures[1],
                    this._animation.transitionProgress,
                    this._style,
                    colorState
                );
            } else if (textures.length > 0) {
                this.set_texture(textures[0], this._style, colorState);
            }

            this._setLoaded();
            this._queueUpdateAnimation();
        } catch (err) {
            if (!err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                logError(err, 'Failed to load animation');
            this._setLoaded();
        }
    }

    _queueUpdateAnimation() {
        if (this._updateAnimationTimeoutId !== 0)
            return;

        if (!this._cancellable || this._cancellable.is_cancelled())
            return;

        if (!this._animation.transitionDuration)
            return;

        const nSteps = 255 / ANIMATION_OPACITY_STEP_INCREMENT;
        const timePerStep = (this._animation.transitionDuration * 1000) / nSteps;

        const interval = Math.max(
            ANIMATION_MIN_WAKEUP_INTERVAL * 1000,
            timePerStep);

        if (interval > GLib.MAXUINT32)
            return;

        this._updateAnimationTimeoutId = GLib.timeout_add_once(GLib.PRIORITY_DEFAULT,
            interval,
            () => {
                this._updateAnimationTimeoutId = 0;
                this._updateAnimation();
            });
        GLib.Source.set_name_by_id(this._updateAnimationTimeoutId, '[gnome-shell] this._updateAnimation');
    }

    _loadAnimation(file) {
        this._cache.getAnimation({
            file,
            settingsSchema: this._settings.schema_id,
            onLoaded: animation => {
                this._animation = animation;

                if (!this._animation || this._cancellable.is_cancelled()) {
                    this._setLoaded();
                    return;
                }

                this._updateAnimation();
                this._watchFile(file);
            },
        });
    }

    async _loadImage(file) {
        // Live and dynamic wallpapers fall back to an image after an await:
        // the background may have been destroyed (replaced) in the meantime
        if (this._cancellable.is_cancelled())
            return;

        this._watchFile(file);

        const cache = getBackgroundTextureCache();

        try {
            const {texture, colorState} = await cache.load(file, this._cancellable);
            this.set_texture(texture, this._style, colorState);
            this._setLoaded();
        } catch (err) {
            if (!err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                logError(err, 'Failed to load background');
            this._setLoaded();
        }
    }

    async _loadFile(file) {
        let info;
        try {
            info = await file.query_info_async(
                Gio.FILE_ATTRIBUTE_STANDARD_CONTENT_TYPE,
                Gio.FileQueryInfoFlags.NONE,
                0,
                this._cancellable);
        } catch {
            this._setLoaded();
            return;
        }

        const contentType = info.get_content_type();

        let live = null;
        try {
            live = await LiveWallpaper.resolve(file, contentType, this._cancellable);
        } catch (e) {
            if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                return;
            logError(e, 'Failed to load live wallpaper');
            await this._loadImage(this._getDefaultPicture());
            return;
        }

        if (live)
            await this._loadLive(live);
        else if (contentType === 'application/xml')
            this._loadAnimation(file);
        else
            await this._loadImage(file);
    }

    _getDefaultPicture() {
        const uri = this._settings.get_default_value(PICTURE_URI_KEY).unpack();
        return Gio.File.new_for_commandline_arg(uri);
    }

    async _loadLive(live) {
        this._live = live;

        if (live.kind === LiveWallpaper.Kind.DYNAMIC) {
            // Scheduled still images: the same for the lock screen
            await this._loadDynamic(live);
            return;
        }

        if (this._still) {
            const sibling = this._liveSibling?.();
            const frame = sibling?.get_frame(this._monitorIndex);
            if (frame) {
                this.set_texture(frame, GDesktopEnums.BackgroundStyle.STRETCHED,
                    sibling.get_color_state());
                this._setLoaded();
                return;
            }
        }

        // The still image first: shown until the first live frame, on the
        // lock screen, and whenever the live source is broken.
        await this._loadImage(live.fallback ?? this._getDefaultPicture());

        if (this._still || this._cancellable.is_cancelled())
            return;

        this._startLive();
    }

    _removeDynamicTimeout() {
        if (this._dynamicTimeoutId) {
            GLib.source_remove(this._dynamicTimeoutId);
            this._dynamicTimeoutId = 0;
        }
    }

    async _readDynamic(file) {
        const info = await getDynamicFrameCache().getInfo(file, this._cancellable);
        let metadata = null;
        try {
            metadata = DynamicWallpaper.parseMetadata(info.xmp, info.frames);
        } catch (e) {
            console.warn(`${file.get_uri()}: bad dynamic wallpaper metadata: ${e.message}`);
        }
        return {info, metadata};
    }

    async _loadDynamic(live) {
        const file = Gio.File.new_for_uri(live.uri);

        try {
            this._dynamic = {file, ...await this._readDynamic(file), files: []};
        } catch (e) {
            if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED) ||
                this._cancellable.is_cancelled())
                return;
            // No tool, or not a HEIF file it can read: maybe glycin can
            console.warn(`${live.uri}: cannot read dynamic wallpaper: ${e.message}`);
            await this._loadImage(live.fallback ?? file);
            return;
        }

        LiveWallpaper.getManager().connectObject('location-changed',
            () => this._refreshAnimation(), this);

        try {
            await this._updateDynamic();
        } catch (e) {
            if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED) ||
                this._cancellable.is_cancelled())
                return;
            logError(e, `Failed to show dynamic wallpaper ${live.uri}`);
            await this._loadImage(live.fallback ?? this._getDefaultPicture());
        }
    }

    _getMonitorPixelSize() {
        const monitor = this._layoutManager.monitors[this._monitorIndex] ??
            this._layoutManager.primaryMonitor;
        const scale = global.display.get_monitor_scale(monitor.index);
        return [Math.round(monitor.width * scale), Math.round(monitor.height * scale)];
    }

    async _updateDynamic() {
        const dynamic = this._dynamic;
        if (!dynamic || this._cancellable.is_cancelled())
            return;

        // A later call, as after a change of the pace, takes over from this one
        const serial = (this._dynamicSerial ?? 0) + 1;
        this._dynamicSerial = serial;

        // The file may have been replaced since the last picture, as one that
        // brings a new day every day is. Without this a session would show the
        // pictures of the day it began on.
        try {
            const key = await getDynamicFrameCache().getKey(dynamic.file, this._cancellable);
            if (key !== dynamic.info.key)
                Object.assign(dynamic, await this._readDynamic(dynamic.file));
        } catch (e) {
            // Gone or not readable: go on with what is decoded
            if (!this._cancellable.is_cancelled())
                console.warn(`${dynamic.file.get_uri()}: ${e.message}`);
        }
        if (this._cancellable.is_cancelled() || serial !== this._dynamicSerial)
            return;

        this._removeDynamicTimeout();

        const {metadata, info, file} = dynamic;
        const now = new Date();
        let from, to, progress, nextUpdate;

        if (!metadata) {
            from = to = info.primary;
            progress = 0;
            nextUpdate = 0;
        } else if (metadata.kind === 'apr') {
            const dark = this._interfaceSettings.get_enum(COLOR_SCHEME_KEY) ===
                GDesktopEnums.ColorScheme.PREFER_DARK;
            from = to = dark ? metadata.dark : metadata.light;
            progress = 0;
            nextUpdate = 0;
        } else {
            const location = LiveWallpaper.getManager().getLocation();
            const keyframes = DynamicWallpaper.getKeyframes(metadata, now, location,
                this._paceSettings?.get_string('pace'));
            ({from, to, progress, nextUpdate} = DynamicWallpaper.schedule(keyframes, now));
        }

        const [width, height] = this._getMonitorPixelSize();
        const frames = getDynamicFrameCache();
        const indices = from === to || progress === 0 ? [from] : [from, to];
        const files = await Promise.all(indices.map(
            i => frames.decode(file, info, i, width, height)));

        if (this._cancellable.is_cancelled() || serial !== this._dynamicSerial)
            return;

        const cache = getBackgroundTextureCache();
        const loaded = await Promise.all(files.map(f => cache.load(f, this._cancellable)));
        if (serial !== this._dynamicSerial)
            return;

        if (loaded.length === 1) {
            this.set_texture(loaded[0].texture, this._style, loaded[0].colorState);
        } else {
            this.set_blend_textures(loaded[0].texture, loaded[1].texture,
                progress, this._style, loaded[0].colorState);
        }
        this._dynamicState = {from, to, progress, nextUpdate};

        // Frames no longer shown don't stay in the texture cache
        for (const old of dynamic.files) {
            if (!files.some(f => f.equal(old)))
                cache.purge(old);
        }
        dynamic.files = files;

        this._setLoaded();

        if (nextUpdate > 0) {
            this._dynamicTimeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
                nextUpdate, () => {
                    this._dynamicTimeoutId = 0;
                    this._updateDynamic().catch(logError);
                    return GLib.SOURCE_REMOVE;
                });
        }
    }

    _startLive() {
        if (LiveWallpaper.runsInHelper(this._live))
            LiveWallpaper.getManager().attach(this, this._monitorIndex, this._live);
        else if (this._live.kind === LiveWallpaper.Kind.SHADER)
            this._startShader().catch(logError);
    }

    _stopLive() {
        if (LiveWallpaper.runsInHelper(this._live)) {
            LiveWallpaper.getManager().detach(this);
        } else if (this._live.kind === LiveWallpaper.Kind.SHADER) {
            LiveWallpaper.getManager().detachLocal(this);
            this.set_shader(null);
        }
    }

    async _startShader() {
        const file = Gio.File.new_for_uri(this._live.uri);
        let source;
        try {
            const [bytes] = await file.load_contents_async(this._cancellable);
            source = new TextDecoder().decode(bytes);
        } catch (e) {
            if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                logError(e, `Failed to load shader wallpaper ${this._live.uri}`);
            return;
        }

        if (this._cancellable.is_cancelled())
            return;

        // Rendered in the compositor: the manager applies the frame rate cap,
        // render scale and pause policy.
        const manager = LiveWallpaper.getManager();
        manager.applyShaderParams(this, this._live);
        try {
            this.set_shader(source);
        } catch (e) {
            // Stay on the still image
            console.warn(`Shader wallpaper ${this._live.uri} cannot be used: ${e.message}`);
            return;
        }
        manager.attachLocal(this, this._monitorIndex, this._live);
    }

    _load() {
        this._cache = getBackgroundCache();

        this._loadPattern();

        if (!this._file) {
            this._setLoaded();
            return;
        }

        this._loadFile(this._file).catch(logError);
    }
});

let _systemBackground;

export const SystemBackground = GObject.registerClass({
    Signals: {'loaded': {}},
}, class SystemBackground extends Meta.BackgroundActor {
    _init() {
        if (_systemBackground == null) {
            _systemBackground = new Meta.Background({meta_display: global.display});
            _systemBackground.set_color(DEFAULT_BACKGROUND_COLOR);
        }

        super._init({
            meta_display: global.display,
            monitor: 0,
        });
        this.content.background = _systemBackground;

        const id = GLib.idle_add_once(GLib.PRIORITY_DEFAULT, () => {
            this.emit('loaded');
        });
        GLib.Source.set_name_by_id(id, '[gnome-shell] SystemBackground.loaded');
    }
});

class BackgroundSource {
    constructor(layoutManager, settingsSchema) {
        // Allow override the background image setting for performance testing
        this._layoutManager = layoutManager;
        this._overrideImage = GLib.getenv('SHELL_BACKGROUND_IMAGE');
        this._settings = new Gio.Settings({schema_id: settingsSchema});
        this._backgrounds = [];
        this._stillBackgrounds = [];

        const monitorManager = global.backend.get_monitor_manager();
        this._monitorsChangedId =
            monitorManager.connect('monitors-changed',
                this._onMonitorsChanged.bind(this));

        this._interfaceSettings = new Gio.Settings({schema_id: INTERFACE_SCHEMA});
    }

    _onMonitorsChanged() {
        for (const backgrounds of [this._backgrounds, this._stillBackgrounds]) {
            for (const monitorIndex in backgrounds) {
                const background = backgrounds[monitorIndex];

                if (monitorIndex < this._layoutManager.monitors.length) {
                    background.updateResolution();
                } else {
                    background.disconnect(background._changedId);
                    background.destroy();
                    delete backgrounds[monitorIndex];
                }
            }
        }
    }

    getBackground(monitorIndex, still = false) {
        let file = null;
        let style;

        // We don't watch changes to settings here,
        // instead we rely on Background to watch those
        // and emit 'bg-changed' at the right time

        if (this._overrideImage != null) {
            file = Gio.File.new_for_path(this._overrideImage);
            style = GDesktopEnums.BackgroundStyle.ZOOM; // Hardcode
        } else {
            style = this._settings.get_enum(BACKGROUND_STYLE_KEY);
            if (style !== GDesktopEnums.BackgroundStyle.NONE) {
                const colorScheme = this._interfaceSettings.get_enum('color-scheme');
                const uri = this._settings.get_string(
                    colorScheme === GDesktopEnums.ColorScheme.PREFER_DARK
                        ? PICTURE_URI_DARK_KEY
                        : PICTURE_URI_KEY);

                file = Gio.File.new_for_commandline_arg(uri);
            }
        }

        // Animated and live backgrounds are (potentially) per-monitor,
        // since they can have variants that depend on the aspect ratio and
        // size of the monitor, or render at the monitor's size; for other
        // backgrounds we can use the same background object for all monitors.
        const live = LiveWallpaper.isCandidate(file);
        if (file == null || !(file.get_basename().endsWith('.xml') || live))
            monitorIndex = 0;

        // Only live wallpapers have a distinct still variant
        if (!live)
            still = false;

        const backgrounds = still ? this._stillBackgrounds : this._backgrounds;

        if (!(monitorIndex in backgrounds)) {
            const background = new Background({
                monitorIndex,
                layoutManager: this._layoutManager,
                settings: this._settings,
                file,
                style,
                still,
                liveSibling: () => this._backgrounds?.[monitorIndex],
            });

            background._changedId = background.connect('bg-changed', () => {
                background.disconnect(background._changedId);
                background.destroy();
                delete backgrounds[monitorIndex];
            });

            backgrounds[monitorIndex] = background;
        }

        return backgrounds[monitorIndex];
    }

    destroy() {
        const monitorManager = global.backend.get_monitor_manager();
        monitorManager.disconnect(this._monitorsChangedId);

        for (const backgrounds of [this._backgrounds, this._stillBackgrounds]) {
            for (const monitorIndex in backgrounds) {
                const background = backgrounds[monitorIndex];
                background.disconnect(background._changedId);
                background.destroy();
            }
        }

        this._backgrounds = null;
        this._stillBackgrounds = null;
    }
}

const Animation = GObject.registerClass(
class Animation extends GnomeBG.BGSlideShow {
    _init(params) {
        super._init(params);

        this.keyFrameFiles = [];
        this.transitionProgress = 0.0;
        this.transitionDuration = 0.0;
        this.loaded = false;
    }

    load_async(cancellable, callback) {
        super.load_async(cancellable, () => {
            this.loaded = true;

            callback?.();
        });
    }

    update(monitor) {
        this.keyFrameFiles = [];

        if (this.get_num_slides() < 1)
            return;

        const [progress, duration, isFixed_, filename1, filename2] =
            this.get_current_slide(monitor.width, monitor.height);

        this.transitionDuration = duration;
        this.transitionProgress = progress;

        if (filename1)
            this.keyFrameFiles.push(Gio.File.new_for_path(filename1));

        if (filename2)
            this.keyFrameFiles.push(Gio.File.new_for_path(filename2));
    }
});

export class BackgroundManager extends Signals.EventEmitter {
    constructor(params) {
        super();
        params = Params.parse(params, {
            container: null,
            layoutManager: Main.layoutManager,
            monitorIndex: null,
            vignette: false,
            controlPosition: true,
            settingsSchema: BACKGROUND_SCHEMA,
            useContentSize: true,
            // Show a still frame of live wallpapers (lock screen)
            still: false,
        });

        const cache = getBackgroundCache();
        this._settingsSchema = params.settingsSchema;
        this._backgroundSource = cache.getBackgroundSource(params.layoutManager, params.settingsSchema);

        this._container = params.container;
        this._layoutManager = params.layoutManager;
        this._vignette = params.vignette;
        this._monitorIndex = params.monitorIndex;
        this._controlPosition = params.controlPosition;
        this._useContentSize = params.useContentSize;
        this._still = params.still;

        this.backgroundActor = this._createBackgroundActor();
        this._newBackgroundActor = null;
    }

    destroy() {
        const cache = getBackgroundCache();
        cache.releaseBackgroundSource(this._settingsSchema);
        this._backgroundSource = null;

        if (this._newBackgroundActor) {
            this._newBackgroundActor.destroy();
            this._newBackgroundActor = null;
        }

        if (this.backgroundActor) {
            this.backgroundActor.destroy();
            this.backgroundActor = null;
        }
    }

    _swapBackgroundActor() {
        const oldBackgroundActor = this.backgroundActor;
        this.backgroundActor = this._newBackgroundActor;
        this._newBackgroundActor = null;
        this.emit('changed');

        if (Main.layoutManager.screenTransition.visible) {
            oldBackgroundActor.destroy();
            return;
        }

        oldBackgroundActor.ease({
            opacity: 0,
            duration: FADE_ANIMATION_TIME,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => oldBackgroundActor.destroy(),
        });
    }

    _updateBackgroundActor() {
        if (this._newBackgroundActor) {
            /* Skip displaying existing background queued for load */
            this._newBackgroundActor.destroy();
            this._newBackgroundActor = null;
        }

        const newBackgroundActor = this._createBackgroundActor();

        const oldContent = this.backgroundActor.content;
        const newContent = newBackgroundActor.content;

        newContent.vignette_sharpness = oldContent.vignette_sharpness;
        newContent.brightness = oldContent.brightness;

        newBackgroundActor.visible = this.backgroundActor.visible;

        this._newBackgroundActor = newBackgroundActor;

        const {background} = newBackgroundActor.content;

        if (background.isLoaded) {
            this._swapBackgroundActor();
        } else {
            newBackgroundActor.loadedSignalId = background.connect('loaded',
                () => {
                    background.disconnect(newBackgroundActor.loadedSignalId);
                    newBackgroundActor.loadedSignalId = 0;

                    this._swapBackgroundActor();
                });
        }
    }

    _createBackgroundActor() {
        const background = this._backgroundSource.getBackground(this._monitorIndex,
            this._still);
        const backgroundActor = new Meta.BackgroundActor({
            meta_display: global.display,
            monitor: this._monitorIndex,
            request_mode: this._useContentSize
                ? Clutter.RequestMode.CONTENT_SIZE
                : Clutter.RequestMode.HEIGHT_FOR_WIDTH,
            x_expand: !this._useContentSize,
            y_expand: !this._useContentSize,
        });
        backgroundActor.content.set({
            background,
            vignette: this._vignette,
            vignette_sharpness: 0.5,
            brightness: 0.5,
        });

        this._container.add_child(backgroundActor);

        if (this._controlPosition) {
            const monitor = this._layoutManager.monitors[this._monitorIndex];
            backgroundActor.set_position(monitor.x, monitor.y);
            this._container.set_child_below_sibling(backgroundActor, null);
        }

        let changeSignalId = background.connect('bg-changed', () => {
            background.disconnect(changeSignalId);
            changeSignalId = null;
            this._updateBackgroundActor();
        });

        let loadedSignalId;
        if (background.isLoaded) {
            GLib.idle_add_once(GLib.PRIORITY_DEFAULT, () => {
                this.emit('loaded');
            });
        } else {
            loadedSignalId = background.connect('loaded', () => {
                background.disconnect(loadedSignalId);
                loadedSignalId = null;
                this.emit('loaded');
            });
        }

        backgroundActor.connect('destroy', () => {
            if (changeSignalId)
                background.disconnect(changeSignalId);

            if (loadedSignalId)
                background.disconnect(loadedSignalId);

            if (backgroundActor.loadedSignalId)
                background.disconnect(backgroundActor.loadedSignalId);
        });

        return backgroundActor;
    }
}
