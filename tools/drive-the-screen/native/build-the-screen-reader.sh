#!/bin/sh
# Builds native/screen-reader.swift into native/built/screen-reader, once per change of its source: the built program
# needs nothing at run time that an ordinary Mac lacks (no swift interpreter, no xcrun), so it starts inside a computer
# run's sandbox like the osascript driver does. Building needs the Command Line Tools' swiftc; a Mac without them uses a
# reader built on a Mac that has them. Prints the built program's path.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$here/built"
if [ ! -x "$here/built/screen-reader" ] || [ "$here/screen-reader.swift" -nt "$here/built/screen-reader" ]; then
  /usr/bin/swiftc -O -o "$here/built/screen-reader" "$here/screen-reader.swift"
fi
printf '%s\n' "$here/built/screen-reader"
