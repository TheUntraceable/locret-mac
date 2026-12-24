// electron-builder runs this on the assembled app, before it signs. It signs everything under bin/ and
// Electron's own tools with one set of entitlements, the app's, which would hand each of them the microphone;
// so those it did not get signed already are signed here, and `signIgnore` keeps electron-builder off them all.
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PREBUILT, UNUSED_INFO } from './entitlements.mjs';
import { blankWebPage, WEB_PAGE_LIBRARY } from './web-page.mjs';

const root = resolve(import.meta.dirname, '..');

export default function afterPack({ appOutDir, packager }) {
  const app = join(appOutDir, `${packager.appInfo.productFilename}.app`);
  const info = join(app, 'Contents/Info.plist');
  for (const key of UNUSED_INFO) execFileSync('plutil', ['-remove', key, info]);

  const sign = (file, entitlements) =>
    execFileSync(
      'codesign',
      [
        ...['--force', '--sign', '-', '--options', 'runtime', '--preserve-metadata=identifier'],
        ...(entitlements ? ['--entitlements', join(root, entitlements)] : []),
        file,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
  blankWebPage(join(app, WEB_PAGE_LIBRARY));
  const llama = join(app, 'Contents/Resources/bin/llama-server');
  for (const file of readdirSync(llama)) if (file.endsWith('.dylib')) sign(join(llama, file), null);
  for (const [file, entitlements] of Object.entries(PREBUILT)) sign(join(app, file), entitlements);
}
