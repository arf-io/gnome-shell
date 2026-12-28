# Building and testing the fork

`build.sh` builds the fork's mutter, builds this tree against it, and runs the tests that the patches
add, the checks in [arf/tests](../tests/README.md) and upstream's source checks. It is what the `build` check runs
([arf-build.yml](../../.github/workflows/arf-build.yml)), in an `archlinux:base-devel` container. On GitHub's runner the job has taken six to seven minutes, about four
of them building mutter.

## Locally

On Arch Linux, with `base-devel` installed, from the top of a checkout:

```sh
arf/ci/build.sh --deps | sudo pacman -S --needed -
arf/ci/build.sh [--mutter-ref REF] [BUILD_DIR]        # default: _arf-build
```

It builds a copy of the work tree, uncommitted changes included, and leaves files only in
`BUILD_DIR` (the programs under test also use shared memory in `/dev/shm` while they run). No
running desktop, seat or GPU is needed, and the desktop you are logged in to is left alone. No
installed mutter is used or changed: mutter goes into `BUILD_DIR/prefix`.

## Which mutter

The two forks are released as a pair. Without a name, the script takes the newest tag
`<upstream version of this tree>-arf-<number>` of
[arf-io/mutter](https://github.com/arf-io/mutter). `--mutter-ref REF` or `ARF_MUTTER_REF` names a
branch, tag or commit instead, and `ARF_MUTTER_URL` another repository. The workflow also reads the
name from `arf/ci/mutter-ref` (one line) if that file exists; it is for trials and is not kept on a
line.

Mutter is configured with `-Dtests=enabled`, because the shell's tests are built on its
`libmutter-test` library and mocked D-Bus session. All of its test suites are off, and none of its
tests runs: the mutter fork's own check does that.

## Network use

The mutter fork (and its `gvdb` subproject), upstream's subprojects `gvc`, `jasmine-gjs` and
`libshew`, `gjs-ci-tools` at a pinned commit, and ESLint's packages from the npm registry, one of them
(`eslint-config-gnome`) by git from gitlab.gnome.org.

## What it runs

- the checks of [arf/tests](../tests/README.md), on the copy of the source before mutter is fetched:
  `test_distribution.py`, `test_day_picture.py` and `test_site_picture.py`, each listed with the
  count that passed;
- upstream's `.gitlab-ci/check-potfiles.sh`, `gjs-check-syntax`, `gjs-check-potfiles` and
  `tools/run-eslint.sh`;
- the unit test `dynamicWallpaper`;
- the shell tests `liveWallpaper`, `liveWallpaperRestart`, `liveWallpaperStill`, `shaderWallpaper`
  and `dynamicWallpaper`, each in a headless shell.

The web pages of the shell tests are loaded in WebKit's sandbox where one can be made. In a
container that refuses new namespaces, such as the one of the GitHub job, the tests run without it,
and the summary says so.

It ends with a summary of every check and test case. The logs are in `BUILD_DIR/build/meson-logs/`.

Exit status:

- 0: both builds succeeded and every check and test case passed;
- 1: something failed, was skipped or did not run (listed as "FAILED" or "not run");
- 2: wrong usage;
- 3: no mutter was named and the mutter fork has no release for this upstream version yet. Nothing
  was built.

## What it does not run

- Upstream's other shell and unit tests. The patches change code that they cover; this check does not
  tell whether they still pass.
- Anything for patch 15 (a replaced wallpaper file): the fork has no test for it.
- The login scenery and the turning highlight (patches 16 and 17) in a running shell: `arf/tests`
  only reads source lines of them.
- Patches 1 to 3 and 19 are tested only in part; see [ARF-README.md](../../ARF-README.md).
