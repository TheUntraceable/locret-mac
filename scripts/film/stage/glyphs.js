import { BASE64 } from './random.js';

export const ATLAS = { columns: 8, rows: 8, cellWidth: 112, cellHeight: 160 };
/** How much of its cell a glyph's advance takes: the mono face's width over its line. */
export const GLYPH_ASPECT = 0.62;

/** The base64 alphabet in the app's monospace face, white on clear, one glyph per cell. */
export async function glyphAtlas() {
  const { columns, rows, cellWidth, cellHeight } = ATLAS;
  const canvas = document.createElement('canvas');
  canvas.width = columns * cellWidth;
  canvas.height = rows * cellHeight;
  const context = canvas.getContext('2d');
  const size = Math.round(cellHeight * 0.72);
  const font = `500 ${size}px ui-monospace, "SF Mono", Menlo, monospace`;
  await document.fonts.load(font);
  context.font = font;
  context.fillStyle = '#fff';
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  [...BASE64].forEach((char, index) => {
    const x = (index % columns) * cellWidth + cellWidth / 2;
    const y = Math.floor(index / columns) * cellHeight + cellHeight * 0.53;
    context.fillText(char, x, y);
  });
  return canvas;
}

/** Lines of the sample chats as they read once decrypted, in the app's serif, one row each. */
export async function pageAtlas(lines) {
  const size = 44;
  const row = Math.round(size * 1.5);
  const font = `400 ${size}px "Source Serif 4 Variable"`;
  await document.fonts.load(font);
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  context.font = font;
  canvas.width = Math.ceil(Math.max(...lines.map((line) => context.measureText(line).width))) + 8;
  canvas.height = row * lines.length;
  context.font = font;
  context.fillStyle = '#fcfcfc';
  context.textBaseline = 'middle';
  const rows = lines.map((line, index) => {
    const width = context.measureText(line).width + 4;
    context.fillText(line, 2, index * row + row / 2);
    return {
      rect: [0, (index * row) / canvas.height, width / canvas.width, ((index + 1) * row) / canvas.height],
      aspect: width / row,
      chars: [...line].length,
    };
  });
  return { canvas, rows };
}
