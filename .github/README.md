# gnome-shell, with live wallpapers

This is a fork of [GNOME gnome-shell](https://gitlab.gnome.org/GNOME/gnome-shell). It carries four changes that let
shaders, videos, web pages and Apple dynamic HEIC files be used as the desktop wallpaper. It needs
the matching fork of mutter, [arf-io/mutter](https://github.com/arf-io/mutter).

It is not part of GNOME and GNOME does not support it. Report problems with it
[here](https://github.com/arf-io/gnome-shell/issues), not to GNOME. Upstream's own description of the
project is in [README.md](../README.md).

## What is changed

Four commits on top of upstream gnome-shell 51.2:

- `background: Recognize live wallpapers without a file extension`
- `background: Add dynamic (Apple HEIC) wallpapers`: a HEIC file with Apple time-of-day or solar metadata changes through the day.
- `background: Add shader wallpapers`: a fragment shader file can be the wallpaper.
- `background: Add live wallpapers rendered by a helper process (video, web)`: a video file or a web page can be the wallpaper.

To see them exactly: `git log 51.2..gnome-51`.

## Branches

| Branch | What it is |
|---|---|
| `gnome-51` | Upstream's 51 series plus the four changes. The Arch packages `arch-mac-mutter` and `arch-mac-gnome-shell` are built from this line. |
| `main` | The default branch. Today it holds the same commits as `gnome-51`; the changes have not been ported to upstream's development branch yet. |
| `upstream/main`, `upstream/gnome-51`, ... | Exact copies of upstream's branches. Only the workflow below moves them. |

Upstream's tags are copied as they are.

## How upstream gets here

[.github/workflows/sync-upstream.yml](workflows/sync-upstream.yml) runs every six hours. It copies
upstream's `main` and `gnome-*` branches from gitlab.gnome.org to the `upstream/` branches here, and
copies the tags. It never forces a push and never touches `main` or `gnome-51`.

Merging upstream's changes into `gnome-51` and `main` is not automatic in this repository.

## License

The same as upstream: GPL-2.0-or-later. See [COPYING](../COPYING).
