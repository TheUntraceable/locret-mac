#!/bin/sh
set -eu

here=$(cd "$(dirname "$0")" && pwd)
out_dir="$here/../../resources/bin/locret-island"
app="$out_dir/Locret Island.app"
appex="$app/Contents/PlugIns/LocretIslandWidget.appex"
id=app.locret.desktop.island
# Live Activities on the Mac, and the Dynamic Island, came with macOS 27.3; older SDKs have no ActivityKit for it.
needed=27.3
target=arm64-apple-macos$needed

# Signing the app is the last step, so its seal exists only once everything before it worked.
sealed="$app/Contents/_CodeSignature/CodeResources"
fresh() {
  [ -f "$sealed" ] || return 1
  for source in "$here"/*.swift "$here/widget.entitlements" "$here/../../build/icon.icns" "$0"; do
    [ "$sealed" -nt "$source" ] || return 1
  done
}
fresh && exit 0

sdk=$(xcrun --show-sdk-path)
version=$(plutil -extract Version raw "$sdk/SDKSettings.plist")
if [ "$(printf '%s\n' "$needed" "$version" | sort -V | head -1)" != "$needed" ]; then
  # Not an error: the app runs without the agent and says so in Settings. verify-package.mjs refuses to ship that.
  echo "native/locret-island: SKIPPED, it needs the macOS $needed SDK and this is $version. There will be no Dynamic Island." >&2
  exit 0
fi

rm -rf "$app"
trap 'rm -rf "$app"' EXIT
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources" "$appex/Contents/MacOS"

swiftc -sdk "$sdk" -target "$target" -O -whole-module-optimization -module-name LocretIsland \
  "$here/Shared.swift" "$here/main.swift" -o "$app/Contents/MacOS/Locret Island"
# An app extension has no main of its own: NSExtensionMain starts it and finds the @main widget bundle.
swiftc -sdk "$sdk" -target "$target" -O -whole-module-optimization -parse-as-library -application-extension \
  -module-name LocretIslandWidget "$here/Shared.swift" "$here/Widget.swift" \
  -Xlinker -e -Xlinker _NSExtensionMain -o "$appex/Contents/MacOS/LocretIslandWidget"
cp "$here/../../build/icon.icns" "$app/Contents/Resources/icon.icns"

cat > "$app/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>$id</string>
  <key>CFBundleName</key><string>Locret Island</string>
  <key>CFBundleDisplayName</key><string>Locret</string>
  <key>CFBundleExecutable</key><string>Locret Island</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>CFBundleSupportedPlatforms</key><array><string>MacOSX</string></array>
  <key>LSMinimumSystemVersion</key><string>27.3</string>
  <key>LSUIElement</key><true/>
  <key>NSSupportsLiveActivities</key><true/>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLName</key><string>$id</string>
      <key>CFBundleURLSchemes</key><array><string>locret-island</string></array>
    </dict>
  </array>
</dict>
</plist>
EOF

cat > "$appex/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>$id.widget</string>
  <key>CFBundleName</key><string>LocretIslandWidget</string>
  <key>CFBundleDisplayName</key><string>Locret</string>
  <key>CFBundleExecutable</key><string>LocretIslandWidget</string>
  <key>CFBundlePackageType</key><string>XPC!</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>CFBundleSupportedPlatforms</key><array><string>MacOSX</string></array>
  <key>LSMinimumSystemVersion</key><string>27.3</string>
  <key>NSSupportsLiveActivities</key><true/>
  <key>NSExtension</key>
  <dict>
    <key>NSExtensionPointIdentifier</key><string>com.apple.widgetkit-extension</string>
  </dict>
</dict>
</plist>
EOF

# Inside out: the extension, sandboxed, then the app around it.
codesign --force --sign - --options runtime --entitlements "$here/widget.entitlements" "$appex"
codesign --force --sign - --options runtime "$app"
codesign --verify --deep --strict "$app"
trap - EXIT
echo "built $app"
