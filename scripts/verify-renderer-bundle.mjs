// Fails the production build if the dev-only mock backend, or any of its seed data, reached the
// renderer bundle. The mock is imported behind import.meta.env.DEV, so the bundler must drop it.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const MARKERS = [
  'LOCRET-DEV-MOCK',
  '__locretMock',
  'installMock',
  'VITE_LOCRET_MOCK',
  // Seed text: a chat title, a seeded memory and a line from the showcase reply.
  'Sourdough hydration maths',
  'Is vegetarian on weekdays',
  'plain output with no language',
];
const root = new URL('../out/renderer/', import.meta.url).pathname;

const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((file) =>
  /\.(js|html|css|map)$/.test(file),
);
if (!files.some((file) => file.endsWith('.js'))) {
  console.error(`verify-renderer-bundle: no JavaScript found in ${root}`);
  process.exit(1);
}

const hits = files.flatMap((file) => {
  const text = readFileSync(join(root, file), 'utf8');
  const named = /mock|seed/i.test(file) ? [`${file}: file name`] : [];
  return [...named, ...MARKERS.filter((marker) => text.includes(marker)).map((marker) => `${file}: ${marker}`)];
});
if (hits.length > 0) {
  console.error(`verify-renderer-bundle: dev-only mock in the production renderer bundle:\n  ${hits.join('\n  ')}`);
  process.exit(1);
}
console.log(`verify-renderer-bundle: ${files.length} file(s) in out/renderer are free of the dev mock`);
