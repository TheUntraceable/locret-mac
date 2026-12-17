// Writes the launch film's soundtrack, synthesised from nothing but this code and timed by cues.json.
//
//   node scripts/film/sound.mjs --out <path.wav>
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { encodeWav } from './sound/master.mjs';
import { render } from './sound/score.mjs';

const { values } = parseArgs({ options: { out: { type: 'string' } } });
if (!values.out) {
  console.error('usage: node scripts/film/sound.mjs --out <path.wav>');
  process.exit(1);
}
const sheet = JSON.parse(readFileSync(new URL('./cues.json', import.meta.url), 'utf8'));
writeFileSync(values.out, encodeWav(render(sheet).mix));
