// A live wallpaper that draws nothing more after it was reported as loaded

import Meta from 'gi://Meta';
import GLib from 'gi://GLib';

import * as LiveWallpaper from 'resource:///org/gnome/shell/ui/liveWallpaper.js';
import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';

export var METRICS = {};

/** @returns {void} */
export async function run() {
    GLib.setenv('GNOME_SHELL_LIVE_WALLPAPER_HELPER',
        GLib.getenv('LIVE_WALLPAPER_STILL_HELPER'), true);

    const manager = LiveWallpaper.getManager();
    const background = new Meta.Background({meta_display: global.display});
    manager.attach(background, 0, {
        kind: LiveWallpaper.Kind.WEB,
        uri: 'file:///nonexistent/still.html',
        fallback: null,
        interactive: false,
    });

    const state = () => manager.getState().outputs[0];
    const waitFor = async (what, condition) => {
        for (let i = 0; i < 100; i++) {
            if (condition())
                return;
            // eslint-disable-next-line no-await-in-loop
            await Scripting.sleep(100);
        }
        throw new Error(`${what}: ${JSON.stringify(state())}`);
    };

    await waitFor('the window was never shown', () => state()?.hasContent);

    // The window goes with a helper that dies; what it drew must not count
    // for the next one
    const firstPid = manager.getState().helperPid;
    GLib.setenv('STILL_HELPER_NO_WINDOW', '1', true);
    manager._subprocess.force_exit();
    await waitFor('the helper did not come back', () =>
        manager.getState().helperReady && manager.getState().helperPid !== firstPid);
    await Scripting.sleep(1000);
    if (state().hasContent)
        throw new Error(`content without a window: ${JSON.stringify(state())}`);
}
