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

    for (let i = 0; i < 100; i++) {
        if (manager.getState().outputs[0]?.hasContent)
            return;
        // eslint-disable-next-line no-await-in-loop
        await Scripting.sleep(100);
    }
    throw new Error('the window was never shown: ' +
        `${JSON.stringify(manager.getState().outputs[0])}`);
}
