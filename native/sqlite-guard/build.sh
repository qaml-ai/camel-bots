#!/bin/sh
# Builds the SQLite guard extension (guard.c) into build/. Needs a C compiler and SQLite's headers: Debian/Ubuntu's
# libsqlite3-dev, or on macOS Homebrew's sqlite (Apple's SDK copy of sqlite3ext.h crashes on load), or SQLITE_INCLUDE.
# Skips the build when the library is newer than its source.
set -eu
cd "$(dirname "$0")"
case "$(uname -s)" in
  Darwin)
    out=build/guard.dylib; flags="-dynamiclib -undefined dynamic_lookup"
    include=${SQLITE_INCLUDE:-$(brew --prefix sqlite 2>/dev/null || true)/include}
    [ -f "$include/sqlite3ext.h" ] || { echo "sqlite-guard: needs SQLite's headers: brew install sqlite, or set SQLITE_INCLUDE" >&2; exit 1; } ;;
  *) out=build/guard.so; flags="-shared"; include=${SQLITE_INCLUDE:-/usr/include} ;;
esac
[ -f "$out" ] && [ "$out" -nt guard.c ] && exit 0
mkdir -p build
${CC:-cc} -O2 -fPIC -Wall -Werror $flags -I"$include" -o "$out" guard.c
echo "built native/sqlite-guard/$out"
