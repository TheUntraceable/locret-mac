#!/bin/sh
set -eu

here=$(cd "$(dirname "$0")" && pwd)
out_dir="$here/../../resources/bin/locret-glass"
out="$out_dir/locret-glass.node"

if [ -f "$out" ] && [ "$out" -nt "$here/glass.m" ] && [ "$out" -nt "$0" ]; then
  exit 0
fi

mkdir -p "$out_dir"
# A Node-API addon: its napi_* symbols are Electron's own, found when it is loaded.
xcrun clang -O2 -fobjc-arc -fvisibility=hidden -Wall -Wextra -Werror -target arm64-apple-macos13 \
  -bundle -undefined dynamic_lookup -framework AppKit "$here/glass.m" -o "$out"
codesign --force --sign - --identifier app.locret.desktop.glass "$out"
chmod 0644 "$out"
echo "built $out"
