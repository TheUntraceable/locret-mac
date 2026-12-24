#!/bin/sh
set -eu

here=$(cd "$(dirname "$0")" && pwd)
bin_dir="$here/../../resources/bin"
out="$bin_dir/locret-server/locret-server"
# Placed by scripts/fetch-llama-server.mjs, which therefore runs first.
server="$bin_dir/llama-server/libllama-server-impl.dylib"
# It loads that library and its neighbours; scripts/entitlements.mjs says what each program holds.
entitlements="$here/../../build/entitlements.libraries.plist"

if [ ! -f "$server" ]; then
  echo "native/locret-server needs $server; a llama.cpp build that has it as a shared library, as releases do." >&2
  exit 1
fi
if [ -x "$out" ] && [ "$out" -nt "$here/main.cpp" ] && [ "$out" -nt "$server" ] &&
  [ "$out" -nt "$entitlements" ] && [ "$out" -nt "$0" ]; then
  exit 0
fi

mkdir -p "$bin_dir/locret-server"
clang++ -std=c++20 -O2 -Wall -Wextra -Werror -target arm64-apple-macos13.3 "$here/main.cpp" "$server" \
  -Wl,-rpath,@executable_path/../llama-server -o "$out"
codesign --force --sign - --options runtime --entitlements "$entitlements" --identifier app.locret.desktop.server "$out"
chmod 0755 "$out"
echo "built $out"
