// Fails the production build if dev-only code (the software key provider, the export/import path
// and share-file path overrides) survived into the main bundle.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const MARKERS = [
  'LOCRET-INSECURE-SOFTWARE-KEY',
  'software-key',
  'LOCRET_DEV_SOFTWARE_KEY',
  'ELECTRON_RENDERER_URL',
  'LOCRET_DEV_VAULT_FILE',
  'LOCRET_DEV_SHARE_DIR',
];
const root = new URL('../out/main/', import.meta.url).pathname;

const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.js'));
if (files.length === 0) {
  console.error(`verify-main-bundle: no JavaScript found in ${root}`);
  process.exit(1);
}

const hits = files.flatMap((file) => {
  const text = readFileSync(join(root, file), 'utf8');
  return MARKERS.filter((marker) => text.includes(marker)).map((marker) => `${file}: ${marker}`);
});
if (hits.length > 0) {
  console.error(`verify-main-bundle: dev-only code in the production main bundle:\n  ${hits.join('\n  ')}`);
  process.exit(1);
}
console.log(`verify-main-bundle: ${files.length} file(s) in out/main are free of dev-only code`);
