// Writes THIRD_PARTY_NOTICES.txt: the licence and notice texts of what the app ships, each copied from the copy
// this Mac built with, or from licenses/ where that has none. Nothing is written from memory: a text that is in
// neither is listed as missing. Run by
// `bun run package`; the file is kept in git so that a change to it is seen.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const modules = join(root, 'node_modules');
const swift = join(root, 'native/locret-voice/.build');
const LEGAL = /^(licen[cs]e|notice|copying|copyright|acknowledg)/i;

// In the app, with no licence text of their own here.
const missing = [];

const read = (file) => readFileSync(file, 'utf8').replace(/\r\n?/g, '\n').trim();

function fail(message) {
  console.error(`third-party-notices: ${message}`);
  process.exit(1);
}

/** A text kept in licenses/, copied from the project's own source because no copy of it comes with what is built. */
const kept = (name, file) => ({
  name,
  texts: [["from the project's source", read(join(root, 'licenses', `${file}.txt`))]],
});

/** Those of the code inside llama.cpp, kept for one release at a time so that a new one has them looked at again. */
function llamaVendored() {
  const [tag] = read(join(root, 'resources/bin/llama-server/VERSION')).split(/\s/);
  const folder = `llama.cpp-${tag}`;
  if (!existsSync(join(root, 'licenses', folder)))
    fail(`licenses/${folder} is missing: copy the licences of what is in that release's vendor folder there`);
  return readdirSync(join(root, 'licenses', folder))
    .sort()
    .map((file) => kept(file.replace(/\.txt$/, ''), `${folder}/${file.replace(/\.txt$/, '')}`));
}

function* legalFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!/^(node_modules|docs?|tests?|examples?|\..*)$/i.test(entry.name)) yield* legalFiles(path);
    } else if (LEGAL.test(entry.name) && !/\.(m?[jt]s|map|swift|cpp|h|c)$/.test(entry.name)) yield path;
  }
}

/** The npm packages with code in the bundles, by directory, from the bundles' own source maps. */
function bundledPackages() {
  const out = realpathSync(mkdtempSync(join(tmpdir(), 'locret-notices-')));
  try {
    execFileSync(join(modules, '.bin/electron-vite'), ['build', '--sourcemap', '--outDir', out], {
      cwd: root,
      stdio: 'pipe',
    });
    const found = new Set();
    for (const file of readdirSync(out, { recursive: true, encoding: 'utf8' })) {
      if (!file.endsWith('.map')) continue;
      for (const source of JSON.parse(readFileSync(join(out, file), 'utf8')).sources) {
        // Only from node_modules on: a worker's map counts its way there from another folder than its own.
        const path = source.match(/(?<=(?:^|\/)node_modules\/)(?:.*\/node_modules\/)?(?:@[^/]+\/)?[^/]+(?=\/)/)?.[0];
        if (path) found.add(join(modules, path));
      }
    }
    return found;
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

function npmPackages() {
  const { dependencies } = JSON.parse(read(join(root, 'package.json')));
  const directories = bundledPackages();
  if (directories.size === 0) fail('the source maps name no npm package');
  // Shipped whole, and what the bundles carry without a source map: styles, fonts and the bundler's own helpers.
  const others = ['@fontsource-variable/inter', '@fontsource-variable/source-serif-4', 'tailwindcss', 'rolldown'];
  for (const name of [...Object.keys(dependencies), ...others]) directories.add(join(modules, name));
  return [...directories].sort().map((directory) => {
    const { name, version, license } = JSON.parse(read(join(directory, 'package.json')));
    const texts = [...legalFiles(directory)].map((file) => [relative(directory, file), read(file)]);
    if (texts.length === 0 && existsSync(join(root, 'licenses', `${name}.txt`)))
      return kept(`${name} ${version}`, name);
    if (texts.length === 0) missing.push(`${name}, an npm package (its package.json says ${license})`);
    return { name: `${name} ${version}`, texts };
  });
}

/** Vite puts its preload helper in the renderer's bundle. The rest of its file covers what only the build uses. */
function vite() {
  const [own] = read(join(modules, 'vite/LICENSE.md')).split('\n# Licenses of bundled dependencies');
  return { name: 'vite (preload helper)', texts: [['LICENSE.md', own.trim()]] };
}

/** SQLite's amalgamation has its parts' terms in its comments. */
function sqlite() {
  const source = read(join(modules, 'better-sqlite3-multiple-ciphers/deps/sqlite3/sqlite3.c'));
  const terms =
    /a blessing|Redistribution and use|Permission is hereby granted|dedicated all|unencumbered software|CC0 1\.0|placed in the public domain|100% Public Domain/;
  const comments = new Set();
  let blessed = false;
  for (const [comment] of source.matchAll(/\/\*[\s\S]*?\*\//g)) {
    // Longer ones are manuals that mention their terms in passing.
    if (!terms.test(comment) || comment.length > 2600) continue;
    // SQLite's own blessing heads each of its files.
    if (comment.includes('a blessing') && blessed) continue;
    blessed ||= comment.includes('a blessing');
    comments.add(comment);
  }
  if (!blessed) fail("found no terms in SQLite's source");
  const texts = [...comments].map((comment, index) => [`comment ${index + 1}`, comment]);
  return { name: 'SQLite and the ciphers in it (sqlite3.c)', texts };
}

/** The Swift packages with code in locret-voice or locret-listen, from the linker's own lists of objects. */
function swiftPackages() {
  const objects = ['locret-voice', 'locret-listen'].map((program) => {
    const list = join(swift, `release/${program}.product/Objects.LinkFileList`);
    if (!existsSync(list)) fail(`${list} is missing; delete resources/bin/locret-voice and run bun run build:native`);
    return read(list);
  });
  const checkouts = join(swift, 'checkouts');
  const names = readdirSync(checkouts).filter((name) => !name.startsWith('.'));
  const linked = new Set();
  for (const [, module] of objects.join('\n').matchAll(/\/([^/\n]+)\.build\/[^\n]*/g)) {
    if (module === 'locret_voice' || module === 'locret_listen') continue;
    const owner = names.find((name) =>
      [`Sources/${module}`, `Source/${module}`].some((path) => existsSync(join(checkouts, name, path))),
    );
    const name = owner ?? names.find((other) => other.toLowerCase() === module.toLowerCase());
    if (!name) fail(`no Swift package has the module ${module}, which a program in bin/locret-voice links`);
    linked.add(name);
  }
  return [...linked].sort().map((name) => {
    const directory = join(checkouts, name);
    const texts = [...legalFiles(directory)].map((file) => [relative(directory, file), read(file)]);
    if (texts.length === 0) missing.push(`${name}, a Swift package in bin/locret-voice`);
    return { name, texts };
  });
}

/** One project's licence from the credits Chromium publishes with Electron. */
function chromiumCredit(title) {
  const page = read(join(modules, 'electron/dist/LICENSES.chromium.html'));
  const text = page.split(`<span class="title">${title}</span>`)[1]?.match(/<pre>([\s\S]*?)<\/pre>/)?.[1];
  if (!text) fail(`Chromium's credits do not name ${title}`);
  const entities = { lt: '<', gt: '>', quot: '"', '#39': "'", '#34': '"', amp: '&' };
  return text.replace(/&(lt|gt|quot|#39|#34|amp);/g, (_, name) => entities[name]).trim();
}

const bin = join(root, 'resources/bin');
const checkout = (path) => read(join(swift, 'checkouts', path));
const parts = [
  [
    'npm packages',
    [
      ...npmPackages(),
      vite(),
      sqlite(),
      kept('SQLite3 Multiple Ciphers', 'sqlite3-multiple-ciphers'),
      kept('libaegis, in SQLite3 Multiple Ciphers', 'libaegis'),
      kept('@scure/bip39, for the BIP39 English word list (BIP-0039, itself under the MIT License)', 'scure-bip39'),
    ],
  ],
  [
    'llama.cpp (bin/llama-server)',
    [
      { name: 'llama.cpp and ggml', texts: [['LICENSE', read(join(bin, 'llama-server/LICENSE'))]] },
      { name: 'BoringSSL', texts: [["as in Chromium's credits", chromiumCredit('BoringSSL')]] },
      ...llamaVendored(),
      { name: 'JSON for Modern C++', texts: [['as in mlx-swift', checkout('mlx-swift/Source/Cmlx/json/LICENSE.MIT')]] },
    ],
  ],
  [
    'Swift packages (bin/locret-voice)',
    [
      ...swiftPackages(),
      { name: 'MLX shaders (mlx.metallib)', texts: [['LICENSE', read(join(bin, 'locret-voice/LICENSE-MLX'))]] },
      {
        name: 'Swift runtime (libswiftCompatibilitySpan.dylib)',
        texts: [['the same licence, as in swift-collections', checkout('swift-collections/LICENSE.txt')]],
      },
    ],
  ],
  [
    'Models (bin/locret-voice/listen)',
    [
      kept('Silero VAD v6, as converted in mlx-community/silero-vad-v6', 'silero-vad'),
      kept('Smart Turn v3, as converted in mlx-community/smart-turn-v3', 'smart-turn'),
      kept('Whisper, whose tiny model Smart Turn is trained from', 'whisper'),
    ],
  ],
  [
    'Electron',
    [
      { name: 'Electron', texts: [['LICENSE', read(join(modules, 'electron/dist/LICENSE'))]] },
      kept('Mantle', 'mantle'),
      kept('ReactiveObjC', 'reactiveobjc'),
    ],
  ],
];

const rule = '='.repeat(100);
const printed = new Map();
const body = parts.flatMap(([title, entries]) => [
  `${rule}\n${title}\n${rule}`,
  ...entries.flatMap(({ name, texts }) =>
    texts.map(([source, text]) => {
      const heading = `--- ${name}: ${source}`;
      const before = printed.get(text);
      if (!before) printed.set(text, heading.slice(4));
      return before ? `${heading}\n\nThe same text as ${before}.` : `${heading}\n\n${text}`;
    }),
  ),
]);

const text = `Third-party notices

Locret includes the software and fonts below, under their own terms. Chromium's, and those of what Electron
carries besides, are in LICENSES.chromium.html beside this file.
${missing.length > 0 ? `\nNo licence text was found for these, which are also included:\n\n${missing.map((line) => `  - ${line}`).join('\n')}\n` : ''}
${body.join('\n\n')}
`;
writeFileSync(join(root, 'THIRD_PARTY_NOTICES.txt'), text);
console.log(`third-party-notices: ${printed.size} texts; ${missing.length} known to be missing`);
