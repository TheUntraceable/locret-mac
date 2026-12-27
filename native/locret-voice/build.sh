#!/bin/sh
set -eu

here=$(cd "$(dirname "$0")" && pwd)
out_dir="$here/../../resources/bin/locret-voice"
entitlements="$here/../../build/entitlements.libraries.plist"

fresh() {
  for source in "$here/Package.swift" "$here/Package.resolved" "$here/Sources/$1/main.swift" \
    "$here/Shared/Helper.swift" "$here/../shared/Sandbox.swift" "$entitlements" "$0"; do
    [ "$out_dir/$1" -nt "$source" ] || return 1
  done
}

# build <program> <identifier> [<entitlements>]
build() {
  out="$out_dir/$1"
  swift build --package-path "$here" -c release --build-system native --only-use-versions-from-resolved-file \
    --product "$1"
  bin=$(swift build --package-path "$here" -c release --build-system native --show-bin-path)
  mkdir -p "$out_dir"
  cp -f "$bin/$1" "$out"
  # Swift's library for systems older than the compiler, and no search path outside the app and the system.
  toolchain=$(otool -l "$out" | awk '/LC_RPATH/ { getline; getline; print $2 }' | grep '^/Library/\|^/Applications/' || true)
  for path in $toolchain; do
    install_name_tool -delete_rpath "$path" "$out"
    otool -L "$out" | grep -q '@rpath/libswiftCompatibilitySpan.dylib' || continue
    cp -f "$path/libswiftCompatibilitySpan.dylib" "$out_dir/"
    codesign --force --sign - --options runtime "$out_dir/libswiftCompatibilitySpan.dylib"
  done
  strip -x "$out"
  # C++ keeps its sources' paths for error messages and SwiftPM its resource bundles' as a last resort, both
  # with the builder's home folder in them. No prefix map reaches the second, so both are overwritten in
  # place, at the same length.
  HERE="$here" perl -0777 -pi -e 'my $from = $ENV{HERE}; my $to = "/locret-voice"; $to .= "/" x (length($from) - length($to)); s/\Q$from\E/$to/g' "$out"
  ! grep -q /Users/ "$out" || { echo "$out still has a path under /Users in it" >&2; exit 1; }
  codesign --force --sign - --options runtime ${3:+--entitlements "$3"} --identifier "$2" "$out"
  chmod 0755 "$out"
  touch "$out"
  echo "built $out"
}

if ! fresh locret-voice || ! fresh locret-listen; then
  # The first build fetches the pinned packages from GitHub and takes a few minutes. SwiftPM's older build
  # system is asked for because the new one insists on Xcode's Metal compiler; MLX's compiled shaders come
  # from scripts/fetch-mlx-metallib.mjs instead.
  swift package --package-path "$here" --only-use-versions-from-resolved-file resolve
  # The pinned release charges Ming four of its 512 positions for each step of speech, where one is used. With
  # a ten-second recording to imitate that ends speech after five seconds, in the middle of a sentence.
  ming="$here/.build/checkouts/mlx-audio-swift/Sources/MLXAudioTTS/Models/Ming/MingDenseModel.swift"
  charged='min(budget, (512 - embedded.dim(1)) / configuration.flow.patchSize)'
  used='min(budget, 512 - embedded.dim(1))'
  if ! grep -qF "$used" "$ming"; then
    [ "$(grep -cF "$charged" "$ming")" = 1 ] || { echo "Ming's length limit is not where it was: check $ming" >&2; exit 1; }
    chmod u+w "$ming"
    sed -i '' "s|$charged|$used|" "$ming"
    grep -qF "$used" "$ming" || { echo "could not correct Ming's length limit" >&2; exit 1; }
  fi
  build locret-voice app.locret.desktop.voice "$entitlements"
  build locret-listen app.locret.desktop.listen
  cp -f "$here/.build/checkouts/mlx-audio-swift/LICENSE" "$out_dir/LICENSE"
fi
