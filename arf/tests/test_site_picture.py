#!/usr/bin/env python3
"""The wallpaper site's coding (24 JPEG pictures in HEIF, fixtures/site.heic): the fork's decoder, built
here, and its frame chooser. Needs gcc, gjs, python-gobject and libheif's and cairo's headers, and
libheif's ffmpeg plugin.
    python3 arf/tests/test_site_picture.py TREE"""
import atexit
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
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


FIXTURE = Path(__file__).resolve().parent / "fixtures/site.heic"
source = need("src/gnome-shell-dynamic-wallpaper.c")
module = need("js/misc/dynamicWallpaper.js")
check("the fixture is there", FIXTURE.is_file())
flags = subprocess.run(["pkg-config", "--cflags", "--libs", "libheif", "cairo", "gio-2.0"], capture_output=True,
                       text=True) if shutil.which("gcc") and shutil.which("pkg-config") else None
check("there are gcc, gjs, python-gobject and the headers of libheif, cairo and gio",
      flags and flags.returncode == 0 and shutil.which("gjs"))
try:
    import gi
    gi.require_version("GdkPixbuf", "2.0")
    from gi.repository import GdkPixbuf
except (ImportError, ValueError):
    check("there is python-gobject", False)
if not all(results):
    finish()
packet = re.search(rb"<\?xpacket begin.*?<\?xpacket end=\"w\"\?>", FIXTURE.read_bytes(), re.S).group().decode()
work = Path(tempfile.mkdtemp(prefix="arf-site-picture."))
atexit.register(shutil.rmtree, work, ignore_errors=True)
start = 1798329600000                                       # 2026-12-27 00:00 UTC
INSTANTS = [start + s * 1000 for s in (0, 27000, 43200, 86399)]
EXPECTED = {"even": [0, 7, 12, 23], "own-times": [0, 12, 20, 23]}
(work / "run.js").write_text(f"""
import * as W from 'file://{module}';
import System from 'system';
const meta = W.parseMetadata({json.dumps(packet)}, 24);
print(JSON.stringify(['even', 'own-times'].map(pace => System.programArgs.map(ms =>
    W.schedule(W.getKeyframes(meta, new Date(+ms), null, pace), new Date(+ms)).from))));
""")
ran = subprocess.run(["gjs", "-m", str(work / "run.js"), *map(str, INSTANTS)], capture_output=True, text=True,
                     env=dict(os.environ, TZ="UTC"))
check("the shell's chooser on the wallpaper site's coding, at both paces",
      ran.returncode == 0 and json.loads(ran.stdout) == list(EXPECTED.values()), ran.stdout + ran.stderr)
tool = work / "decoder"
(work / "config.h").write_text("")                          # meson's; the decoder takes nothing from it
built = subprocess.run(["gcc", "-I", str(work), "-o", str(tool), str(source), *flags.stdout.split(), "-lm"],
                       capture_output=True, text=True)
check("the decoder builds", built.returncode == 0, built.stderr)
if built.returncode:
    finish()
if True:
    said = subprocess.run([tool, "info", FIXTURE], capture_output=True, text=True)
    info = json.loads(said.stdout or "{}")
    check("it counts 24 pictures of 16 x 16, the first the primary, and reads the packet",
          (info.get("frames"), info.get("primary"), info.get("width"), info.get("height")) == (24, 0, 16, 16)
          and info.get("xmp") == packet, said.stderr or info)

    def decode(index, **env):
        out = work / f"{index}.png"
        out.unlink(missing_ok=True)
        ran = subprocess.run([tool, "decode", FIXTURE, str(index), "16", "16", out], capture_output=True, text=True,
                             env=dict(os.environ, **env))
        return ran, out

    wrong = []
    for index in range(24):
        ran, out = decode(index)
        if ran.returncode or not out.is_file():
            wrong.append((index, ran.stderr))
        else:
            grey = GdkPixbuf.Pixbuf.new_from_file(str(out)).get_pixels()[0]
            if abs(grey - (8 + 10 * index)) > 3:
                wrong.append((index, grey))
    check("every picture decodes, to its own grey", not wrong, wrong[:3])
    check("a picture the file does not have is refused", decode(24)[0].returncode != 0)
    (work / "no-plugins").mkdir()
    ran, out = decode(0, LIBHEIF_PLUGIN_PATH=str(work / "no-plugins"))
    check("without libheif's plugins no picture: it is the ffmpeg one that reads them",
          ran.returncode != 0 and "JPEG" in ran.stderr and not out.is_file(), ran.stderr)


finish()
