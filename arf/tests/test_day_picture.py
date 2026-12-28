#!/usr/bin/env python3
"""Which picture of a day picture is now: the shell's js/misc/dynamicWallpaper.js, run by gjs, on the
answers the distribution's terminal chooser (arch-mac-earth) is held to as well (fixtures/shell.json.gz).
Needs gjs.
    python3 arf/tests/test_day_picture.py TREE"""
import gzip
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


module = need("js/misc/dynamicWallpaper.js")
background = need("js/ui/background.js").read_text()
vectors_file = Path(__file__).resolve().parent / "fixtures/shell.json.gz"
check("the answers are there and there is gjs", vectors_file.is_file() and shutil.which("gjs"))
if not results[-1]:
    finish()
vectors = json.loads(gzip.decompress(vectors_file.read_bytes()))
with tempfile.TemporaryDirectory() as tmp:
    (Path(tmp) / "run.js").write_text(f"""
import System from 'system';
import GLib from 'gi://GLib';
import * as W from 'file://{module}';
const [, bytes] = GLib.file_get_contents(System.programArgs[0]);
const cases = JSON.parse(new TextDecoder().decode(bytes));
print(JSON.stringify(cases.map(({{xmp, frames, instants, pace}}) => {{
    const meta = W.parseMetadata(xmp, frames);
    return instants.map(ms => {{
        const s = W.schedule(W.getKeyframes(meta, new Date(ms), null, pace ?? undefined), new Date(ms));
        return [s.from, s.to, s.progress];
    }});
}})));
""")
    for zone in sorted({v["zone"] for v in vectors}):
        cases = [v for v in vectors if v["zone"] == zone]
        (Path(tmp) / "cases.json").write_text(json.dumps(cases))
        ran = subprocess.run(["gjs", "-m", f"{tmp}/run.js", f"{tmp}/cases.json"], capture_output=True, text=True,
                             env=dict(os.environ, TZ=zone))
        wrong = [ran.stderr] if ran.returncode else [
            (case["pace"], ms, want, got) for case, theirs in zip(cases, json.loads(ran.stdout))
            for ms, want, got in zip(case["instants"], case["shell"], theirs)
            if want[:2] != got[:2] or abs(want[2] - got[2]) > 1e-7]
        check(f"{zone}: {len(cases)} cases, {sum(len(c['instants']) for c in cases)} instants as recorded",
              cases and not wrong, wrong[:3])
check("the shell reads org.arch-mac.look.wallpaper's pace and shows a change of it at once",
      "const PACE_SCHEMA = 'org.arch-mac.look.wallpaper';" in background
      and re.search(r"'changed::pace',\s*\(\) => this\._refreshAnimation\(\)", background))

finish()
