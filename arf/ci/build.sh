#!/usr/bin/env bash
# Build the fork's mutter and this fork's GNOME Shell against it, run the tests
# that the shell's patches add, the checks in arf/tests and upstream's source
# checks. For Arch Linux.
#
#   arf/ci/build.sh --deps        print the packages needed, one per line
#   arf/ci/build.sh [--mutter-ref REF] [BUILD_DIR]
#                                 fetch and build mutter, configure, compile
#                                 and test (default BUILD_DIR: _arf-build in
#                                 the checkout)
#
# Which mutter: REF, a branch, tag or commit of the mutter fork, from
# --mutter-ref or the environment variable ARF_MUTTER_REF; without them the
# newest release tag <upstream version of this tree>-arf-<number> of the fork.
#
# Everything written goes into BUILD_DIR. The network is used to fetch mutter,
# the meson subprojects, gjs-ci-tools and ESLint's packages from the npm registry
# and gitlab.gnome.org (see README.md).
#
# Exit status 0 means that both builds succeeded and every check and test case
# passed. A case that failed, was skipped or did not run at all gives 1.
# 2 is a usage error. 3 means that no mutter was named and the mutter fork has
# no release for this upstream version yet: nothing was built.

set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)

# Where the mutter fork is.
mutter_url=${ARF_MUTTER_URL:-https://github.com/arf-io/mutter.git}

# The tests that the patches add (tests/meson.build), by meson suite.
unit_tests=(dynamicWallpaper)
shell_tests=(liveWallpaper liveWallpaperRestart liveWallpaperStill
             shaderWallpaper dynamicWallpaper)

# Upstream's subprojects that the shell's build needs (subprojects/*.wrap).
subprojects=(gvc jasmine-gjs libshew)

# The tools of upstream's gjs-check-syntax and gjs-check-potfiles CI jobs.
# Upstream takes their main branch; pinned here.
ci_tools_url=https://gitlab.gnome.org/World/javascript/gjs-ci-tools.git
ci_tools_commit=1f758af5b8b3cfb677fbdbeed51148d39f23e365

usage () {
  echo "usage: $0 --deps | [--mutter-ref REF] [BUILD_DIR]" >&2
  exit 2
}

if [[ ${1-} == --deps ]]; then
  sed -e 's/#.*//' -e '/^[[:space:]]*$/d' "$root/arf/ci/packages"
  exit 0
fi

mutter_ref=${ARF_MUTTER_REF-}
out=
while (($#)); do
  case $1 in
    --mutter-ref)
      [[ $# -ge 2 && -n $2 ]] || usage
      mutter_ref=$2
      shift 2
      ;;
    -*) usage ;;
    *)
      [[ -z $out ]] || usage
      out=$1
      shift
      ;;
  esac
done
# A ref is handed to git as an argument: it must not look like an option.
[[ $mutter_ref != -* ]] || usage

version=$(sed -n "s/^ *version: *'\([^']*\)'.*/\1/p" "$root/meson.build" | head -n 1)
[[ -n $version ]] || { echo "no version found in $root/meson.build" >&2; exit 1; }
major=${version%%.*}

# First, so that "not released yet" is told before anything is built.
if [[ -z $mutter_ref ]]; then
  if ! tags=$(git ls-remote --tags --refs "$mutter_url"); then
    echo "cannot list the tags of $mutter_url" >&2
    exit 1
  fi
  number=$(awk -v prefix="refs/tags/$version-arf-" '
      index($2, prefix) == 1 {
        n = substr($2, length(prefix) + 1)
        if (n ~ /^[0-9]+$/) print n
      }' <<< "$tags" | sort -n | tail -n 1)
  if [[ -z $number ]]; then
    echo "NOT RELEASED: $mutter_url has no tag $version-arf-<number>." >&2
    echo "The mutter of this pair is not released yet; name one with --mutter-ref or ARF_MUTTER_REF." >&2
    exit 3
  fi
  mutter_ref=refs/tags/$version-arf-$number
fi

out=$(realpath -m -- "${out:-$root/_arf-build}")
if [[ $root/ == "$out"/* ]]; then
  echo "BUILD_DIR must not be the checkout or a directory above it: $out" >&2
  exit 2
fi
# This script deletes parts of BUILD_DIR, so it only takes one of its own.
if [[ -e $out && ! -e $out/.arf-build ]] && [[ -n $(ls -A -- "$out") ]]; then
  echo "BUILD_DIR exists, is not empty and was not made by this script: $out" >&2
  exit 2
fi
mkdir -p "$out/home" "$out/tmp/runtime" "$out/subprojects"
chmod 700 "$out/tmp/runtime"
touch "$out/.arf-build"
echo '*' > "$out/.gitignore"

src=$out/source
build=$out/build
mutter_src=$out/mutter-source
mutter_build=$out/mutter-build
prefix=$out/prefix
cd "$root"

results=()
notes=()
failed=0

# record STATUS NAME [REASON]
record () {
  results+=("$(printf '%-8s %s%s' "$1" "$2" "${3:+  ($3)}")")
  [[ $1 == passed ]] || failed=1
}

summary () {
  echo
  echo '== Summary'
  echo "mutter: ${mutter_commit:-not fetched} ($mutter_ref of $mutter_url)"
  printf '%s\n' "${results[@]}"
  ((${#notes[@]} == 0)) || printf '%s\n' "${notes[@]}"
  echo 'Patch 15 has no test in this fork (6 and 14 change only the build). Of patches 16 and 17'
  echo 'arf/tests only reads source lines, and patches 1 to 3 and 19 are tested only in part.'
  if ((failed)); then
    echo 'RESULT: FAILED'
  else
    echo 'RESULT: passed'
  fi
  exit "$failed"
}

# A build or setup step failed: no test can run.
give_up () {
  record FAILED "$1"
  local t
  for t in "${unit_tests[@]}"; do
    record 'not run' "unit/$t" "$1 failed"
  done
  for t in "${shell_tests[@]}"; do
    record 'not run' "shell/$t" "$1 failed"
  done
  summary
}

# Meson puts subprojects into the source tree and npm its modules, so work on a
# copy of the work tree (tracked and new files, as they are now). The git
# commands of the checkout come before HOME changes, and with it any
# safe.directory setting of the caller.
echo '== Copying the source'
for name in "${subprojects[@]}"; do
  if [[ -d $src/subprojects/$name ]]; then
    rm -rf "$out/subprojects/$name"
    mv "$src/subprojects/$name" "$out/subprojects/$name"
  fi
done
rm -rf "$src"
mkdir -p "$src"
git ls-files -z --cached --others --exclude-standard |
  while IFS= read -r -d '' file; do
    if [[ -e $file || -L $file ]]; then
      printf '%s\0' "$file"
    fi
  done |
  tar --null --no-recursion --files-from=- -cf - |
  tar -C "$src" -xf -

export TMPDIR=$out/tmp
export HOME=$out/home
export XDG_CACHE_HOME=$out/home/.cache
export XDG_CONFIG_HOME=$out/home/.config
export XDG_DATA_HOME=$out/home/.local/share
export PYTHONDONTWRITEBYTECODE=1
export PATH=/usr/bin:$PATH

# The checks of arf/tests, on the copy of the source: they need neither mutter
# nor a build, so a failure is seen early. The last line of each counts what
# passed; without that line it did not finish.
echo '== Checks of arf/tests'
for check in distribution day_picture site_picture; do
  name="arf/tests/test_$check.py"
  echo "-- $name"
  checklog=$out/tmp/$check.log
  status=0
  python3 -B "$src/$name" "$src" 2>&1 | tee "$checklog" || status=$?
  total=$(sed -n 's|^\([0-9]*/[0-9]*\) passed$|\1|p' "$checklog")
  if ((status == 0)) && [[ -n $total ]]; then
    record passed "$name" "$total"
  else
    record FAILED "$name" "${total:-it did not finish, status $status}"
  fi
done

# Upstream's review jobs. They come before the subprojects are put into the
# copy: they are about the shell's own files.
echo '== Source checks'
# check NAME COMMAND...: run it at the top of the copy
check () {
  local name=$1
  shift
  echo "-- $name"
  if (cd "$src" && "$@"); then
    record passed "$name"
  else
    record FAILED "$name"
  fi
}

check check-potfiles.sh ./.gitlab-ci/check-potfiles.sh

ci_tools=$out/gjs-ci-tools
if { [[ -d $ci_tools/.git ]] || git init -q "$ci_tools"; } &&
   git -C "$ci_tools" fetch -q --depth=1 "$ci_tools_url" "$ci_tools_commit" &&
   git -C "$ci_tools" checkout -q --force FETCH_HEAD; then
  check gjs-check-syntax gjs -m "$ci_tools/gjs-check-syntax.js"
  check gjs-check-potfiles gjs -m "$ci_tools/gjs-check-potfiles.js"
else
  record 'not run' gjs-check-syntax 'cannot fetch gjs-ci-tools'
  record 'not run' gjs-check-potfiles 'cannot fetch gjs-ci-tools'
fi

# tools/package.json takes eslint-config-gnome from git, which npm 12 refuses by
# default; "root" allows that for the direct dependencies only.
export npm_config_allow_git=root
check eslint tools/run-eslint.sh

# installs_in_prefix BUILD: nothing may be installed outside the private prefix
installs_in_prefix () {
  meson introspect --installed "$1" | python3 -I -c '
import json, sys
prefix = sys.argv[1] + "/"
bad = sorted(v for v in json.load(sys.stdin).values() if not v.startswith(prefix))
if bad:
    print("install targets outside the prefix:", *bad, sep="\n", file=sys.stderr)
    sys.exit(1)
' "$prefix"
}

echo '== Fetching mutter'
started=$SECONDS
[[ -d $mutter_src/.git ]] || git init -q "$mutter_src" || give_up 'fetching mutter'
git -C "$mutter_src" fetch -q --depth=1 "$mutter_url" "$mutter_ref" || give_up 'fetching mutter'
git -C "$mutter_src" checkout -q --force FETCH_HEAD || give_up 'fetching mutter'
mutter_commit=$(git -C "$mutter_src" rev-parse HEAD)
echo "mutter $mutter_commit ($mutter_ref)"
mutter_version=$(sed -n "s/^ *version: *'\([^']*\)'.*/\1/p" "$mutter_src/meson.build" | head -n 1)
[[ $mutter_version == "$version" ]] ||
  give_up "mutter is version $mutter_version, the shell is $version"

# Tests are "enabled" only for libmutter-test and the mocked D-Bus session,
# which the shell's tests are built on. None of mutter's test suites is built
# or run: the mutter fork's own job does that.
echo '== Building mutter'
mutter_options=(
  --prefix "$prefix"
  --libdir lib
  --libexecdir lib
  --sbindir bin
  -Dbuildtype=debugoptimized
  -Dtests=enabled
  -Dmutter_tests=false
  -Dcogl_tests=false
  -Dclutter_tests=false
  -Dinstalled_tests=false
  -Ddocs=false
  -Ddevkit=disabled
  -Dbash_completion=false
  -Dudev_dir="$prefix/lib/udev"
)
if [[ -f $mutter_build/build.ninja ]]; then
  meson setup --reconfigure "${mutter_options[@]}" "$mutter_build" "$mutter_src" ||
    give_up 'configuring mutter'
else
  rm -rf "$mutter_build"
  meson setup "${mutter_options[@]}" "$mutter_build" "$mutter_src" ||
    give_up 'configuring mutter'
fi
installs_in_prefix "$mutter_build" || give_up 'checking where mutter installs'
meson compile -C "$mutter_build" || give_up 'compiling mutter'
rm -rf "$prefix"
meson install -C "$mutter_build" --no-rebuild --quiet || give_up 'installing mutter'
echo "mutter fetched, built and installed in $((SECONDS - started)) s"

export PKG_CONFIG_PATH=$prefix/lib/pkgconfig
export LD_LIBRARY_PATH=$prefix/lib
export GI_TYPELIB_PATH=$prefix/lib/mutter-$major
export XDG_DATA_DIRS=$prefix/share:/usr/share
# An installed mutter must not be the one that is built against.
found=$(pkg-config --variable=prefix "libmutter-$major") || found=
[[ $found == "$prefix" ]] || give_up "libmutter-$major is found in '$found', not in $prefix"

echo '== Fetching the subprojects'
for name in "${subprojects[@]}"; do
  if [[ -d $out/subprojects/$name ]]; then
    cp -a "$out/subprojects/$name" "$src/subprojects/$name"
  elif [[ -d $root/subprojects/$name ]]; then
    cp -a "$root/subprojects/$name" "$src/subprojects/$name"
  fi
done
meson subprojects download --sourcedir "$src" "${subprojects[@]}" ||
  give_up 'fetching the subprojects'

echo '== Configuring the shell'
options=(
  --prefix "$prefix"
  --wrap-mode=nodownload
  -Dbuildtype=debugoptimized
  -Dtests=true
  -Dman=false
  -Dgtk_doc=false
  -Ddynamic_wallpapers=enabled
  -Dextensions-tool:bash_completion=disabled
)
if [[ -f $build/build.ninja ]]; then
  meson setup --reconfigure "${options[@]}" "$build" "$src" || give_up 'configuring the shell'
else
  rm -rf "$build"
  meson setup "${options[@]}" "$build" "$src" || give_up 'configuring the shell'
fi

echo '== Compiling the shell'
meson compile -C "$build" || give_up 'compiling the shell'

# The tests run the shell from the build directory, but it looks for its
# settings schemas in the installed places.
echo '== Installing the shell'
installs_in_prefix "$build" || give_up 'checking where the shell installs'
meson install -C "$build" --no-rebuild --quiet || give_up 'installing the shell'

echo '== Testing'
# The test session is private: nothing of the caller's desktop or logind.
unset DISPLAY WAYLAND_DISPLAY DBUS_SESSION_BUS_ADDRESS DBUS_SYSTEM_BUS_ADDRESS
unset META_DBUS_RUNNER_ACTIVE
export META_DBUS_RUNNER_DISABLE_LOGIND_PASSTHROUGH=1
export NO_AT_BRIDGE=1
export GTK_A11Y=none
export PIPEWIRE_DEBUG=2
export PIPEWIRE_LOG=$build/meson-logs/pipewire.log
# WebKit loads the pages of the web wallpaper tests in a bubblewrap sandbox,
# which needs new namespaces. A container may refuse them ("bwrap: Creating new
# namespace failed"); only then are the tests run without that sandbox. They
# load nothing but the pages in tests/data.
if ! bwrap --ro-bind / / --unshare-user --unshare-pid --unshare-net true 2>/dev/null; then
  export WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1
  notes+=('The web pages ran without the sandbox of WebKit: no namespaces can be made here.')
fi
# Sockets of the test session go below TMPDIR, and a socket path is limited to
# 107 bytes. This short name for $out/tmp keeps a deep BUILD_DIR working.
exec 9< "$out/tmp"
export TMPDIR=/proc/$$/fd/9
export XDG_RUNTIME_DIR=$TMPDIR/runtime

# run_suite SUITE TEST...: the two suites both have a test "dynamicWallpaper",
# so each has its own run and log.
run_suite () {
  local suite=$1
  shift
  local log=$build/meson-logs/arf-$suite.json
  rm -f "$log"
  # The exit status is not enough (a skipped test gives 0); the log is read.
  local status=0
  meson test -C "$build" --no-rebuild --print-errorlogs --timeout-multiplier 5 \
    --suite "gnome-shell:$suite" --logbase "arf-$suite" "$@" || status=$?

  # One line per test case: STATUS <tab> NAME <tab> REASON.
  local cases
  cases=$(python3 -I - "$log" "$src/tests" "$suite" "$@" <<'PY'
import json, re, sys
from pathlib import Path

log, sources, suite, names = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3], sys.argv[4:]
entries = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []


def out(status, name, reason=''):
    print(status, name, ' '.join(reason.split())[:200], sep='\t')


for name in names:
    label = f'{suite}/{name}'
    entry = next((e for e in entries
                  if re.split(r'[ :]', e['name'])[-1] == name), None)
    if entry is None:
        out('not run', label, 'meson logged no result')
        continue
    output = entry.get('stdout', '') + '\n' + entry.get('stderr', '')
    total = 0
    bad = False

    if suite == 'unit':
        # TAP, from jasmine: a plan "1..N", then "ok 3 - name" for each case
        plan = re.search(r'^1\.\.(\d+)', output, re.M)
        total = int(plan[1]) if plan else 0
        seen = re.findall(r'^(not )?ok (\d+) - (.*)$', output, re.M)
        for not_ok, _, rest in seen:
            if ' # SKIP' in rest:
                out('not run', f'{label}: {rest.split(" # SKIP")[0]}', 'skipped')
            elif not_ok:
                out('FAILED', f'{label}: {rest}')
            else:
                out('passed', f'{label}: {rest}')
                continue
            bad = True
        for line in re.findall(r'^not ok - (.*)$', output, re.M):
            out('FAILED', label, line)
            bad = True
        if not total or len(seen) != total:
            out('not run' if total else 'FAILED', label,
                f'{len(seen)} of {total} planned cases have a result')
            bad = True
    else:
        # The cases are the keys given to runCases(), which prints "ok - name"
        # or "not ok - name: message" (behind a log prefix). A script without
        # runCases() is one case as a whole: meson's result.
        code = (sources / 'shell' / f'{name}.js').read_text()
        expected = re.findall(r"^\s+'([^'\n]+)': async", code, re.M)
        if 'runCases(' in code and not expected:
            out('FAILED', label, 'uses runCases() but no case was found in its source')
            bad = True
        total = len(expected)
        for case in expected:
            failure = re.search(rf'not ok - {re.escape(case)}: (.*)$', output, re.M)
            if failure:
                out('FAILED', f'{label}: {case}', failure[1])
                bad = True
            elif re.search(rf'(?<!not )ok - {re.escape(case)}\s*$', output, re.M):
                out('passed', f'{label}: {case}')
            else:
                out('not run', f'{label}: {case}', f'no result; the test ended {entry["result"]}')
                bad = True

    if entry['result'] != 'OK':
        out('FAILED', label, f'meson result {entry["result"]}')
    elif not bad:
        counted = f'{total} cases' if total else 'the script as a whole'
        out('passed', label, f'meson test, {counted}, {entry["duration"]:.1f} s')
PY
  ) || give_up "reading the test log of the $suite suite"

  local result name reason
  # Not "read -r result name reason" with IFS=tab: an empty field would vanish.
  while IFS= read -r line; do
    result=${line%%$'\t'*}
    line=${line#*$'\t'}
    name=${line%%$'\t'*}
    reason=${line#*$'\t'}
    record "$result" "$name" "$reason"
  done <<< "$cases"
  if ((status)); then
    record FAILED "meson test, $suite suite" "exit status $status"
  fi
}

run_suite unit "${unit_tests[@]}"
run_suite shell "${shell_tests[@]}"

summary
