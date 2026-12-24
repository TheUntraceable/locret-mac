export interface Block {
  /** Offset of the block in the whole text: stable while a reply grows, so it keys the block. */
  start: number;
  text: string;
}

const fenceOpen = /^\s{0,3}(`{3,}|~{3,}|\$\$)/;
const listItem = /^\s{0,3}(?:[-*+]|\d{1,9}[.)])\s/;
// A footnote or link reference definition can be used anywhere in the text, so text holding one is
// typeset as a whole. A label is never longer than this, which spares looking for its end through all the rest.
const definition = /^\s{0,3}\[[^\]]{1,999}\]:/m;

/**
 * Splits Markdown into top-level blocks at blank lines, so a streaming reply re-typesets only its
 * last block. Anything that could join across a blank line (a list, an indented continuation, a
 * fenced block) stays in one piece; joining too much only costs time, splitting wrongly changes
 * the output.
 */
export function splitBlocks(markdown: string): Block[] {
  if (definition.test(markdown)) return [{ start: 0, text: markdown }];
  const chunks: Block[] = [];
  let fence: string | null = null;
  let chunkStart = -1;
  let offset = 0;
  let lastNonBlankEnd = 0;

  const close = () => {
    if (chunkStart === -1) return;
    chunks.push({ start: chunkStart, text: markdown.slice(chunkStart, lastNonBlankEnd) });
    chunkStart = -1;
  };

  for (const line of markdown.split('\n')) {
    const end = offset + line.length;
    if (fence !== null) {
      if (line.trim().startsWith(fence)) fence = null;
      lastNonBlankEnd = end;
    } else if (line.trim() === '') {
      close();
    } else {
      if (chunkStart === -1) chunkStart = offset;
      const opened = fenceOpen.exec(line)?.[1];
      // `$$ x $$` on one line opens and closes at once.
      if (opened && !(opened === '$$' && line.trim().length > 2 && line.trim().endsWith('$$'))) {
        fence = opened.startsWith('$') ? '$$' : opened;
      }
      lastNonBlankEnd = end;
    }
    offset = end + 1;
  }
  close();

  const blocks: Block[] = [];
  let previousHasItem = false;
  for (const chunk of chunks) {
    const previous = blocks.at(-1);
    const continues = /^\s/.test(chunk.text) || (listItem.test(chunk.text) && previousHasItem);
    if (previous && continues) {
      previous.text = markdown.slice(previous.start, chunk.start + chunk.text.length);
      previousHasItem ||= hasListItem(chunk.text);
    } else {
      blocks.push({ ...chunk });
      previousHasItem = hasListItem(chunk.text);
    }
  }
  return blocks;
}

function hasListItem(text: string): boolean {
  return text.split('\n').some((line) => listItem.test(line));
}
