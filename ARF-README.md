# gnome-shell, the Arf! Arch! fork

## What this fork is and is not

This is [GNOME Shell](https://gitlab.gnome.org/GNOME/gnome-shell) with a small series of patches for
Arf! Arch!, a distribution of Arch Linux for Intel Macs. It is not part of GNOME and GNOME does not
support it. Report problems with it in [this fork's issues](https://github.com/arf-io/gnome-shell/issues),
not to GNOME.

## Original intent

GNOME Shell is the desktop around the windows: the top bar, the overview, the lock and login screens
and the wallpaper. It runs inside mutter, GNOME's compositor and window manager, which puts all of it
on the screen. The distribution patches the shell for four things. In the text below, "the shell" is
GNOME Shell and "mutter" is the distribution's [mutter fork](https://github.com/arf-io/mutter).

**Wallpapers that move or change through the day.** The wallpaper settings GNOME already has
(`picture-uri` and `picture-uri-dark` of `org.gnome.desktop.background`) can name a video, a web page,
a *shader* (a small program run on the graphics processor) or a *dynamic wallpaper* (an Apple HEIC
file with several pictures and data saying when to show which). The idea: video and web pages are
drawn by a *helper*, a separate program that the shell starts, so that a crash in a media library or a
web engine does not take the session with it; mutter copies the helper's window into its own
wallpaper object, so that the desktop, the overview and the workspace switcher all show the live
picture. A shader runs inside mutter. The pictures of a HEIC file are decoded by a small separate
tool. A wallpaper that is covered, on a locked screen or on battery is paused, and a source that is
broken leaves a still image.

**The login screen's scenery.** The distribution has an animated sky behind the login screen and over
a new session, in a package of its own. The idea: the shell only opens the door. If the scenery is
installed it is loaded and started; if not, or if it fails, the screen is GNOME's own.

**A turning highlight colour.** Parts of the distribution's look slowly turn through the colour wheel,
and the accent colour of the shell's own menus, switches and focus marks is one of them. The idea: the
shell takes the colour from a clock the whole desktop shares instead of one of GNOME's named accent
colours. Changing it restyles everything the shell draws, so it is changed only when something of the
shell's own can be seen, and less often when a change costs too much.

**One picture at a time, at a chosen pace.** The distribution's default wallpaper is a dynamic one with
many pictures a day. The idea: a picture changes at regular intervals, or each at its own time, as the
person chooses, and the next one replaces it without a blend of the two.

## The modifications

Nineteen patches, listed in the order in which they are applied. The *series* is these patches as
commits on top of an upstream tag. A *shell test* starts a headless shell; a *unit test* runs one
JavaScript module on its own. Test names are those of the tests the patches add to upstream's `shell`
and `unit` suites.

### Live wallpapers

**1. `background: Add live wallpapers rendered by a helper process (video, web)`**

`picture-uri` and `picture-uri-dark` may name a video or a *descriptor*: a small key file
(`.livewallpaper`, group `[Live Wallpaper]`) with `Type`, `Source`, `Fallback` (a still image) and
`Interactive`. The shell starts the helper `org.gnome.Shell.LiveWallpaper` as a trusted Wayland client
whose windows mutter treats as wallpaper, one window per monitor. The still image is loaded first and
stays when the source is broken. If the helper crashes, the last frame stays and the helper is started
again after a delay. The lock screen gets a still copy of the current frame. The helper is paused for a
monitor when its wallpaper is covered, and everywhere when the screen is locked, on battery or when
switched off. A web page takes pointer input only if its descriptor asks for it and the setting allows
it.

- Adds: the settings schema `org.gnome.shell.live-wallpaper`, the helper (not a D-Bus service: it
  takes no arguments and speaks one JSON object per line on standard input and output), and
  `Config.GJS`.
- Areas: `js/ui/liveWallpaper.js`, `js/ui/background.js`, `js/ui/unlockDialog.js`,
  `js/dbusServices/liveWallpaper/main.js` and its meson and resource files, `js/misc/`,
  `data/org.gnome.shell.gschema.xml.in`.
- Uses from the mutter fork: background surfaces (and making one interactive), the window source, the
  occlusion state, `meta_background_get_frame()` and `meta_background_get_color_state()`.
- Tested by patch 9 in part: recognition of files and descriptors, video and web pages shown, broken
  sources, switching off and on, and the helper stopping. The lock screen's still copy, the pause when
  locked, on battery or covered, pointer input to a web page and a second monitor have no test in this
  fork.

**2. `background: Add shader wallpapers`**

`picture-uri` may name a `.frag` or `.glsl` file, or a descriptor with `Type=shader`, `MaxFPS` and
`RenderScale`, holding a `mainImage()` function as on the Shadertoy web site. mutter renders it, within
the limits of the settings `shader-max-fps` and `shader-render-scale`, and it is paused like the other
live wallpapers. A shader that does not compile is logged and the still image stays.

- Areas: `js/ui/liveWallpaper.js`, `js/ui/background.js`.
- Uses from the mutter fork: the shader source, its parameters and pausing, the occlusion state.
- Tested by patch 10 in part: rendering, pausing by switching off, removal and a shader that does not
  compile. The frame rate and scale limits have no test in this fork.

**3. `background: Add dynamic (Apple HEIC) wallpapers`**

`picture-uri` may name a HEIC file with several pictures and Apple's metadata: `solar` (positions of
the sun, for the location in the settings or from GeoClue), `h24` (times of day) or `apr` (a light and a
dark picture, following the colour scheme). This patch blends into the next picture for up to 30
minutes before its time; patch 19 removes the blend. Frames are decoded outside the shell, scaled to the monitor
and kept in `~/.cache/gnome-shell/dynamic-wallpapers`. A HEIC file without that metadata shows its
primary picture.

- Adds: the program `gnome-shell-dynamic-wallpaper` (`info FILE`, `decode FILE INDEX WIDTH HEIGHT
  OUT.png`) and the build option `-Ddynamic_wallpapers`, which needs libheif.
- Areas: `src/gnome-shell-dynamic-wallpaper.c`, `js/misc/dynamicWallpaper.js`, `js/ui/background.js`,
  `js/ui/liveWallpaper.js`, `src/meson.build`, `meson.options`.
- Tested by patch 11: `solar` and `h24` only in the unit test (parsing and scheduling), `apr` and a
  truncated file also in the headless shell. GeoClue has no test in this fork.
  [`arf/tests/test_site_picture.py`](arf/tests/README.md) compiles the decoding tool alone and decodes
  a file of 24 JPEG pictures with it.

**4. `background: Recognize live wallpapers without a file extension`**

"Set as Background" in an image viewer or file manager copies the picture to `~/.config/background`,
without an extension, so it was not recognized. Such a file is now judged by its content type: a video
is a video, a HEIF file a dynamic wallpaper. Shaders and descriptors are never taken from such a file:
any program using the wallpaper portal can provide its bytes, and those would run code in the
compositor or open web pages.

- Areas: `js/ui/liveWallpaper.js`.
- Tested by patches 9 and 11.

### Fixes and tests of the live wallpaper code

**5. `js: Fix lint errors in the live wallpaper code`**

Upstream's ESLint check failed on the code of the patches above.

- Areas: `js/misc/dynamicWallpaper.js`, `js/ui/background.js`, `js/ui/liveWallpaper.js`.
- Tested by `tools/run-eslint.sh`.

**6. `build: Require libheif 1.20 for dynamic wallpapers`**

The decoding tool calls a function added in libheif 1.20. With 1.19 the dependency check passed and
compiling the tool failed.

- Areas: `src/meson.build`.
- No test.

**7. `liveWallpaper: Recover from helper crashes without restarting the shell`**

After three crashes video and web wallpapers stayed off until the shell was restarted, while a source
that loaded before crashing the helper was restarted for ever. The crashes of the last ten minutes are
now counted, whether or not a source loaded in between, and a new wallpaper starts over.

- Areas: `js/ui/liveWallpaper.js`.
- Tested by the shell test `liveWallpaperRestart`, added by this patch with a script that stands in for
  the helper.

**8. `liveWallpaper: Show windows that drew before their source loaded`**

A page without animation, or a video of identical frames, may draw before the helper reports the source
as loaded and never again, so the wallpaper stayed on the still image. The shell now remembers that the
window drew.

- Areas: `js/ui/liveWallpaper.js`.
- Tested by the shell test `liveWallpaperStill`, added by this patch.

**9. `tests: Test video and web wallpapers`**

Shows videos and pages in a headless shell and checks the colour on the desktop, with sources that fail
to load, pausing, and the recognition of files and descriptors.

- Files: `tests/shell/liveWallpaper.js`, `liveWallpaperCommon.js`, `tests/data/live-wallpaper/`,
  `tests/meson.build`.

**10. `tests: Test shader wallpapers`**

Renders a shader in a headless shell, pauses and removes it, and checks that one that does not compile
leaves the still image.

- Files: `tests/shell/shaderWallpaper.js`, `tests/data/live-wallpaper/`, `tests/meson.build`.

**11. `tests: Test dynamic wallpapers`**

A unit test of the parsing and scheduling, and a shell test of the picture shown for each colour scheme
and of a truncated file. The shell test is built only when libheif is found. So that it can run the
decoding tool from the build directory, the shell takes `GNOME_SHELL_BUILDDIR` when that is set.

- Files: `tests/unit/dynamicWallpaper.js`, `tests/shell/dynamicWallpaper.js`, `tests/data/`,
  `tests/meson.build`, `js/ui/background.js`.

**12. `tests: Tell the still image from a plain background`**

The background colour of the test fixtures was that of their still image, so a test could pass without
the still image being shown.

- Files: `tests/shell/dynamicWallpaper.js`, `tests/shell/liveWallpaperCommon.js`.

**13. `liveWallpaper: Forget what a window drew when it goes away`**

After the helper was restarted, a monitor could be taken to have content before a new window existed.

- Areas: `js/ui/liveWallpaper.js`.
- Tested by the shell test `liveWallpaperStill`.

**14. `tests: Build what the live wallpaper tests run`**

The helper's resource bundle and the decoding tool were only built by a full build, so `meson test`
failed in a fresh build directory.

- Areas: `js/dbusServices/meson.build`, `src/meson.build`, `tests/meson.build`.
- No test.

**15. `background: Notice a dynamic wallpaper file that was replaced`**

The file's times were read once, so a session that stayed open went on showing the pictures of a file
that had been replaced. The file is now looked at before every picture.

- Areas: `js/ui/background.js`.
- No test in this fork.

### The login screen's scenery

**16. `main: Start the login screen's scenery when it is installed`**

The login screen's shell and a new session import `/usr/share/arch-mac-login/main.js` before their
screen is built, and call its `start()` once it is, before the first paint. Without the file, or if the
import or the call fails, the shell is as before. `ARCH_MAC_LOGIN_DIR` names another directory.

- Areas: `js/ui/main.js`.
- No test runs it. [`arf/tests/test_distribution.py`](arf/tests/README.md) reads in `js/ui/main.js`
  that the hook's lines and the directory are there.

### The turning highlight

**17. `theme-context: Turn the accent colour with org.arch-mac.look`**

With the key `accent-mode` of `org.arch-mac.look` set to `look`, the accent colour turns through the
hues. It is set when the overview or anything holding a modal grab (such as a menu or dialog) appears,
and steps only while that is shown; before a notification banner or on-screen display it is set once if
it is old. It does not turn on the login or lock screen, and there are no steps with power saver,
reduced motion or animations off. The shell times each step and doubles the step when the median is
above 10 ms, up to 8 s, and then stops stepping. With another mode, without the schema or after an
error the colour is GNOME's named one. The schema and the clock code (`/usr/share/arch-mac-look`) come
from the distribution.

- Adds: `st_theme_context_set_accent_color()`, and the file
  `$XDG_RUNTIME_DIR/arch-mac-look/shell-accent.json` with what the shell measured.
- Areas: `src/st/st-theme-context.c` and `.h`, `js/ui/accentClock.js`, `js/ui/main.js`,
  `js/ui/messageTray.js`, `js/ui/osdWindow.js`.
- No test in this fork runs it: [`arf/tests/test_distribution.py`](arf/tests/README.md) only reads
  that the schema's name is in `js/ui/accentClock.js` and that `js/ui/main.js` names `accentClock`.
  The distribution has a test in a headless shell, with the built packages, that reads the colour
  back and counts the steps and wake-ups.
- Differs from the package's patch by lint fixes in `js/ui/accentClock.js` (see "Before the fork had
  releases").

### The pace of timed wallpapers

**18. `background: Show a dense day of pictures in equal parts`**

An `h24` file with 24 pictures or more, each listed once and their number dividing the day evenly, is
shown one picture per equal part of the day, in the order of the pictures' own times, from local
midnight: a new one every 15 minutes for 96. Before, such a file changed at uneven intervals and
blended for up to half an hour.

- Areas: `js/misc/dynamicWallpaper.js`.
- Tested by the unit test `dynamicWallpaper`, extended by this patch.
- Differs from the package's patch by a lint fix in that test (see "Before the fork had releases").

**19. `background: One picture at a time, at a chosen pace`**

The key `pace` of `org.arch-mac.look.wallpaper` chooses `even` (the default, patch 18) or `own-times`
(each picture from its own time until the next one's). A change shows at once. No timed wallpaper blends
any more. A call that a later one has overtaken no longer sets its picture.

- Areas: `js/misc/dynamicWallpaper.js`, `js/ui/background.js`.
- The choice and the lack of blends are tested by the unit test `dynamicWallpaper`. What this patch
  changes in `js/ui/background.js` has no test that runs it:
  [`arf/tests/test_day_picture.py`](arf/tests/README.md) reads that the key is read and a change
  shown, and nothing checks the overtaken call.
- Differs from the package's patch by a lint fix in the unit test (see "Before the fork had releases").

`arf/tests/test_day_picture.py` holds the choice of picture (patches 3, 18 and 19) to recorded
answers that the distribution's own copy of the choice, in its terminal chooser, is held to as well.

## How this fork relates to the others

- It needs the distribution's **mutter fork**
  ([arf-io/mutter](https://github.com/arf-io/mutter)) at the same upstream version, and the two are
  released as a pair. Patches 1 and 2 use what that fork adds, and the shell tests of the live
  wallpapers run on it. Each fork counts its own build numbers. A release of this fork needs the mutter
  fork's release of the same upstream version to exist first: the build job builds against the newest
  one, and until there is one it answers exit 3 ("not released") unless a mutter is named to it.
- The bar that shares a row with window title bars and the live background of words and graphs are not
  patches to the shell. They are shell extensions and programs of the distribution, which use the mutter
  fork and the distribution's **GTK 4 fork**.
- Other packages of the distribution use what this fork adds: the decoding tool
  `gnome-shell-dynamic-wallpaper` and its cache directory, and the file `shell-accent.json`. The login
  scenery and the look settings are packages that the shell looks for.

In packages, the package version is the upstream version and the package release is the fork's build
number.

## Lines, releases and tags

The fork has two *lines* (long-lived branches):

- `main` is what Arf! Arch! ships. It takes the upstream tags that continue it (51.3, 51.4).
- `next` takes the tags of future releases (52.alpha, 52.beta, 52.rc, 52.0).

A tag belongs to `main` when it is of the same series (the same major number) as the release that
`main` ships, and every other newer tag belongs to `next`.

Moving `main` to a new series is one deliberate step.

A *release* of the fork is a tag `<upstream tag>-arf-<build>`, for example `51.2-arf-12`, that a
line's history bears out: its commit is on the line's first-parent chain and has two parents: first
the line's previous head, second the upstream tag with the patch commits replayed on it (the
series). Its content is upstream's tag, plus the patches, plus the fork's own files. A line
therefore only moves forward (fast-forward) and is never force-pushed. A tag of that form that the
history does not bear out is a *stray* and releases nothing (the program's model says how it tells).

The first build number for 51.2 is 12, because the distribution's gnome-shell package was at release 11
when the fork began to number releases, and the build number becomes the package release.

The fork's own files are `ARF-README.md`, the fork's agents file (`AGENTS.md`, or `AGENTS-override.md`
once upstream has an `AGENTS.md` of its own), everything under `arf/`, `.github/README.md`,
`.github/workflows/arf-*.yml` and `.github/workflows/sync-upstream.yml`. They live on the line itself
and are never part of the series.

To read the history (with release 51.2-arf-12 as the example):

```sh
git log --first-parent main        # releases and changes to the fork's files, then older history
git log 51.2..51.2-arf-12^2        # the patches of a release, one commit each
git log --first-parent main -- ARF-README.md AGENTS.md arf .github   # the fork's own files
```

And everything a release changes against upstream:

```sh
git diff 51.2 51.2-arf-12
```

The `upstream/` branches are exact copies of upstream's `main` branch and of its `gnome-*` branches
from `gnome-51` on, kept by [`sync-upstream.yml`](.github/workflows/sync-upstream.yml), which also
copies upstream's tags.
`arf-forks` does not read upstream's tags from there: it fetches them from upstream itself.

## How a new upstream tag is taken

The workflow [arf take upstream](.github/workflows/arf-take-upstream.yml) looks for a new upstream tag
every day, and can be started by hand, also for one named tag. It runs the program
[arf-forks](https://github.com/arf-io/arf-forks), which replays the series on the new tag and builds
the release commit as a candidate. The candidate is built and tested with the build job's script before
it is published: the line and the tag are pushed together. The job that publishes runs nothing of this
repository: it makes the release commit again from the same tag and date, and publishes it only when it
is the very commit that was built.

The build needs the mutter fork's release of the same upstream version. This workflow runs four hours
after the mutter fork's, so that a new tag finds it; until mutter's is released the run fails in the
build and publishes nothing.

When a patch conflicts, the program stops and reports the patch and the files; nothing is published,
the run fails, and its artifact `arf-result` says which step it was. A person or a coding agent then
adapts the series and hands it back in. The rules for that are in [AGENTS.md](AGENTS.md).

The workflow's file is the same in every Arf! Arch! fork and comes from the program's repository
(`fork/arf-take-upstream.yml`); here it has its time of day and the release of the program filled in.

## Change log

Newest first. Entries above the line "Before the fork had releases" are written by `arf-forks` at each release.

<!-- arf:changelog -->
- **51.2-arf-12** (2026-12-28): upstream 51.2; 19 patches, patches 17 to 19 differ from package release 11 by lint fixes only

### Before the fork had releases

The patches were then kept as files with the distribution's gnome-shell package. "Package release" is
the number of that package, built on upstream 51.2.

The fork's first release, `51.2-arf-12`, carries the same 19 patches as package release 11. It differs
from them only by lint fixes that upstream's ESLint check demands, with no change of behaviour. In patch 17 (`js/ui/accentClock.js`) a local
`start` is named `stepStart`, because the module exports a function `start`, and the braces around two
single-statement branches are gone. In patches 18 and 19 (`tests/unit/dynamicWallpaper.js`) one
callback parameter each is renamed so that it does not shadow.

- **2026-12-27**, package release 11: no patch change. The package depends on `ffmpeg`, through which
  libheif decodes the pictures of HEIF files that hold JPEG.
- **2026-12-27**, package release 10: patch 19 (a chosen pace, no blends).
- **2026-12-27**, package release 9: patch 18 (a dense day of pictures in equal parts).
- **2026-12-27**, package release 8: patch 17 (the turning highlight). The patch was exported twice
  under this number; the second limits the turning to when the shell's own interface is shown.
- **2026-12-27**, package release 7: no patch change. Released together with mutter's see-through live
  windows.
- **2026-12-26**, package release 6: patch 16 changed: the scenery is loaded before the screen is built
  and started before its first paint.
- **2026-12-25**, package release 5: patch 16 (the login screen's scenery).
- **2026-12-25**, package release 4: patch 15 (a replaced dynamic wallpaper file is noticed).
- **2026-12-24**, package release 3: patches 5 to 14 (tests and fixes). Patches 1 to 4 changed only in
  their patch-file headers (author and numbering).
- **2026-12-22**, package release 2: no patch change. The mutter package began to record the version
  of the `libdisplay-info` library it was built against, and this package took the same number.
- **2026-12-21**, package release 1: patches 1 to 4 (live wallpapers).
