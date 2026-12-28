# gnome-shell, the Arf! Arch! fork

This is a fork of [GNOME Shell](https://gitlab.gnome.org/GNOME/gnome-shell) for Arf! Arch!, a
distribution of Arch Linux for Intel Macs. It adds live and dynamic wallpapers, a highlight colour that
turns, and a door for the distribution's login screen scenery. It needs the fork of mutter,
[arf-io/mutter](https://github.com/arf-io/mutter), at the same upstream version; the two are released
as a pair: mutter's release of a version comes first.

It is not part of GNOME and GNOME does not support it. Report problems with it
[here](https://github.com/arf-io/gnome-shell/issues), not to GNOME. Upstream's own description of the
project is in [README.md](../README.md).

- What is changed and why, and how releases are numbered: [ARF-README.md](../ARF-README.md).
- Rules for coding agents and people who adapt the patches: [AGENTS.md](../AGENTS.md).

The `upstream/` branches are copies of upstream's branches, made once a day by
[sync-upstream.yml](workflows/sync-upstream.yml), which also copies upstream's tags
(the program that makes releases, `arf-forks`, fetches them from upstream itself).

The license is upstream's: GPL-2.0-or-later, see [COPYING](../COPYING).
