// Video and web wallpapers, and which files are taken for live wallpapers

import Gio from 'gi://Gio';

import * as LiveWallpaper from 'resource:///org/gnome/shell/ui/liveWallpaper.js';

import {
    Colors, assert, copyFixture, desktopBackground, fixturePath, fixtureUri,
    initDesktop, runCases, setWallpaper, waitFor, waitForColor,
} from './liveWallpaperCommon.js';

export var METRICS = {};

const {Kind} = LiveWallpaper;

/** @returns {void} */
export async function run() {
    await initDesktop();

    const manager = LiveWallpaper.getManager();
    const settings = new Gio.Settings({schema_id: 'org.gnome.shell.live-wallpaper'});
    const output = () => manager.getState().outputs[0];

    const resolve = (name, contentType) => LiveWallpaper.resolve(
        Gio.File.new_for_path(fixturePath(name)), contentType, null);

    const showLive = async (uri, color) => {
        // the source of a descriptor is the video or page it names
        const name = uri.split('/').at(-1).replace('.livewallpaper', '');
        setWallpaper(uri);
        await waitFor(`${name} to be shown`, () => output()?.hasContent &&
            output().source.split('/').at(-1).startsWith(name === 'web' ? 'page' : name));
        await waitForColor(color);
    };

    await runCases({
        'files are recognized by name, then by content': async () => {
            const cases = [
                ['video.webm', 'video/webm', Kind.VIDEO],
                ['color.frag', 'text/plain', Kind.SHADER],
                ['light-dark.heic', 'image/heif', Kind.DYNAMIC],
                ['still.png', 'image/png', null],
                // without an extension, as the wallpaper portal saves them
                ['background', 'video/mp4', Kind.VIDEO],
                ['background', 'image/heif', Kind.DYNAMIC],
                ['background', 'image/png', null],
                // never code for the compositor or a web page
                ['background', 'text/plain', null],
                ['background', 'application/octet-stream', null],
                ['background', 'text/html', null],
            ];
            for (const [name, type, kind] of cases) {
                // eslint-disable-next-line no-await-in-loop
                const live = await resolve(name, type);
                assert((live?.kind ?? null) === kind,
                    `${name} (${type}) resolved to ${live?.kind}, not ${kind}`);
            }

            const isCandidate = name =>
                LiveWallpaper.isCandidate(Gio.File.new_for_path(`/tmp/${name}`));
            assert(isCandidate('background'), 'a file without extension may be live');
            assert(!isCandidate('a.png'), 'a PNG is not live');
        },
        'bad descriptors are refused': async () => {
            const descriptors = [
                '[Live Wallpaper]\nType=program\nSource=x\n',
                '[Live Wallpaper]\nType=video\n',
                'Type=video\n',
            ];
            for (const text of descriptors) {
                const [file, stream] = Gio.File.new_tmp('XXXXXX.livewallpaper');
                stream.output_stream.write_all(text, null);
                stream.close(null);
                let refused = false;
                try {
                    // eslint-disable-next-line no-await-in-loop
                    await LiveWallpaper.resolve(file, 'text/plain', null);
                } catch {
                    refused = true;
                }
                assert(refused, `accepted: ${text}`);
            }
        },
        'a video is shown': async () => {
            await showLive(fixtureUri('video.webm'), Colors.VIDEO);
            assert(manager.getState().helperPid > 0, 'the helper runs');
        },
        'a video without extension is shown': async () => {
            await showLive(copyFixture('video.webm', 'background'), Colors.VIDEO);
        },
        'a web page is shown': async () => {
            await showLive(fixtureUri('web.livewallpaper'), Colors.PAGE);
        },
        'a web page that draws only once is shown': async () => {
            setWallpaper(fixtureUri('web-static.livewallpaper'));
            await waitFor('the page to load', () =>
                output()?.source.endsWith('static-page.html') &&
                output().sourceState === 'loaded');
            await waitForColor(Colors.PAGE);
        },
        'disabling pauses, enabling resumes': async () => {
            await showLive(fixtureUri('video.webm'), Colors.VIDEO);
            settings.set_boolean('enabled', false);
            await waitFor('the pause', () => output().paused, 5000);
            settings.set_boolean('enabled', true);
            await waitFor('the resume', () => !output().paused, 5000);
        },
        'a broken video leaves the still image': async () => {
            setWallpaper(fixtureUri('broken-video.livewallpaper'));
            await waitFor('the failure', () => output()?.sourceState === 'failed');
            await waitForColor(Colors.STILL);
            assert(!output().hasContent, 'no window is shown');
        },
        'a page that does not load leaves the still image': async () => {
            await showLive(fixtureUri('video.webm'), Colors.VIDEO);
            setWallpaper(fixtureUri('web-missing.livewallpaper'));
            await waitFor('the failure', () => output()?.sourceState === 'failed');
            await waitForColor(Colors.STILL);
        },
        'no helper runs without a video or web wallpaper': async () => {
            setWallpaper(fixtureUri('still.png'));
            await waitForColor(Colors.STILL);
            await waitFor('the helper to stop', () =>
                manager.getState().helperPid === 0, 10000);
            assert(Object.keys(manager.getState().outputs).length === 0,
                'no output is left');
            assert(desktopBackground() !== null, 'the desktop has a background');
        },
    });
}
