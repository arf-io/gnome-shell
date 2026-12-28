// Live wallpapers: videos, web pages, shaders and dynamic (HEIC) wallpapers,
// selected like any other wallpaper through org.gnome.desktop.background
// picture-uri / picture-uri-dark.
//
// This module resolves what a picture-uri points to (resolve()), and runs the
// helper process that renders video and web wallpapers out of the compositor
// (LiveWallpaperManager). Shaders render in the compositor
// (Meta.Background.set_shader_source()) and dynamic wallpapers are scheduled
// still images (dynamicWallpaper.js); both are driven by background.js.
//
// A *descriptor* is a small key file (extension .livewallpaper) that names a
// source and its options, so that picture-uri always stays a local file:
//
//   [Live Wallpaper]
//   Type=video|web|shader|dynamic
//   Source=clip.webm | https://example.com/ | shader.frag   (relative to the descriptor)
//   Fallback=still.jpg        optional still image (lock screen before the
//                             first frame, broken source, animations disabled)
//   Interactive=false         web only: pointer input, also needs the
//                             org.gnome.shell.live-wallpaper web-allow-interactive setting
//   MaxFPS=30                 shader only: overrides shader-max-fps
//   RenderScale=0.5           shader only: overrides shader-render-scale
//
// Videos (video/*), shaders (*.frag, *.glsl) and Apple dynamic HEIC files can
// also be set directly as picture-uri.

import GDesktopEnums from 'gi://GDesktopEnums';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import * as Config from '../misc/config.js';
import * as Main from './main.js';
import * as Signals from '../misc/signals.js';

const LIVE_SCHEMA = 'org.gnome.shell.live-wallpaper';
const DESCRIPTOR_GROUP = 'Live Wallpaper';
const DESCRIPTOR_SUFFIX = '.livewallpaper';
const HELPER_NAME = 'org.gnome.Shell.LiveWallpaper';
const WINDOW_TITLE_PREFIX = 'org.gnome.Shell.LiveWallpaper:';

const VIDEO_SUFFIXES = ['.webm', '.mp4', '.m4v', '.mkv', '.mov', '.ogv', '.avi'];
const SHADER_SUFFIXES = ['.frag', '.glsl'];
const DYNAMIC_SUFFIXES = ['.heic', '.heif'];

// Time an output is kept after its last background went away: backgrounds are
// recreated on every settings change, which must not restart the video.
const OUTPUT_GRACE_MS = 3000;
// Helper restarts: back off, and give up after this many crashes within
// CRASH_WINDOW_US. Older crashes are forgotten.
const MAX_RESTARTS = 3;
const RESTART_DELAYS_MS = [2000, 5000, 15000];
const CRASH_WINDOW_US = 10 * 60 * GLib.USEC_PER_SEC;

export const Kind = {
    VIDEO: 'video',
    WEB: 'web',
    SHADER: 'shader',
    DYNAMIC: 'dynamic',
};

const HELPER_KINDS = [Kind.VIDEO, Kind.WEB];

function _hasSuffix(name, suffixes) {
    name = name.toLowerCase();
    return suffixes.some(s => name.endsWith(s));
}

/**
 * Whether a picture-uri file may be a live wallpaper, judged by its name only
 * (synchronous: used to decide whether every monitor needs its own background).
 * A file without any extension may be one too: the wallpaper portal ("Set as
 * Background" in Loupe or Files) copies the file to ~/.config/background, and
 * resolve() then goes by its content type (video, HEIF only).
 *
 * @param {Gio.File} file
 * @returns {boolean}
 */
export function isCandidate(file) {
    const name = file?.get_basename();
    if (!name)
        return false;
    return !name.includes('.') ||
        _hasSuffix(name, [DESCRIPTOR_SUFFIX, ...VIDEO_SUFFIXES,
            ...SHADER_SUFFIXES, ...DYNAMIC_SUFFIXES]);
}


function _resolveRelative(base, value) {
    if (!value)
        return null;
    if (GLib.uri_peek_scheme(value))
        return Gio.File.new_for_uri(value);
    if (GLib.path_is_absolute(value))
        return Gio.File.new_for_path(value);
    return base.get_parent().resolve_relative_path(value);
}

async function _loadDescriptor(file, cancellable) {
    const [contents] = await file.load_contents_async(cancellable);
    const keyFile = new GLib.KeyFile();
    keyFile.load_from_bytes(contents, GLib.KeyFileFlags.NONE);

    const get = (key, getter = 'get_string') => {
        try {
            return keyFile[getter](DESCRIPTOR_GROUP, key);
        } catch {
            return null;
        }
    };

    const kind = get('Type');
    if (!Object.values(Kind).includes(kind))
        throw new Error(`${file.get_uri()}: unknown Type=${kind}`);

    const sourceValue = get('Source');
    if (!sourceValue)
        throw new Error(`${file.get_uri()}: no Source=`);

    let uri;
    if (kind === Kind.WEB && /^https?:/.test(sourceValue))
        uri = sourceValue;
    else
        uri = _resolveRelative(file, sourceValue).get_uri();

    return {
        kind,
        uri,
        fallback: _resolveRelative(file, get('Fallback')),
        interactive: get('Interactive', 'get_boolean') ?? false,
        maxFps: get('MaxFPS', 'get_integer'),
        renderScale: get('RenderScale', 'get_double'),
        descriptor: file,
    };
}

/**
 * Finds out whether a picture-uri file is a live wallpaper.
 *
 * @param {Gio.File} file the picture-uri file
 * @param {string} contentType its content type
 * @param {Gio.Cancellable} cancellable
 * @returns {Promise<object|null>} null for an ordinary (still) image, else
 *   {kind, uri, fallback: Gio.File|null, interactive}
 */
export async function resolve(file, contentType, cancellable) {
    const name = file.get_basename() ?? '';

    if (_hasSuffix(name, [DESCRIPTOR_SUFFIX])) {
        const live = await _loadDescriptor(file, cancellable);
        return live;
    }

    if (contentType.startsWith('video/') || _hasSuffix(name, VIDEO_SUFFIXES))
        return {kind: Kind.VIDEO, uri: file.get_uri(), fallback: null, interactive: false};

    if (_hasSuffix(name, SHADER_SUFFIXES))
        return {kind: Kind.SHADER, uri: file.get_uri(), fallback: null, interactive: false};

    if (_hasSuffix(name, DYNAMIC_SUFFIXES))
        return {kind: Kind.DYNAMIC, uri: file.get_uri(), fallback: null, interactive: false};

    // No known suffix (e.g. the wallpaper portal's ~/.config/background,
    // whose bytes any portal client may provide): only media types, by
    // content. Shaders (code for the compositor) and descriptors (web pages)
    // are never taken from a file without their suffix.
    if (!name.includes('.') &&
        (contentType === 'image/heif' || contentType === 'image/heic'))
        return {kind: Kind.DYNAMIC, uri: file.get_uri(), fallback: null, interactive: false};

    return null;
}

/**
 * Whether a resolved live wallpaper runs in the helper process.
 *
 * @param {object} live the result of resolve()
 * @returns {boolean}
 */
export function runsInHelper(live) {
    return HELPER_KINDS.includes(live?.kind);
}

class Output {
    constructor(manager, monitorIndex) {
        this.id = `m${monitorIndex}`;
        this.monitorIndex = monitorIndex;
        this.source = null;
        this.backgrounds = new Set();
        this.window = null;
        this.actor = null;
        this.paused = false;
        this.interactive = false;
        this.drawn = false; // the window drew since it got this source
        this.hasContent = false;
        this.removeTimeoutId = 0;
    }
}

class LiveWallpaperManager extends Signals.EventEmitter {
    constructor() {
        super();

        this._settings = new Gio.Settings({schema_id: LIVE_SCHEMA});
        this._settings.connect('changed', (s, key) => {
            if (key === 'location' || key === 'use-geoclue')
                this.emit('location-changed');
            if (key.startsWith('shader-')) {
                for (const [background, local] of this._locals)
                    this.applyShaderParams(background, local.live);
            }
            this._updatePolicy();
        });

        // Live backgrounds rendered in the compositor (shaders):
        // Meta.Background -> {monitorIndex, live, paused}
        this._locals = new Map();

        this._sources = new Map(); // key -> {id, kind, uri, state}
        this._outputs = new Map(); // monitor index -> Output
        this._nextSourceId = 1;

        this._client = null;
        this._subprocess = null;
        this._helperReady = false;
        this._crashTimes = []; // monotonic time of recent helper crashes
        this._gaveUp = false;
        this._restartTimeoutId = 0;
        this.lastStatus = null;
        this.log = [];

        this._onBattery = false;
        this._initUPower();

        global.display.connect('window-created',
            (display, window) => this._onWindowCreated(window));
        global.display.connect('in-fullscreen-changed',
            () => this._updatePolicy());
        Main.sessionMode.connect('updated', () => this._updatePolicy());
        Main.layoutManager.connect('monitors-changed',
            () => this._onMonitorsChanged());
    }

    _log(message) {
        this.log.push(message);
        if (this.log.length > 100)
            this.log.shift();
        console.debug(`Live wallpaper: ${message}`);
    }

    _initUPower() {
        Gio.DBusProxy.new_for_bus(Gio.BusType.SYSTEM,
            Gio.DBusProxyFlags.DO_NOT_AUTO_START,
            null,
            'org.freedesktop.UPower',
            '/org/freedesktop/UPower',
            'org.freedesktop.UPower',
            null,
            (o, res) => {
                try {
                    this._upower = Gio.DBusProxy.new_for_bus_finish(res);
                } catch (e) {
                    this._log(`no UPower: ${e.message}`);
                    return;
                }
                const sync = () => {
                    const value = this._upower.get_cached_property('OnBattery');
                    this._onBattery = value?.unpack() ?? false;
                    this._updatePolicy();
                };
                this._upower.connect('g-properties-changed', sync);
                this._upower.connect('notify::g-name-owner', sync);
                sync();
            });
    }

    get settings() {
        return this._settings;
    }

    /**
     * Where the user is, for solar dynamic wallpapers: the location setting,
     * else GeoClue (if use-geoclue), else null (an idealized sun path is used).
     * Emits 'location-changed' when it becomes known or changes.
     *
     * @returns {{latitude: number, longitude: number}|null}
     */
    getLocation() {
        const value = this._settings.get_value('location').deepUnpack();
        if (value) {
            const [latitude, longitude] = value;
            return {latitude, longitude};
        }

        if (!this._settings.get_boolean('use-geoclue'))
            return null;

        this._ensureGeoclue();
        return this._geoclueLocation ?? null;
    }

    _ensureGeoclue() {
        if (this._geoclueStarted)
            return;
        this._geoclueStarted = true;

        import('gi://Geoclue').then(({default: Geoclue}) => {
            Geoclue.Simple.new('org.gnome.Shell', Geoclue.AccuracyLevel.CITY, null,
                (o, res) => {
                    try {
                        this._geoclue = Geoclue.Simple.new_finish(res);
                    } catch (e) {
                        this._log(`no GeoClue location: ${e.message}`);
                        return;
                    }
                    const update = () => {
                        const location = this._geoclue.get_location();
                        if (!location)
                            return;
                        this._geoclueLocation = {
                            latitude: location.latitude,
                            longitude: location.longitude,
                        };
                        this.emit('location-changed');
                    };
                    this._geoclue.connect('notify::location', update);
                    update();
                });
        }).catch(e => this._log(`no GeoClue: ${e.message}`));
    }

    /**
     * Shows a helper-rendered live wallpaper as a background.
     *
     * @param {Meta.Background} background the background of one monitor
     * @param {number} monitorIndex
     * @param {object} live the result of resolve()
     */
    attach(background, monitorIndex, live) {
        const key = `${live.kind} ${live.uri}`;
        let source = this._sources.get(key);
        if (!source) {
            source = {
                id: `s${this._nextSourceId++}`,
                kind: live.kind,
                uri: live.uri,
                state: 'new',
            };
            this._sources.set(key, source);
            // A new wallpaper gets a fresh chance
            this._forgetCrashes();
        }

        let output = this._outputs.get(monitorIndex);
        if (!output) {
            output = new Output(this, monitorIndex);
            this._outputs.set(monitorIndex, output);
        }
        if (output.removeTimeoutId) {
            GLib.source_remove(output.removeTimeoutId);
            output.removeTimeoutId = 0;
        }

        if (output.source !== source) {
            this._detachAll(output);
            output.source = source;
            output.drawn = false;
            output.hasContent = false;
        }
        output.wantsInteractive = live.interactive && live.kind === Kind.WEB;

        background.connectObject('notify::occluded',
            () => this._updatePolicy(), this);
        output.backgrounds.add(background);
        if (output.actor && output.hasContent)
            background.set_window_source(output.actor, GDesktopEnums.BackgroundStyle.ZOOM);

        this._removeUnusedSources();

        if (source.state === 'failed')
            return;

        if (this._ensureHelper())
            this._syncHelper();
        this._updatePolicy();
    }

    /**
     * @param {Meta.Background} background
     */
    detach(background) {
        for (const output of this._outputs.values()) {
            if (!output.backgrounds.delete(background))
                continue;

            background.disconnectObject(this);
            background.set_window_source(null, GDesktopEnums.BackgroundStyle.ZOOM);

            if (output.backgrounds.size === 0 && !output.removeTimeoutId) {
                output.removeTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
                    OUTPUT_GRACE_MS, () => {
                        output.removeTimeoutId = 0;
                        this._removeOutput(output);
                        return GLib.SOURCE_REMOVE;
                    });
            }
        }
        this._updatePolicy();
    }

    /**
     * Applies the shader frame rate cap and render scale (descriptor, else
     * settings) to a shader background.
     *
     * @param {Meta.Background} background
     * @param {object} live the result of resolve()
     */
    applyShaderParams(background, live) {
        background.set_shader_params(
            live.maxFps ?? this._settings.get_int('shader-max-fps'),
            live.renderScale ?? this._settings.get_double('shader-render-scale'));
    }

    /**
     * Applies the pause policy to a live background rendered in the
     * compositor (shader).
     *
     * @param {Meta.Background} background
     * @param {number} monitorIndex
     * @param {object} live the result of resolve()
     */
    attachLocal(background, monitorIndex, live) {
        this._locals.set(background, {monitorIndex, live, paused: false});
        background.connectObject('notify::occluded',
            () => this._updatePolicy(), this);
        this._updatePolicy();
    }

    /**
     * @param {Meta.Background} background
     */
    detachLocal(background) {
        if (!this._locals.delete(background))
            return;
        background.disconnectObject(this);
    }

    _detachAll(output) {
        for (const background of output.backgrounds)
            background.set_window_source(null, GDesktopEnums.BackgroundStyle.ZOOM);
    }

    _removeOutput(output) {
        this._detachAll(output);
        this._outputs.delete(output.monitorIndex);
        this._send({cmd: 'remove-output', id: output.id});
        this._removeUnusedSources();
        if (this._outputs.size === 0)
            this._stopHelper();
    }

    _removeUnusedSources() {
        for (const [key, source] of this._sources) {
            const used = [...this._outputs.values()].some(o => o.source === source);
            if (!used) {
                this._sources.delete(key);
                this._send({cmd: 'remove-source', id: source.id});
            }
        }
    }

    // Helper process

    _helperArgv() {
        const override = GLib.getenv('GNOME_SHELL_LIVE_WALLPAPER_HELPER');
        const launcher = override ?? GLib.build_filenamev([Config.PKGDATADIR, HELPER_NAME]);
        return [Config.GJS, '-m', launcher];
    }

    _ensureHelper() {
        if (this._client)
            return this._helperReady;
        if (this._restartTimeoutId)
            return false;
        if (this._gaveUp)
            return false;

        const launcher = new Gio.SubprocessLauncher({
            flags: Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE,
        });
        // Never let the helper (WebKit, GStreamer) see the shell's own
        // debugging/accessibility plumbing
        launcher.unsetenv('GNOME_SHELL_SESSION_MODE');

        let client;
        try {
            client = Meta.WaylandClient.new_subprocess(global.context,
                launcher, this._helperArgv());
        } catch (e) {
            this._log(`cannot start the helper: ${e.message}`);
            this._gaveUp = true;
            this._failAll(e.message);
            return false;
        }
        client.set_background_surfaces(true);

        this._client = client;
        this._subprocess = client.get_subprocess();
        this._helperReady = false;
        this._stdin = this._subprocess.get_stdin_pipe();
        this._stdout = new Gio.DataInputStream({
            base_stream: this._subprocess.get_stdout_pipe(),
        });
        this._readLine(this._subprocess, this._stdout);

        const subprocess = this._subprocess;
        subprocess.wait_async(null, (p, res) => {
            try {
                p.wait_finish(res);
            } catch {}
            this._onHelperExit(subprocess);
        });
        this._log(`started the helper (pid ${client.get_pid()})`);
        return false;
    }

    _stopHelper() {
        if (!this._client)
            return;
        this._send({cmd: 'quit'});
        this._stdin?.close_async(GLib.PRIORITY_DEFAULT, null, null);
        this._client = null;
        this._subprocess = null;
        this._stdin = null;
        this._helperReady = false;
    }

    _onHelperExit(subprocess) {
        const how = subprocess.get_if_signaled()
            ? `killed by signal ${subprocess.get_term_sig()}`
            : `exited with status ${subprocess.get_exit_status()}`;

        if (subprocess !== this._subprocess) {
            this._log(`old helper ${how}`);
            return;
        }

        this._log(`helper ${how}`);
        this._client = null;
        this._subprocess = null;
        this._stdin = null;
        this._helperReady = false;

        // The windows are gone with it; Meta.Background keeps their last frame.
        for (const output of this._outputs.values()) {
            output.window = null;
            output.actor = null;
            output.drawn = false;
            output.hasContent = false;
            output.paused = false;
        }

        if (this._outputs.size === 0)
            return;

        // A source that loaded may still be the one that crashes the helper,
        // so only time clears the count
        const now = GLib.get_monotonic_time();
        this._crashTimes = this._crashTimes.filter(t => now - t < CRASH_WINDOW_US);
        this._crashTimes.push(now);
        if (this._crashTimes.length >= MAX_RESTARTS) {
            this._gaveUp = true;
            this._log('helper keeps failing, giving up until the wallpaper changes');
            return;
        }

        const delay = RESTART_DELAYS_MS[this._crashTimes.length - 1];
        this._restartTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._restartTimeoutId = 0;
            if (this._outputs.size > 0)
                this._ensureHelper();
            return GLib.SOURCE_REMOVE;
        });
    }

    _forgetCrashes() {
        this._crashTimes = [];
        this._gaveUp = false;
        if (this._restartTimeoutId) {
            GLib.source_remove(this._restartTimeoutId);
            this._restartTimeoutId = 0;
        }
    }

    _readLine(subprocess, stream) {
        stream.read_line_async(GLib.PRIORITY_DEFAULT, null, (s, res) => {
            let line;
            try {
                [line] = s.read_line_finish_utf8(res);
            } catch {
                line = null;
            }
            if (line === null)
                return;
            if (subprocess === this._subprocess) {
                try {
                    this._onMessage(JSON.parse(line));
                } catch (e) {
                    this._log(`bad message from the helper: ${e.message}`);
                }
            }
            this._readLine(subprocess, stream);
        });
    }

    _send(msg) {
        if (!this._stdin || !this._helperReady)
            return;
        try {
            this._stdin.write_all(`${JSON.stringify(msg)}\n`, null);
        } catch (e) {
            this._log(`cannot talk to the helper: ${e.message}`);
        }
    }

    _onMessage(msg) {
        switch (msg.event) {
        case 'ready':
            this._helperReady = true;
            this._syncHelper();
            break;
        case 'source': {
            const source = [...this._sources.values()].find(s => s.id === msg.id);
            if (!source)
                break;
            if (source.state === 'failed')
                break;
            if (msg.state === 'loaded') {
                source.state = 'loaded';
                this._attachLoadedOutputs();
            } else if (msg.state === 'error') {
                this._log(`${source.uri}: ${msg.message}`);
                this._failSource(source);
            }
            break;
        }
        case 'status':
            this.lastStatus = msg;
            this.emit('status', msg);
            break;
        case 'error':
            this._log(`helper: ${msg.message}`);
            break;
        }
    }

    _failSource(source) {
        source.state = 'failed';
        for (const output of this._outputs.values()) {
            if (output.source !== source)
                continue;
            // Back to the still image, not the last (possibly black) frame
            this._detachAll(output);
            this._send({cmd: 'remove-output', id: output.id});
            output.window = null;
            output.actor = null;
            output.drawn = false;
            output.hasContent = false;
        }
        this._send({cmd: 'remove-source', id: source.id});
    }

    _failAll() {
        for (const source of this._sources.values())
            source.state = 'failed';
    }

    _syncHelper() {
        if (!this._helperReady)
            return;

        const sent = new Set();
        for (const output of this._outputs.values()) {
            const {source} = output;
            if (!source || source.state === 'failed')
                continue;
            if (!sent.has(source) && source.sentTo !== this._subprocess) {
                this._send({cmd: 'source', id: source.id, kind: source.kind, uri: source.uri});
                source.sentTo = this._subprocess;
            }
            sent.add(source);

            if (output.sentTo === this._subprocess && output.sentSource === source)
                continue;
            const monitor = Main.layoutManager.monitors[output.monitorIndex];
            if (!monitor)
                continue;
            this._send({
                cmd: 'output',
                id: output.id,
                source: source.id,
                width: monitor.width,
                height: monitor.height,
            });
            output.sentTo = this._subprocess;
            output.sentSource = source;
            output.paused = false;
        }
        this._updatePolicy();
    }

    _outputForWindow(window) {
        const title = window.get_title() ?? '';
        if (!title.startsWith(WINDOW_TITLE_PREFIX))
            return null;
        const id = title.slice(WINDOW_TITLE_PREFIX.length);
        return [...this._outputs.values()].find(o => o.id === id) ?? null;
    }

    _onWindowCreated(window) {
        if (!this._client?.owns_window(window))
            return;

        window.connect('configure', (w, config) => {
            if (!config.get_is_initial())
                return;
            const output = this._outputForWindow(w);
            const monitor = Main.layoutManager.monitors[output?.monitorIndex ?? -1];
            if (!monitor)
                return;
            config.set_position(monitor.x, monitor.y);
            config.set_size(monitor.width, monitor.height);
        });

        const actor = window.get_compositor_private();
        const bind = () => {
            const output = this._outputForWindow(window);
            if (!output || output.window === window)
                return;
            output.window = window;
            output.actor = actor;
            output.drawn = false;
            output.hasContent = false;
            actor.connect('damaged', () => {
                if (output.actor !== actor)
                    return;
                output.drawn = true;
                if (!output.hasContent && output.source?.state === 'loaded')
                    this._attachOutput(output);
            });
            actor.connect('destroy', () => {
                if (output.actor !== actor)
                    return;
                output.window = null;
                output.actor = null;
                output.drawn = false;
                output.hasContent = false;
            });
            this._updatePolicy();
        };
        window.connect('notify::title', bind);
        bind();
    }

    _attachOutput(output) {
        output.hasContent = true;
        for (const background of output.backgrounds)
            background.set_window_source(output.actor, GDesktopEnums.BackgroundStyle.ZOOM);
        this._log(`showing ${output.source.uri} on monitor ${output.monitorIndex}`);
        this._updatePolicy();
    }

    // Called when a source reports it is loaded. A window that draws after
    // that is attached by the damaged handler; one that already drew may never
    // draw again (a page without animations, a video of identical frames).
    _attachLoadedOutputs() {
        for (const output of this._outputs.values()) {
            if (output.drawn && !output.hasContent &&
                output.source?.state === 'loaded')
                this._attachOutput(output);
        }
    }

    _onMonitorsChanged() {
        for (const output of [...this._outputs.values()]) {
            const monitor = Main.layoutManager.monitors[output.monitorIndex];
            if (!monitor) {
                this._removeOutput(output);
                continue;
            }
            output.window?.move_resize_frame(false,
                monitor.x, monitor.y, monitor.width, monitor.height);
            output.sentTo = null;
        }
        this._syncHelper();
    }

    // Pause policy

    _isLocked() {
        return Main.sessionMode.isLocked || !!Main.screenShield?.locked;
    }

    _updatePolicy() {
        // On unlock the session mode is popped before the shield clears its
        // locked flag: follow the flag itself (the shield is created after the
        // first backgrounds, so connect when it is there)
        if (Main.screenShield && !this._shieldConnected) {
            this._shieldConnected = true;
            Main.screenShield.connect('locked-changed', () => this._updatePolicy());
        }

        const enabled = this._settings.get_boolean('enabled');
        const pauseOnBattery = this._settings.get_boolean('pause-on-battery');
        const pauseWhenHidden = this._settings.get_boolean('pause-when-hidden');
        const allowInteractive = this._settings.get_boolean('web-allow-interactive');
        const locked = this._isLocked();
        const pauseAll = !enabled || locked || (pauseOnBattery && this._onBattery);

        for (const [background, local] of this._locals) {
            const hidden = pauseWhenHidden &&
                (global.display.get_monitor_in_fullscreen(local.monitorIndex) ||
                 background.occluded);
            const paused = pauseAll || hidden;
            if (paused !== local.paused) {
                local.paused = paused;
                background.set_shader_paused(paused);
                this._log(`${paused ? 'paused' : 'resumed'} shader on monitor ${local.monitorIndex}` +
                    ` (enabled=${enabled} locked=${locked} battery=${this._onBattery}` +
                    ` hidden=${hidden})`);
            }
        }

        for (const output of this._outputs.values()) {
            const backgrounds = [...output.backgrounds];
            const hidden = pauseWhenHidden &&
                (global.display.get_monitor_in_fullscreen(output.monitorIndex) ||
                 (backgrounds.length > 0 && output.hasContent &&
                  backgrounds.every(b => b.occluded)));
            const paused = pauseAll || hidden || backgrounds.length === 0;

            if (paused !== output.paused && output.sentTo === this._subprocess) {
                output.paused = paused;
                this._send({cmd: 'pause', id: output.id, paused});
                this._log(`${paused ? 'paused' : 'resumed'} monitor ${output.monitorIndex}` +
                    ` (enabled=${enabled} locked=${locked} battery=${this._onBattery}` +
                    ` hidden=${hidden})`);
            }

            const interactive = output.wantsInteractive && allowInteractive &&
                !locked && !paused && output.hasContent;
            if (output.window && interactive !== output.interactive) {
                output.interactive = interactive;
                output.window.set_background_surface_interactive(interactive);
            }
        }
    }

    /**
     * Asks the helper for its status (tests and debugging); the answer is
     * stored in lastStatus and emitted as 'status'.
     */
    requestStatus() {
        this._send({cmd: 'status'});
    }

    /**
     * @returns {object} the manager's own view, for tests and debugging
     */
    getState() {
        const outputs = {};
        for (const output of this._outputs.values()) {
            outputs[output.monitorIndex] = {
                id: output.id,
                source: output.source?.uri,
                sourceState: output.source?.state,
                backgrounds: output.backgrounds.size,
                occluded: [...output.backgrounds].map(b => b.occluded),
                hasWindow: !!output.window,
                hasContent: output.hasContent,
                paused: output.paused,
                interactive: output.interactive,
            };
        }
        const shaders = {};
        for (const [background, local] of this._locals) {
            const state = shaders[local.monitorIndex] ??=
                {source: local.live.uri, backgrounds: 0, paused: true, occluded: []};
            state.backgrounds++;
            state.paused &&= local.paused;
            state.occluded.push(background.occluded);
        }
        return {
            shaders,
            helperPid: this._client?.get_pid() ?? 0,
            helperReady: this._helperReady,
            crashes: this._crashTimes.length,
            onBattery: this._onBattery,
            locked: this._isLocked(),
            outputs,
        };
    }
}

let _manager = null;

/**
 * @returns {LiveWallpaperManager}
 */
export function getManager() {
    if (!_manager)
        _manager = new LiveWallpaperManager();
    return _manager;
}
