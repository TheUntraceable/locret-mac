// What each executable in the packaged app may hold, and nothing else in it may hold anything. The files are
// what they are signed with; verify-package.mjs compares the built app against them.
export const APP = 'build/entitlements.mac.plist';
export const LIBRARIES = 'build/entitlements.libraries.plist';
export const WIDGET = 'native/locret-island/widget.entitlements';

const HELPER = 'Contents/Frameworks/Locret Helper';
const ISLAND = 'Contents/Resources/bin/locret-island/Locret Island.app/Contents';

// Signed by electron-builder, as Electron needs.
const ELECTRON = {
  'Contents/MacOS/Locret': APP,
  [`${HELPER}.app/Contents/MacOS/Locret Helper`]: APP,
  [`${HELPER} (GPU).app/Contents/MacOS/Locret Helper (GPU)`]: APP,
  [`${HELPER} (Plugin).app/Contents/MacOS/Locret Helper (Plugin)`]: APP,
  [`${HELPER} (Renderer).app/Contents/MacOS/Locret Helper (Renderer)`]: APP,
};

// Signed by their own build.sh.
const BUILT = {
  'Contents/Resources/bin/locret-key/Locret': null,
  'Contents/Resources/bin/locret-image/locret-image': null,
  'Contents/Resources/bin/locret-audio/locret-audio': null,
  'Contents/Resources/bin/locret-server/locret-server': LIBRARIES,
  'Contents/Resources/bin/locret-voice/locret-voice': LIBRARIES,
  'Contents/Resources/bin/locret-voice/locret-listen': null,
  [`${ISLAND}/MacOS/Locret Island`]: null,
  [`${ISLAND}/PlugIns/LocretIslandWidget.appex/Contents/MacOS/LocretIslandWidget`]: WIDGET,
};

/** Made by others, and signed by after-pack.mjs. */
export const PREBUILT = {
  'Contents/Resources/bin/llama-server/llama-server': LIBRARIES,
  'Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/app_shim_loader': null,
  'Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler': null,
  'Contents/Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt': LIBRARIES,
};

export const EXECUTABLES = { ...ELECTRON, ...BUILT, ...PREBUILT };

/** Info.plist entries Electron ships, or electron-builder adds, that Locret has no use for. */
export const UNUSED_INFO = [
  'NSAppTransportSecurity',
  'NSAudioCaptureUsageDescription',
  'NSBluetoothAlwaysUsageDescription',
  'NSBluetoothPeripheralUsageDescription',
  'NSCameraUsageDescription',
];
