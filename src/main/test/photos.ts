import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

export const EXIF_MARKERS = ['LOCRET-EXIF-DESCRIPTION', 'LOCRETGPSDATUM'];

type Fill = (x: number, y: number) => [number, number, number, number];

const RED: [number, number, number, number] = [220, 20, 20, 255];
const BLUE: [number, number, number, number] = [20, 20, 220, 255];

function png(width: number, height: number, fill: Fill): Buffer {
  const alpha = fill(width - 1, 0)[3] !== 255;
  const channels = alpha ? 4 : 3;
  const raw = Buffer.alloc((width * channels + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++)
      raw.set(fill(x, y).slice(0, channels), y * (width * channels + 1) + 1 + x * channels);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, alpha ? 6 : 2], 8);
  return Buffer.concat([
    Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** EXIF as a phone writes it: a description, orientation 6 (turn 90° clockwise to view) and a GPS position. */
function exifSegment(): Buffer {
  const be16 = (value: number) => [value >> 8, value & 0xff];
  const be32 = (value: number) => [(value >>> 24) & 0xff, (value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
  const ascii = (value: string) => [...Buffer.from(`${value}\0`, 'latin1')];
  const rationals = (...pairs: [number, number][]) => pairs.flatMap(([n, d]) => [...be32(n), ...be32(d)]);
  type Entry = [tag: number, type: number, count: number, value: number[]];
  const ifd = (offset: number, entries: Entry[]) => {
    const head = [...be16(entries.length)];
    const data: number[] = [];
    let dataOffset = offset + 2 + entries.length * 12 + 4;
    for (const [tag, type, count, value] of entries) {
      head.push(...be16(tag), ...be16(type), ...be32(count));
      if (value.length <= 4) head.push(...value, ...Array(4 - value.length).fill(0));
      else {
        head.push(...be32(dataOffset));
        const padded = value.length % 2 ? [...value, 0] : value;
        data.push(...padded);
        dataOffset += padded.length;
      }
    }
    return [...head, ...be32(0), ...data];
  };
  const description = ascii(EXIF_MARKERS[0] ?? '');
  const first: Entry[] = [
    [0x010e, 2, description.length, description],
    [0x0112, 3, 1, be16(6)],
    [0x8825, 4, 1, []],
  ];
  const gpsOffset = 8 + ifd(8, first).length;
  first[2] = [0x8825, 4, 1, be32(gpsOffset)];
  const datum = ascii(EXIF_MARKERS[1] ?? '');
  const gps = ifd(gpsOffset, [
    [0x0000, 1, 4, [2, 2, 0, 0]],
    [0x0001, 2, 2, ascii('N')],
    [0x0002, 5, 3, rationals([51, 1], [30, 1], [2615, 100])],
    [0x0003, 2, 2, ascii('W')],
    [0x0004, 5, 3, rationals([0, 1], [7, 1], [3948, 100])],
    [0x0012, 2, datum.length, datum],
  ]);
  const body = [...Buffer.from('Exif\0\0MM\0*', 'latin1'), ...be32(8), ...ifd(8, first), ...gps];
  return Buffer.from([0xff, 0xe1, ...be16(body.length + 2), ...body]);
}

/** A black greyscale TIFF, PackBits-compressed so even 100 megapixels take under 2 MB. */
function blankTiff(width: number, height: number): Buffer {
  const runs = [
    ...Array(Math.floor(width / 128))
      .fill([0x81, 0])
      .flat(),
  ];
  const rest = width % 128;
  if (rest > 0) runs.push(rest === 1 ? 0 : 257 - rest, 0);
  const row = Buffer.from(runs);
  const strip = Buffer.alloc(row.length * height);
  for (let y = 0; y < height; y++) row.copy(strip, y * row.length);
  const entries: [number, number, number][] = [
    [256, 4, width],
    [257, 4, height],
    [258, 3, 8],
    [259, 3, 32773],
    [262, 3, 1],
    [273, 4, 0],
    [277, 3, 1],
    [278, 4, height],
    [279, 4, strip.length],
  ];
  const ifdSize = 2 + entries.length * 12 + 4;
  (entries[5] as [number, number, number])[2] = 8 + ifdSize;
  const out = Buffer.alloc(8 + ifdSize);
  out.write('II*\0', 'latin1');
  out.writeUInt32LE(8, 4);
  out.writeUInt16LE(entries.length, 8);
  entries.forEach(([tag, type, value], index) => {
    const at = 10 + index * 12;
    out.writeUInt16LE(tag, at);
    out.writeUInt16LE(type, at + 2);
    out.writeUInt32LE(1, at + 4);
    if (type === 3) out.writeUInt16LE(value, at + 8);
    else out.writeUInt32LE(value, at + 8);
  });
  return Buffer.concat([out, strip]);
}

/**
 * A camera RAW file (DNG) as cameras write them, a TIFF whose first image is a small preview and whose second
 * is the sensor's own data. ImageIO's RAW decoder gives the second, its TIFF decoder the first.
 */
function dng(preview: [number, number], sensor: [number, number]): Buffer {
  type Entry = [tag: number, type: 1 | 2 | 3 | 4 | 5 | 10, values: number[]];
  const SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 4, 10: 4 };
  const ascii = (value: string) => [...Buffer.from(`${value}\0`, 'latin1')];
  const over10 = (...values: number[]) => values.flatMap((value) => [value, 10]);
  const ifd = (offset: number, entries: Entry[]) => {
    const head = Buffer.alloc(2 + entries.length * 12 + 4);
    head.writeUInt16LE(entries.length);
    const tail: Buffer[] = [];
    let at = offset + head.length;
    entries.forEach(([tag, type, values], index) => {
      const data = Buffer.alloc(Math.max(4, Math.ceil((values.length * SIZE[type]) / 2) * 2));
      values.forEach((value, item) => {
        if (SIZE[type] === 1) data.writeUInt8(value, item);
        else if (SIZE[type] === 2) data.writeUInt16LE(value, item * 2);
        else data.writeInt32LE(value, item * 4);
      });
      const entry = 2 + index * 12;
      head.writeUInt16LE(tag, entry);
      head.writeUInt16LE(type, entry + 2);
      head.writeUInt32LE(type === 5 || type === 10 ? values.length / 2 : values.length, entry + 4);
      if (data.length === 4) data.copy(head, entry + 8);
      else {
        head.writeUInt32LE(at, entry + 8);
        tail.push(data);
        at += data.length;
      }
    });
    return Buffer.concat([head, ...tail]);
  };
  const previewBytes = preview[0] * preview[1] * 3;
  const sensorBytes = sensor[0] * sensor[1] * 2;
  const image = (kind: number, [width, height]: [number, number], at: number, length: number): Entry[] => [
    [254, 4, [kind]],
    [256, 4, [width]],
    [257, 4, [height]],
    [259, 3, [1]],
    [273, 4, [at]],
    [278, 4, [height]],
    [279, 4, [length]],
  ];
  const sorted = (entries: Entry[]) => entries.sort(([a], [b]) => a - b);
  const build = (second: number, data: number) => {
    const first = ifd(
      8,
      sorted([
        ...image(1, preview, data, previewBytes),
        [258, 3, [8, 8, 8]],
        [262, 3, [2]],
        [271, 2, ascii('Acme')],
        [272, 2, ascii('One')],
        [277, 3, [3]],
        [330, 4, [second]],
        [50706, 1, [1, 4, 0, 0]],
        [50708, 2, ascii('Acme One')],
        [50721, 10, over10(9, -3, -1, -4, 12, 2, 0, 2, 6)],
        [50728, 5, over10(5, 10, 6)],
        [50778, 3, [21]],
      ]),
    );
    const rest = ifd(
      second,
      sorted([
        ...image(0, sensor, data + previewBytes, sensorBytes),
        [258, 3, [16]],
        [262, 3, [32803]],
        [277, 3, [1]],
        [33421, 3, [2, 2]],
        [33422, 1, [0, 1, 1, 2]],
        [50714, 3, [0]],
        [50717, 4, [65535]],
      ]),
    );
    return { first, rest };
  };
  const second = 8 + build(0, 0).first.length;
  const { first, rest } = build(second, second + build(second, 0).rest.length);
  const header = Buffer.from([0x49, 0x49, 0x2a, 0, 8, 0, 0, 0]);
  return Buffer.concat([header, first, rest, Buffer.alloc(previewBytes + sensorBytes, 0x40)]);
}

function sips(dir: string, from: string, format: string, to: string, ...options: string[]): string {
  execFileSync('/usr/bin/sips', ['-s', 'format', format, ...options, join(dir, from), '--out', join(dir, to)], {
    stdio: 'ignore',
  });
  return join(dir, to);
}

/** Real photos made by macOS itself, in `dir` (test fixtures only; the app never writes images to disk). */
export function makePhotos(dir: string) {
  const write = (name: string, bytes: Buffer) => {
    writeFileSync(join(dir, name), bytes);
    return join(dir, name);
  };
  write(
    'red.png',
    png(4032, 3024, () => RED),
  );
  write(
    'large.png',
    png(8064, 6048, (_x, y) => (y < 3024 ? RED : BLUE)),
  );
  write(
    'split.png',
    png(600, 400, (_x, y) => (y < 200 ? RED : BLUE)),
  );
  write(
    'cutout.png',
    png(400, 300, (x) => (x < 200 ? [20, 200, 20, 255] : [20, 200, 20, 0])),
  );
  sips(dir, 'split.png', 'jpeg', 'split.jpg');
  const camera = readFileSync(join(dir, 'split.jpg'));
  const located = write('located.jpg', Buffer.concat([camera.subarray(0, 2), exifSegment(), camera.subarray(2)]));
  const heic = sips(dir, 'red.png', 'heic', 'red.heic');
  return {
    heic,
    largeHeic: sips(dir, 'large.png', 'heic', 'large.heic'),
    avif: sips(dir, 'red.png', 'avif', 'red.avif'),
    tiff: sips(dir, 'red.png', 'tiff', 'red.tiff', '-s', 'formatOptions', 'lzw'),
    cutoutHeic: sips(dir, 'cutout.png', 'heic', 'cutout.heic'),
    locatedJpeg: located,
    locatedHeic: sips(dir, 'located.jpg', 'heic', 'located.heic'),
    cutShort: write('cut-short.heic', readFileSync(heic).subarray(0, 6000)),
    wideTiff: write('wide.tiff', blankTiff(16_385, 4)),
    smallTiff: write('small.tiff', blankTiff(300, 7)),
    raw: write('raw.dng', dng([160, 120], [1024, 768])),
    manyPixelsTiff: write('many.tiff', blankTiff(10_001, 10_001)),
  };
}

/** Decodes with sips into `dir` and returns the colour at a point, as [r, g, b]. */
export function colourAt(dir: string, bytes: Uint8Array, x: number, y: number): [number, number, number] {
  const source = join(dir, `decode-${Date.now()}-${Math.random()}`);
  writeFileSync(source, bytes);
  execFileSync('/usr/bin/sips', ['-s', 'format', 'bmp', source, '--out', `${source}.bmp`], { stdio: 'ignore' });
  const bmp = readFileSync(`${source}.bmp`);
  const offset = bmp.readUInt32LE(10);
  const width = bmp.readInt32LE(18);
  const height = bmp.readInt32LE(22);
  const bytesPerPixel = bmp.readUInt16LE(28) / 8;
  const row = Math.ceil((width * bytesPerPixel) / 4) * 4;
  const at = offset + (height > 0 ? height - 1 - y : y) * row + x * bytesPerPixel;
  return [bmp[at + 2] ?? -1, bmp[at + 1] ?? -1, bmp[at] ?? -1];
}
