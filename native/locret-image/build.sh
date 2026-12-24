#!/bin/sh
set -eu

here=$(cd "$(dirname "$0")" && pwd)
out_dir="$here/../../resources/bin/locret-image"
out="$out_dir/locret-image"
sandbox="$here/../shared/Sandbox.swift"

if [ -x "$out" ] && [ "$out" -nt "$here/main.swift" ] && [ "$out" -nt "$sandbox" ] && [ "$out" -nt "$0" ]; then
  exit 0
fi

mkdir -p "$out_dir"
swiftc -O -whole-module-optimization -target arm64-apple-macos13 "$here/main.swift" "$sandbox" -o "$out"
codesign --force --sign - --options runtime --identifier app.locret.desktop.image "$out"
chmod 0755 "$out"
echo "built $out"
