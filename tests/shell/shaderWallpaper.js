// Shader wallpapers, rendered in the compositor

import Gio from 'gi://Gio';

import * as LiveWallpaper from 'resource:///org/gnome/shell/ui/liveWallpaper.js';
import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';

import {
    Colors, assert, fixtureUri, initDesktop, runCases, setWallpaper, waitFor,
    waitForColor,
} from './liveWallpaperCommon.js';

export var METRICS = {};

/** @returns {void} */
export async function run() {
    await initDesktop();

    const manager = LiveWallpaper.getManager();
    const settings = new Gio.Settings({schema_id: 'org.gnome.shell.live-wallpaper'});
    const shader = () => manager.getState().shaders[0];

    await runCases({
        'a shader is rendered without a helper process': async () => {
            setWallpaper(fixtureUri('color.frag'));
            await waitFor('the shader', () => shader());
            await waitForColor(Colors.SHADER);
            assert(manager.getState().helperPid === 0, 'no helper runs');
        },
        'disabling pauses, enabling resumes': async () => {
            settings.set_boolean('enabled', false);
            await waitFor('the pause', () => shader().paused, 5000);
            settings.set_boolean('enabled', true);
            await waitFor('the resume', () => !shader().paused, 5000);
        },
        'another wallpaper ends the shader': async () => {
            setWallpaper(fixtureUri('still.png'));
            await waitForColor(Colors.STILL);
            await waitFor('the shader to go', () => !shader(), 10000);
        },
        'a shader that does not compile leaves the still image': async () => {
            setWallpaper(fixtureUri('color.frag'));
            await waitForColor(Colors.SHADER);
            setWallpaper(fixtureUri('broken-shader.livewallpaper'));
            await waitForColor(Colors.STILL);
            await Scripting.sleep(1000);
            assert(!shader(), 'the broken shader is not running');
        },
    });
}
