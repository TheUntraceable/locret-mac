// The chat page llama.cpp builds into libllama-server-impl.dylib. Locret never serves it (`--no-webui`), and its
// fonts and pictures are licensed for non-commercial use only, which an MIT app cannot pass on; so the app is
// packaged with the page's bytes zeroed (after-pack.mjs), and verify-package.mjs checks that they are.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

export const WEB_PAGE_LIBRARY = 'Contents/Resources/bin/llama-server/libllama-server-impl.dylib';

const isGzip = (bytes, at) => bytes.readUInt16BE(at) === 0x1f8b;

/** Where each file of the page starts. The library's text segment is at the start of both file and memory. */
function starts(library) {
  const symbols = execFileSync('nm', ['-n', library], { encoding: 'utf8', maxBuffer: 1 << 28 });
  const found = [...symbols.matchAll(/^([0-9a-f]{16}) \w __ZL\d+asset_\d+$/gm)].map(([, at]) =>
    Number.parseInt(at, 16),
  );
  if (found.length === 0) throw new Error(`${library}: no web page found; has llama.cpp changed how it is built in?`);
  return found;
}

export function blankWebPage(library) {
  const bytes = readFileSync(library);
  const files = starts(library);
  for (const [index, at] of files.entries()) {
    if (!isGzip(bytes, at)) throw new Error(`${library}: what is at ${at} is not a file of the web page`);
    // Up to the next one: they stand back to back, and gunzip would read on from each into the one after it.
    const { engine } = gunzipSync(bytes.subarray(at, files[index + 1]), { info: true });
    bytes.fill(0, at, at + engine.bytesWritten);
  }
  writeFileSync(library, bytes);
}

/** How many files of the page are still in the library. */
export function webPageLeft(library) {
  const bytes = readFileSync(library);
  return starts(library).filter((at) => bytes.readBigUInt64LE(at) !== 0n).length;
}
