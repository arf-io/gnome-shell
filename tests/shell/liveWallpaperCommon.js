// Helpers shared by the live wallpaper tests

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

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
 * @param {Object<string, Function>} cases name to async function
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
