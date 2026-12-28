# The distribution's checks of the patches

Checks that Arf! Arch! kept of what its packages count on in this fork. The
[build job](../ci/README.md) runs them on its copy of the source, before it fetches and builds mutter,
and lists each file with the count of what passed. None of them needs the shell built or starts it.

## `test_distribution.py`: what the packages count on

These read the source text.

| check | what it protects in the distribution |
| ----- | ------------------------------------ |
| `main.js` has every line of the login hook (`fixtures/scenery-hook.diff`) | the distribution's login tests add the same hook to a stock shell (patch 16) |
| the login scenery is loaded from `/usr/share/arch-mac-login` | where the `arch-mac-login` package installs it (patch 16) |
| the decoder reads through libheif | the package depends on libheif and ffmpeg for it |
| the turning highlight follows `org.arch-mac.look` and is started | the distribution's look setting turns the accent colour (patch 17) |
| no `meson.build` names the fork's own files or installs a whole source folder | the package has nothing of `arf/` or `.github/` |

## `test_day_picture.py`: which picture of a day is now

`js/misc/dynamicWallpaper.js`, run by `gjs`, gives the answers recorded in `fixtures/shell.json.gz`
in three time zones. The distribution's terminal chooser (`arch-mac-earth`) is held to the same
answers, so both show the same picture. It also reads in `js/ui/background.js` that the shell takes
the `pace` key and shows a change of it at once.

## `test_site_picture.py`: the wallpaper site's pictures

`fixtures/site.heic` has the coding of the distribution's wallpaper site: 24 JPEG pictures in HEIF.
The check compiles `src/gnome-shell-dynamic-wallpaper.c` alone, decodes every picture with it, sees
that libheif's ffmpeg plugin is what reads them, and runs the frame chooser on the file at both paces.

## Locally

On Arch Linux, from the top of a clean checkout, with `gcc`, `pkgconf`, `gjs`, `python-gobject`,
`gdk-pixbuf2`, `cairo`, `libheif` and `ffmpeg` installed:

```sh
python3 -B arf/tests/test_distribution.py .
python3 -B arf/tests/test_day_picture.py .
python3 -B arf/tests/test_site_picture.py .
```

They write only into temporary folders. `test_distribution.py` reads every `meson.build` below the
folder it is given, so a `_arf-build` left in the checkout is read too.
