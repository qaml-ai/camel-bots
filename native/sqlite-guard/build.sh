#!/bin/sh
# Builds the SQLite guard extension (guard.c) into build/. Needs a C compiler and SQLite's headers: Debian/Ubuntu's
# libsqlite3-dev, or on macOS Homebrew's sqlite (Apple's SDK copy of sqlite3ext.h crashes on load), or SQLITE_INCLUDE.
# Skips the build when build/guard.sha256 says this library was built from this source.
set -eu
cd "$(dirname "$0")"
case "$(uname -s)" in
  Darwin)
    out=build/guard.dylib; flags="-dynamiclib -undefined dynamic_lookup"
    include=${SQLITE_INCLUDE:-$(brew --prefix sqlite 2>/dev/null || true)/include}
    [ -f "$include/sqlite3ext.h" ] || { echo "sqlite-guard: needs SQLite's headers: brew install sqlite, or set SQLITE_INCLUDE" >&2; exit 1; } ;;
  *) out=build/guard.so; flags="-shared"; include=${SQLITE_INCLUDE:-/usr/include} ;;
esac
# By hashes, not mtimes: a synced checkout (rsync, git) can give an old library a newer time than its source, and a
# checkout shared by branches (a test sprite's) can have its library rebuilt from another source. The stamp names the
# source's hash and the library's: both must still match.
sha() { (sha256sum "$1" 2>/dev/null || shasum -a 256 "$1") | cut -d' ' -f1; }
[ -f "$out" ] && [ "$(cat build/guard.sha256 2>/dev/null)" = "$(sha guard.c) $(sha "$out")" ] && exit 0
mkdir -p build
${CC:-cc} -O2 -fPIC -Wall -Werror $flags -I"$include" -o "$out" guard.c
echo "$(sha guard.c) $(sha "$out")" > build/guard.sha256
echo "built native/sqlite-guard/$out"
