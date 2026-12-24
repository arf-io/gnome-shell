// Stands in for the live wallpaper helper, to test how the shell treats a
// helper that fails. It speaks the protocol of
// js/dbusServices/liveWallpaper/main.js without opening any window. The
// source URI chooses the behaviour:
//   *crash-on-source*  exit as soon as the source arrives
//   *crash-after-load* report the source as loaded, then exit
//   anything else      report the source as loaded and keep running

import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import System from 'system';

const output = new GioUnix.OutputStream({fd: 1, close_fd: false});
const input = new Gio.DataInputStream({
    base_stream: new GioUnix.InputStream({fd: 0, close_fd: false}),
});
const loop = new GLib.MainLoop(null, false);

function send(event) {
    output.write_all(`${JSON.stringify(event)}\n`, null);
}

function readCommand() {
    input.read_line_async(GLib.PRIORITY_DEFAULT, null, (stream, res) => {
        const [line] = stream.read_line_finish_utf8(res);
        if (line === null) {
            loop.quit();
            return;
        }

        const msg = JSON.parse(line);
        if (msg.cmd === 'quit') {
            loop.quit();
            return;
        }

        if (msg.cmd === 'source') {
            if (msg.uri.includes('crash-on-source'))
                System.exit(1);
            send({event: 'source', id: msg.id, state: 'loaded'});
            if (msg.uri.includes('crash-after-load')) {
                // Late enough for the shell to have read the report
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500,
                    () => System.exit(1));
            }
        }
        readCommand();
    });
}

send({event: 'ready'});
readCommand();
loop.run();
