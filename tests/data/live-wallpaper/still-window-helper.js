// Stands in for the live wallpaper helper with a window that is drawn once,
// before the source is reported as loaded, as a web page without animations
// or a video of identical frames can be. With STILL_HELPER_NO_WINDOW set it
// reports the source as loaded at once and opens no window.

import Gdk from 'gi://Gdk?version=4.0';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk?version=4.0';

const LOAD_REPORT_DELAY_MS = 3000;

const output = new GioUnix.OutputStream({fd: 1, close_fd: false});
const input = new Gio.DataInputStream({
    base_stream: new GioUnix.InputStream({fd: 0, close_fd: false}),
});
const loop = new GLib.MainLoop(null, false);

function send(event) {
    output.write_all(`${JSON.stringify(event)}\n`, null);
}

function showWindow(msg) {
    const window = new Gtk.Window({
        title: `org.gnome.Shell.LiveWallpaper:${msg.id}`,
        decorated: false,
        default_width: msg.width,
        default_height: msg.height,
    });
    const provider = new Gtk.CssProvider();
    provider.load_from_string('window { background: #20c0c0; }');
    Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(),
        provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
    window.present();

    GLib.timeout_add(GLib.PRIORITY_DEFAULT, LOAD_REPORT_DELAY_MS, () => {
        send({event: 'source', id: msg.source, state: 'loaded'});
        return GLib.SOURCE_REMOVE;
    });
}

function readCommand() {
    input.read_line_async(GLib.PRIORITY_DEFAULT, null, (stream, res) => {
        const [line] = stream.read_line_finish_utf8(res);
        const msg = line === null ? {cmd: 'quit'} : JSON.parse(line);
        if (msg.cmd === 'quit') {
            loop.quit();
            return;
        }
        const noWindow = GLib.getenv('STILL_HELPER_NO_WINDOW');
        if (msg.cmd === 'output' && !noWindow)
            showWindow(msg);
        if (msg.cmd === 'source' && noWindow)
            send({event: 'source', id: msg.id, state: 'loaded'});
        readCommand();
    });
}

Gtk.init();
send({event: 'ready'});
readCommand();
loop.run();
