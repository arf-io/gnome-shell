// Dynamic HEIF wallpapers
//
// light-dark.heic has two solid 64x36 frames, red and green, and the Apple
// metadata apple_desktop:apr {l: 0, d: 1} in the XMP of the first.

import Gio from 'gi://Gio';

import * as LiveWallpaper from 'resource:///org/gnome/shell/ui/liveWallpaper.js';

import {
    Colors, assert, copyFixture, fixtureUri, initDesktop, runCases, setWallpaper,
    waitForColor,
} from './liveWallpaperCommon.js';

export var METRICS = {};

/** @returns {void} */
export async function run() {
    await initDesktop();

    const manager = LiveWallpaper.getManager();
    const interfaceSettings =
        new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});

    await runCases({
        'the frame follows the color scheme': async () => {
            setWallpaper(fixtureUri('light-dark.heic'));
            await waitForColor(Colors.LIGHT);
            interfaceSettings.set_string('color-scheme', 'prefer-dark');
            await waitForColor(Colors.DARK);
            interfaceSettings.set_string('color-scheme', 'default');
            await waitForColor(Colors.LIGHT);
        },
        'a file without extension is taken as HEIF by content': async () => {
            setWallpaper(fixtureUri('still.png'));
            await waitForColor(Colors.STILL);
            // only a dynamic wallpaper has a second frame for the dark style
            interfaceSettings.set_string('color-scheme', 'prefer-dark');
            setWallpaper(copyFixture('light-dark.heic', 'background'));
            await waitForColor(Colors.DARK);
            interfaceSettings.set_string('color-scheme', 'default');
        },
        'a truncated file leaves the background color': async () => {
            setWallpaper(copyFixture('light-dark.heic', 'truncated.heic', 400));
            await waitForColor(Colors.NONE);
            // and the next wallpaper still works
            setWallpaper(fixtureUri('light-dark.heic'));
            await waitForColor(Colors.LIGHT);
        },
    });

    assert(manager.getState().helperPid === 0, 'no helper process is involved');
}
