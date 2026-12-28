#!/usr/bin/env python3
"""What the distribution's packages count on in the fork's shell: where it loads the login scenery from,
libheif, the turning highlight's settings, and nothing of the fork's own files installed.
    python3 arf/tests/test_distribution.py TREE"""
import re
import sys
from pathlib import Path

results = []


def check(name, ok, detail=""):
    results.append(bool(ok))
    print(("PASS  " if ok else "FAIL  ") + name + ("" if ok or not detail else f"\n      {str(detail)[:600]}"))


def finish():
    print(f"\n{sum(results)}/{len(results)} passed")
    sys.exit(0 if results and all(results) else 1)


if len(sys.argv) != 2:
    sys.exit(__doc__)
TREE = Path(sys.argv[1]).resolve()


def need(name):
    """A file of the fork's tree; without it there is nothing to check."""
    path = TREE / name
    check(f"the tree has {name}", path.is_file(), path)
    if not path.is_file():
        finish()
    return path


hook = Path(__file__).resolve().parent / "fixtures/scenery-hook.diff"
added = [x[1:] for x in hook.read_text().splitlines() if x.startswith("+") and not x.startswith("+++")] if hook.is_file() else []
main = need("js/ui/main.js").read_text()
check("main.js has every line of the hook the distribution's login tests add to a stock shell",
      bool(added) and all(x + "\n" in main for x in added), [x for x in added if x + "\n" not in main][:5] or "no fixture")
check("the login scenery is loaded from where arch-mac-login installs it",
      "'/usr/share/arch-mac-login'" in need("js/ui/main.js").read_text())
check("the decoder reads through libheif (the package depends on libheif and ffmpeg for it)",
      "#include <libheif/" in need("src/gnome-shell-dynamic-wallpaper.c").read_text()
      and "dependency('libheif'" in need("src/meson.build").read_text() + need("meson.build").read_text())
check("the turning highlight follows org.arch-mac.look and is started",
      "const SCHEMA = 'org.arch-mac.look';" in need("js/ui/accentClock.js").read_text()
      and "accentClock" in (TREE / "js/ui/main.js").read_text())
# the fork's own files (ARF-README.md, AGENTS*.md, arf/, .github/) are no part of what the build installs
OWN = re.compile(r"""ARF-README|AGENTS|\.github|['"/]arf['"/]""")
WHOLE = re.compile(r"""install_subdir\s*\(\s*(['"]\.{1,2}/?['"]|meson\.(project_)?source_root)""")
builds = [p for p in TREE.rglob("meson.build") if p.relative_to(TREE).parts[0] not in ("arf", ".github")]
need("meson.build")
named = [f"{p.relative_to(TREE)}: {line.strip()}" for p in builds for line in p.read_text(errors="replace").splitlines()
         if OWN.search(line) or WHOLE.search(line)]
check(f"none of the {len(builds)} meson.build files names the fork's own files or installs a whole source folder",
      builds and not named, named[:5])

finish()
