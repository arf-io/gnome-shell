// Live wallpaper helper (org.gnome.Shell.LiveWallpaper).
//
// gnome-shell launches this as a trusted Wayland client (Meta.WaylandClient
// with the background-surface role, see js/ui/liveWallpaper.js), so that
// GStreamer and WebKit never run inside the compositor: if they crash or hang,
// only this process is affected, and the shell keeps a still frame and
// restarts it.
//
// Each *output* is one undecorated toplevel, which the compositor sizes to
// cover one monitor. Mutter never shows these windows themselves (unless the
// shell makes a web wallpaper interactive); their content is drawn by the
// background actors (desktop, overview, workspace thumbnails) through
// Meta.Background.set_window_source(). Each output shows one *source* (a
// video or a web page); outputs on several monitors share a video decoder.
//
// Protocol: one JSON object per line.
// Commands on stdin:
//   {"cmd": "source", "id": S, "kind": "video"|"web", "uri": U, "options": {}}
//   {"cmd": "remove-source", "id": S}
//   {"cmd": "output", "id": O, "source": S, "width": W, "height": H}
//   {"cmd": "remove-output", "id": O}
//   {"cmd": "pause", "id": O, "paused": bool}
//       A source runs while at least one of its outputs is not paused.
//   {"cmd": "status"}
//   {"cmd": "quit"}
// Events on stdout:
//   {"event": "ready", "pid": N}
//   {"event": "source", "id": S, "state": "loaded"|"error", "message": M}
//   {"event": "status", "sources": {S: {...}}, "outputs": {O: {...}}}
//   {"event": "error", "message": M}
// EOF on stdin (the shell went away) quits.

import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';

export const WINDOW_TITLE_PREFIX = 'org.gnome.Shell.LiveWallpaper:';

const CSS = `
window.live-wallpaper, window.live-wallpaper > * {
    background: black;
}
`;

class Channel {
    constructor() {
        this._stream = new Gio.DataOutputStream({
            base_stream: new GioUnix.OutputStream({fd: 1, close_fd: false}),
        });
    }

    send(obj) {
        try {
            this._stream.put_string(`${JSON.stringify(obj)}\n`, null);
            this._stream.flush(null);
        } catch (e) {
            // The shell is gone; EOF on stdin ends us.
            console.warn(`live-wallpaper: cannot write to the shell: ${e.message}`);
        }
    }
}

class VideoSource {
    constructor(id, uri, channel) {
        this.id = id;
        this._channel = channel;
        this._running = false;

        this._media = Gtk.MediaFile.new_for_file(Gio.File.new_for_uri(uri));
        this._media.set_muted(true);
        // GtkMediaStream:loop restarts the GStreamer pipeline with new
        // stream ids and then loses the video stream (GTK 4.24 + GstPlay);
        // seeking back ourselves keeps the pipeline.
        this._media.set_loop(false);
        this._media.connect('notify::ended', () => {
            if (this._media.ended && this._running) {
                this._media.seek(0);
                this._media.play();
            }
        });
        this._media.connect('notify::prepared', () => {
            if (this._media.prepared && !this._media.error)
                this._channel.send({event: 'source', id, state: 'loaded'});
        });
        this._media.connect('notify::error', () => {
            const error = this._media.get_error();
            if (error) {
                this._channel.send({
                    event: 'source', id, state: 'error',
                    message: `video: ${error.message}`,
                });
            }
        });
    }

    createWidget() {
        return new Gtk.Picture({
            paintable: this._media,
            content_fit: Gtk.ContentFit.COVER,
            can_shrink: true,
            hexpand: true,
            vexpand: true,
        });
    }

    setRunning(running) {
        this._running = running;
        if (running)
            this._media.play();
        else
            this._media.pause();
    }

    status() {
        return {
            kind: 'video',
            running: this._running,
            playing: this._media.playing,
            timestamp: this._media.timestamp / 1e6,
            duration: this._media.duration / 1e6,
        };
    }

    destroy() {
        this._running = false;
        this._media.pause();
        this._media.clear();
        this._media = null;
    }
}

let WebKit = null;

class WebView {
    constructor(source) {
        this._source = source;
        this._paused = false;

        this.view = new WebKit.WebView({
            network_session: source.session,
            settings: source.settings,
            hexpand: true,
            vexpand: true,
        });
        this.view.set_is_muted(true);
        this.view.set_background_color(new Gdk.RGBA({red: 0, green: 0, blue: 0, alpha: 1}));
        // No pop-ups, no permissions (location, camera, notifications...),
        // no downloads, no link navigation.
        this.view.connect('create', () => null);
        this.view.connect('permission-request', (v, request) => {
            request.deny();
            return true;
        });
        this.view.connect('decide-policy', (v, decision, type) => {
            if (type === WebKit.PolicyDecisionType.NEW_WINDOW_ACTION) {
                decision.ignore();
                return true;
            }
            if (type === WebKit.PolicyDecisionType.RESPONSE &&
                !decision.is_mime_type_supported()) {
                decision.ignore();
                return true;
            }
            if (type === WebKit.PolicyDecisionType.NAVIGATION_ACTION &&
                decision.get_navigation_action().is_user_gesture()) {
                decision.ignore();
                return true;
            }
            return false;
        });
        this.view.connect('load-failed', (v, event, uri, error) => {
            source.reportError(`web: ${uri}: ${error.message}`);
            return false;
        });
        this.view.connect('web-process-terminated', (v, reason) => {
            source.reportError(`web: web process terminated (${reason})`);
        });
        this.view.connect('load-changed', (v, event) => {
            if (event === WebKit.LoadEvent.FINISHED)
                source.reportLoaded();
        });

        this.stack = new Gtk.Stack({hexpand: true, vexpand: true});
        this.stack.add_named(this.view, 'live');
        this.still = new Gtk.Picture({content_fit: Gtk.ContentFit.COVER});
        this.stack.add_named(this.still, 'still');
        this.view.load_uri(source.uri);
    }

    // Pausing a web page = showing a still of it and hiding the view, which
    // makes the page hidden (Page Visibility API): WebKit stops
    // requestAnimationFrame and CSS animations and throttles timers.
    setPaused(paused) {
        if (paused === this._paused)
            return;
        this._paused = paused;

        if (!paused) {
            this.stack.visible_child_name = 'live';
            return;
        }

        this.view.get_snapshot(WebKit.SnapshotRegion.VISIBLE,
            WebKit.SnapshotOptions.NONE, null, (v, res) => {
                try {
                    this.still.paintable = v.get_snapshot_finish(res);
                } catch (e) {
                    console.warn(`live-wallpaper: web snapshot failed: ${e.message}`);
                }
                if (this._paused)
                    this.stack.visible_child_name = 'still';
            });
    }
}

class WebSource {
    constructor(id, uri, options, channel) {
        this.id = id;
        this.uri = uri;
        this._channel = channel;
        this._views = new Set();
        this._loaded = false;

        if (!WebKit)
            throw new Error('web: WebKitGTK 6.0 is not available');

        if (!/^(https?|file):/.test(uri))
            throw new Error(`web: unsupported URI ${uri}`);

        // Ephemeral: no cookies, cache or storage on disk, and nothing shared
        // with any browser profile.
        this.session = WebKit.NetworkSession.new_ephemeral();
        this.settings = new WebKit.Settings({
            enable_developer_extras: false,
            enable_back_forward_navigation_gestures: false,
            enable_webrtc: false,
            enable_media_stream: false,
            enable_encrypted_media: false,
            enable_webaudio: false,
            javascript_can_open_windows_automatically: false,
            allow_file_access_from_file_urls: false,
            allow_universal_access_from_file_urls: false,
            media_playback_requires_user_gesture: false,
        });
    }

    createWidget() {
        const webView = new WebView(this);
        this._views.add(webView);
        webView.stack.connect('destroy', () => this._views.delete(webView));
        return webView.stack;
    }

    setPausedFor(widget, paused) {
        for (const webView of this._views) {
            if (webView.stack === widget)
                webView.setPaused(paused);
        }
    }

    setRunning() {
    }

    reportLoaded() {
        if (this._loaded)
            return;
        this._loaded = true;
        this._channel.send({event: 'source', id: this.id, state: 'loaded'});
    }

    reportError(message) {
        this._channel.send({event: 'source', id: this.id, state: 'error', message});
    }

    status() {
        return {
            kind: 'web',
            loaded: this._loaded,
            paused: [...this._views].map(v => v._paused),
        };
    }

    destroy() {
        this._views.clear();
    }
}

class Output {
    constructor(id) {
        this.id = id;
        this.sourceId = null;
        this.paused = false;
        this.widget = null;
        this.window = new Gtk.Window({
            title: `${WINDOW_TITLE_PREFIX}${id}`,
            decorated: false,
            resizable: true,
            css_classes: ['live-wallpaper'],
        });
    }

    setSource(source) {
        this.sourceId = source?.id ?? null;
        this.widget = source?.createWidget() ?? null;
        this.window.set_child(this.widget);
    }

    destroy() {
        this.window.destroy();
    }
}

class Helper {
    constructor() {
        this._channel = new Channel();
        this._sources = new Map();
        this._outputs = new Map();
        this._loop = new GLib.MainLoop(null, false);

        const provider = new Gtk.CssProvider();
        provider.load_from_string(CSS);
        Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(),
            provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
    }

    run() {
        this._input = new Gio.DataInputStream({
            base_stream: new GioUnix.InputStream({fd: 0, close_fd: false}),
        });
        this._readLine();
        this._channel.send({event: 'ready', pid: new Gio.Credentials().get_unix_pid()});
        this._loop.run();
    }

    _readLine() {
        this._input.read_line_async(GLib.PRIORITY_DEFAULT, null, (stream, res) => {
            let line;
            try {
                [line] = stream.read_line_finish_utf8(res);
            } catch (e) {
                console.warn(`live-wallpaper: reading commands failed: ${e.message}`);
                line = null;
            }
            if (line === null) {
                this._quit();
                return;
            }
            try {
                this._handle(JSON.parse(line));
            } catch (e) {
                this._channel.send({event: 'error', message: `${e.message}`});
            }
            this._readLine();
        });
    }

    _handle(msg) {
        switch (msg.cmd) {
        case 'source':
            this._setSource(msg);
            break;
        case 'remove-source':
            this._removeSource(msg.id);
            break;
        case 'output':
            this._setOutput(msg);
            break;
        case 'remove-output':
            this._outputs.get(msg.id)?.destroy();
            this._outputs.delete(msg.id);
            this._syncRunning();
            break;
        case 'pause':
            this._setPaused(msg.id, !!msg.paused);
            break;
        case 'status':
            this._sendStatus();
            break;
        case 'quit':
            this._quit();
            break;
        default:
            throw new Error(`unknown command ${msg.cmd}`);
        }
    }

    _setSource(msg) {
        this._removeSource(msg.id);

        let source;
        try {
            switch (msg.kind) {
            case 'video':
                source = new VideoSource(msg.id, msg.uri, this._channel);
                break;
            case 'web':
                source = new WebSource(msg.id, msg.uri, msg.options ?? {}, this._channel);
                break;
            default:
                throw new Error(`unsupported kind ${msg.kind}`);
            }
        } catch (e) {
            this._channel.send({event: 'source', id: msg.id, state: 'error', message: e.message});
            return;
        }
        this._sources.set(msg.id, source);

        for (const output of this._outputs.values()) {
            if (output.sourceId === msg.id)
                output.setSource(source);
        }
        this._syncRunning();
    }

    _removeSource(id) {
        const source = this._sources.get(id);
        if (!source)
            return;
        for (const output of this._outputs.values()) {
            if (output.sourceId === id) {
                output.setSource(null);
                output.sourceId = id;
            }
        }
        source.destroy();
        this._sources.delete(id);
    }

    _setOutput(msg) {
        let output = this._outputs.get(msg.id);
        if (!output) {
            output = new Output(msg.id);
            this._outputs.set(msg.id, output);
        }
        if (output.sourceId !== msg.source || !output.widget)
            output.setSource(this._sources.get(msg.source) ?? null);
        output.sourceId = msg.source;
        // The compositor sizes the window to its monitor; this is a first guess.
        output.window.set_default_size(msg.width, msg.height);
        output.window.present();
        this._syncRunning();
    }

    _setPaused(id, paused) {
        const output = this._outputs.get(id);
        if (!output)
            return;
        output.paused = paused;
        const source = this._sources.get(output.sourceId);
        if (source instanceof WebSource && output.widget)
            source.setPausedFor(output.widget, paused);
        this._syncRunning();
    }

    _syncRunning() {
        for (const source of this._sources.values()) {
            const running = [...this._outputs.values()].some(
                o => o.sourceId === source.id && !o.paused);
            source.setRunning(running);
        }
    }

    _sendStatus() {
        const sources = {};
        for (const [id, source] of this._sources)
            sources[id] = source.status();
        const outputs = {};
        for (const [id, output] of this._outputs) {
            outputs[id] = {
                source: output.sourceId,
                paused: output.paused,
                width: output.window.get_width(),
                height: output.window.get_height(),
            };
        }
        this._channel.send({event: 'status', sources, outputs});
    }

    _quit() {
        for (const id of [...this._sources.keys()])
            this._removeSource(id);
        for (const output of this._outputs.values())
            output.destroy();
        this._outputs.clear();
        this._loop.quit();
    }
}

/** @returns {Promise<void>} */
export async function main() {
    try {
        WebKit = (await import('gi://WebKit?version=6.0')).default;
    } catch (e) {
        console.warn(`live-wallpaper: no web wallpapers: ${e.message}`);
    }
    Gtk.init();
    new Helper().run();
}
