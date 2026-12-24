#!/bin/sh
set -eu

here=$(cd "$(dirname "$0")" && pwd)
out_dir="$here/../../resources/bin/locret-key"
out="$out_dir/Locret"

if [ -x "$out" ] && [ "$out" -nt "$here/main.swift" ] && [ "$out" -nt "$0" ]; then
  exit 0
fi

mkdir -p "$out_dir"
swiftc -O -whole-module-optimization -target arm64-apple-macos13 "$here/main.swift" -o "$out"
codesign --force --sign - --options runtime --identifier app.locret.desktop.key "$out"
chmod 0755 "$out"
echo "built $out"
