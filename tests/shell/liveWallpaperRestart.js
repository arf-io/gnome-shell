// How the shell restarts a live wallpaper helper that fails, and when it
// gives up

import Meta from 'gi://Meta';
import GLib from 'gi://GLib';

import * as LiveWallpaper from 'resource:///org/gnome/shell/ui/liveWallpaper.js';
import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';

import {assert, fixturePath, runCases, waitFor} from './liveWallpaperCommon.js';

export var METRICS = {};

// The restart delays add up to 22 s, after which nothing may happen any more
const GIVE_UP_TIMEOUT_MS = 40000;
const QUIET_MS = 7000;

/** @returns {void} */
export async function run() {
    GLib.setenv('GNOME_SHELL_LIVE_WALLPAPER_HELPER',
        fixturePath('fake-helper.js'), true);

    const manager = LiveWallpaper.getManager();
    let started = 0;
    const log = manager._log.bind(manager);
    manager._log = message => {
        if (message.startsWith('started the helper'))
            started++;
        log(message);
    };

    let background = null;
    const show = name => {
        if (background)
            manager.detach(background);
        background = new Meta.Background({meta_display: global.display});
        manager.attach(background, 0, {
            kind: LiveWallpaper.Kind.VIDEO,
            uri: `file:///nonexistent/${name}.webm`,
            fallback: null,
            interactive: false,
        });
    };
    const running = () => manager.getState().helperReady &&
        manager.getState().outputs[0].sourceState === 'loaded';

    const expectGiveUp = async () => {
        await waitFor('three starts', () => started >= 3, GIVE_UP_TIMEOUT_MS);
        await Scripting.sleep(QUIET_MS);
        assert(started === 3, `the helper was started ${started} times, not 3`);
        assert(manager.getState().helperPid === 0, 'no helper is left running');
    };

    await runCases({
        'gives up on a source that loads and then crashes': async () => {
            started = 0;
            show('crash-after-load');
            await expectGiveUp();
        },
        'gives up on a source that crashes the helper': async () => {
            started = 0;
            show('crash-on-source');
            await expectGiveUp();
        },
        'another wallpaper is tried again after giving up': async () => {
            started = 0;
            show('good');
            await waitFor('a running helper', running, 5000);
            assert(started === 1, `the helper was started ${started} times`);
        },
        'a crash long ago does not count against the helper': async () => {
            show('other');
            await waitFor('a running helper', running, 5000);
            const longAgo = GLib.get_monotonic_time() - 3600 * GLib.USEC_PER_SEC;
            manager._crashTimes = [longAgo, longAgo];
            started = 0;
            manager._subprocess.force_exit();
            await waitFor('a restart', () => started === 1 && running(), 10000);
        },
    });
}
