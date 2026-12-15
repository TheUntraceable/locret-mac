import { describe, expect, it } from 'vitest';
import { numbersInWords } from './numbers';
import { lengths, nextPassage } from './spoken-text';

/** Everything said of a finished reply, in order. */
function spoken(markdown: string): string[] {
  const said: string[] = [];
  let from = 0;
  for (;;) {
    const passage = nextPassage(markdown, from, true);
    if (!passage) return said;
    expect(passage.next).toBeGreaterThan(from);
    from = passage.next;
    if (passage.text) said.push(passage.text);
  }
}

/** The same reply arriving a few characters at a time, saying each passage as soon as it is settled. */
function streamed(markdown: string, step = 3): string[] {
  const said: string[] = [];
  let from = 0;
  for (let length = step; ; length += step) {
    const finished = length >= markdown.length;
    for (;;) {
      const passage = nextPassage(markdown.slice(0, length), from, finished);
      if (!passage) break;
      from = passage.next;
      if (passage.text) said.push(passage.text);
    }
    if (finished) return said;
  }
}

const REPLY = `Sure. Here is **what I would do**, in order. It should take about 10 minutes.

## Steps

1. Turn the router off. Wait a moment, e.g. for a minute.
2. Check the [cable guide](https://example.com/a?b=1) and \`eth0\`.

\`\`\`sh
sudo reboot now. really.
\`\`\`

| Item | Price |
| --- | --- |
| Cable | £4.50 |

That is all!`;

describe('nextPassage', () => {
  it('reads a reply as a person would, without its Markdown, code or links', () => {
    expect(spoken(REPLY)).toEqual([
      'Sure. Here is what I would do, in order.',
      'It should take about ten minutes.',
      'Steps',
      'Turn the router off. Wait a moment, e.g. for a minute.',
      'Check the cable guide and eth zero.',
      'Item, Price',
      'Cable, four pounds and fifty pence',
      'That is all!',
    ]);
  });

  it('says the same words however the reply arrives', () => {
    for (const step of [1, 3, 17]) expect(streamed(REPLY, step).join(' ')).toBe(spoken(REPLY).join(' '));
  });

  it('starts as soon as a first sentence is settled, and waits for a sentence that is not', () => {
    expect(nextPassage('That makes sense. Then', 0, false)).toEqual({
      text: 'That makes sense.',
      next: 17,
      pauseMs: 0,
    });
    expect(nextPassage('That makes sense.', 0, false)).toBeNull();
    expect(nextPassage('It costs £3.', 0, false)).toBeNull();
    expect(nextPassage('This is **very important. Do', 0, false)).toBeNull();
    expect(nextPassage('See [the guide. It', 0, false)).toBeNull();
    expect(nextPassage('``', 0, false)).toBeNull();
    expect(nextPassage('```js\nlet a. b', 0, false)).toBeNull();
  });

  it('says nothing for a reply with nothing to say', () => {
    for (const reply of ['', '  \n\n', '```\ncode\n```', '---', '🎉', '```unclosed']) expect(spoken(reply)).toEqual([]);
  });

  it('keeps a long line together until it ends when nothing in it can be cut', () => {
    const line = 'word '.repeat(100).trim();
    expect(spoken(line)).toEqual([line]);
  });
});

describe('lengths', () => {
  it('cuts what goes on too long at a clause, else between words, and loses nothing', () => {
    expect(lengths('Short enough.')).toEqual(['Short enough.']);
    const clauses = `${'some words here '.repeat(10).trim()}, ${'and some more '.repeat(20).trim()}.`;
    for (const text of [clauses, 'word '.repeat(200).trim(), 'x'.repeat(1000)]) {
      const pieces = lengths(text);
      expect(pieces.every((piece) => piece.length <= 240)).toBe(true);
      expect(pieces.join('').replace(/\s/g, '')).toBe(text.replace(/\s/g, ''));
    }
    expect(lengths(clauses)[0]).toMatch(/here,$/);
  });
});

describe('numbersInWords', () => {
  it.each([
    ['I have 3 cats and 21 fish', 'I have three cats and twenty-one fish'],
    ['1,234,567 people', 'one million two hundred and thirty-four thousand five hundred and sixty-seven people'],
    ['It was 3.14.', 'It was three point one four.'],
    ['in 1984, 2005 and 2026', 'in nineteen eighty-four, two thousand and five and twenty twenty-six'],
    ['the 1980s', 'the nineteen eighties'],
    ['the 21st and 2nd', 'the twenty-first and second'],
    ['on 14 July and March 3', 'on the fourteenth of July and March the third'],
    ['at 10:30 or 9:05 pm', 'at ten thirty or nine oh five p.m.'],
    ['at 15:00', "at fifteen o'clock"],
    ['£4.50, $1 and €3 million', 'four pounds and fifty pence, one dollar and three million euros'],
    ['50% of 12 GB', 'fifty per cent of twelve gigabytes'],
    ['-5°C to 20 °C', 'minus five degrees Celsius to twenty degrees Celsius'],
    ['5-10 minutes', 'five to ten minutes'],
    ['version 2.0.1', 'version two point zero point one'],
    ['call 0800', 'call zero eight zero zero'],
    ['1005 things', 'one thousand and five things'],
    ['100', 'one hundred'],
  ])('%s', (digits, words) => {
    expect(numbersInWords(digits)).toBe(words);
  });

  it('leaves no digit behind', () => {
    const text = 'H2O, 4x4, 3+4=7, COVID-19, (555) 123-4567, 1/2, #42, v2, 12345678901234567890';
    expect(numbersInWords(text)).not.toMatch(/\d/);
  });
});
