// Helpers shared by the live wallpaper tests

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';

/**
 * @param {string} name a file in tests/data/live-wallpaper
 * @returns {string} its path
 */
export function fixturePath(name) {
    return GLib.build_filenamev(
        [GLib.getenv('LIVE_WALLPAPER_TEST_DATA'), name]);
}

/**
 * @param {string} name a file in tests/data/live-wallpaper
 * @returns {string} its URI
 */
export function fixtureUri(name) {
    return Gio.File.new_for_path(fixturePath(name)).get_uri();
}

/**
 * Waits until a condition holds.
 *
 * @param {string} what for the error message
 * @param {Function} condition
 * @param {number=} timeoutMs
 */
export async function waitFor(what, condition, timeoutMs = 20000) {
    const end = GLib.get_monotonic_time() + timeoutMs * 1000;
    while (!condition()) {
        if (GLib.get_monotonic_time() > end)
            throw new Error(`timed out waiting for ${what}`);
        // eslint-disable-next-line no-await-in-loop
        await Scripting.sleep(100);
    }
}

/**
 * @param {boolean} condition
 * @param {string} message
 */
export function assert(condition, message) {
    if (!condition)
        throw new Error(`assertion failed: ${message}`);
}

/**
 * Runs every case, and fails with all the failures rather than the first.
 *
 * @param {{[name: string]: Function}} cases name to async function
 */
export async function runCases(cases) {
    // The perf helper quits after 30 s of idling, and these tests run longer:
    // do not fail on the missing helper at the end
    await Scripting.disableHelperAutoExit();

    const failures = [];
    for (const [name, run] of Object.entries(cases)) {
        try {
            // eslint-disable-next-line no-await-in-loop
            await run();
            console.log(`ok - ${name}`);
        } catch (e) {
            console.log(`not ok - ${name}: ${e.message}\n${e.stack}`);
            failures.push(`${name}: ${e.message}`);
        }
    }
    if (failures.length > 0)
        throw new Error(failures.join('\n'));
}

// The solid colours of the fixtures
export const Colors = {
    NONE: [0x40, 0x40, 0x40], // no picture: primary-color
    STILL: [0x80, 0x20, 0xa0], // still.png
    VIDEO: [0xe6, 0xd2, 0x28], // video.webm
    PAGE: [0x20, 0xc0, 0xc0], // page.html, static-page.html
    SHADER: [0xff, 0x80, 0x00], // color.frag
    LIGHT: [220, 40, 40], // light-dark.heic, light
    DARK: [40, 200, 60], // light-dark.heic, dark
};

/**
 * Makes the desktop follow the background settings (the test tool forces a
 * fixed image), with nothing covering it.
 */
export async function initDesktop() {
    Main.layoutManager._bgManagers[0]._backgroundSource._overrideImage = null;

    const settings = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    // To tell a background without any picture from one showing still.png
    settings.set_string('primary-color', '#404040');

    Main.overview.hide();
    await waitFor('the overview to close', () => !Main.overview.visible);
}

/** @param {string} uri the new wallpaper, for both color schemes */
export function setWallpaper(uri) {
    const settings = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    settings.set_string('picture-uri', uri);
    settings.set_string('picture-uri-dark', uri);
}

/** @returns {object} the primary monitor's current Meta.Background */
export function desktopBackground() {
    return Main.layoutManager._bgManagers[0].backgroundActor.content.background;
}

/**
 * Waits until the desktop shows a colour.
 *
 * @param {number[]} color red, green and blue
 */
export async function waitForColor(color) {
    const screenshot = new Shell.Screenshot();
    const end = GLib.get_monotonic_time() + 20 * GLib.USEC_PER_SEC;
    let seen;
    do {
        // eslint-disable-next-line no-await-in-loop
        await Scripting.sleep(200);
        // eslint-disable-next-line no-await-in-loop
        const [pixel] = await screenshot.pick_color(40, 680);
        seen = [pixel.red, pixel.green, pixel.blue];
        if (seen.every((v, i) => Math.abs(v - color[i]) <= 12))
            return;
    } while (GLib.get_monotonic_time() < end);

    throw new Error(`the desktop shows ${seen}, not ${color}`);
}

/**
 * Copies the start of a fixture, or all of it, to a temporary file.
 *
 * @param {string} name the fixture
 * @param {string} newName the name of the copy
 * @param {number=} length
 * @returns {string} the URI of the copy
 */
export function copyFixture(name, newName, length) {
    const [, bytes] = GLib.file_get_contents(fixturePath(name));
    const dir = GLib.Dir.make_tmp('live-wallpaper-XXXXXX');
    const path = GLib.build_filenamev([dir, newName]);
    GLib.file_set_contents(path, bytes.subarray(0, length));
    return Gio.File.new_for_path(path).get_uri();
}
