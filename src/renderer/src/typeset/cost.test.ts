import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { ciSlack } from '../../../shared/test/ci-slack';
import { splitBlocks } from './blocks';
import { MathsBudget, typesettingCost } from './cost';
import { Markdown } from './markdown';

const render = (markdown: string) => renderToStaticMarkup(createElement(Markdown, { markdown }));
const fill = (unit: string, length = 80_000) => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);

function timed(markdown: string) {
  const started = performance.now();
  const html = render(markdown);
  return { html, ms: performance.now() - started };
}

describe('a reply that would hold the window', () => {
  // Each took between 2 and 40 seconds without a limit.
  test.each([
    ['emphasis that never closes', '*a_ '],
    ['emphasis that nearly closes', 'a*'],
    ['brackets', ']'],
    ['words after an open bracket', '![a a a a a a a a ', 1],
    ['lists in lists', '1. '],
    ['quotes in quotes', '>'],
    ['headings of two lines', 'a\n=\n'],
    ['a list of one-letter items', '- a\n\n'],
    ['escapes', 'a\\- '],
  ])('%s: is shown as it was written, at once', (_name, unit, once = 0) => {
    const text = once ? unit + fill('a ') : fill(unit);
    const { html, ms } = timed(text);
    expect(ms).toBeLessThan(ciSlack(1_500));
    expect(html).toContain('typeset-plain');
    expect(html.replace(/<[^>]*>/g, '').length).toBeGreaterThanOrEqual(text.trimEnd().length);
  });

  test('cannot be made of many blocks that are each just short enough', () => {
    const text = Array.from({ length: 80 }, () => fill('*a_ ', 6_000)).join('\n\n');
    const { html, ms } = timed(`First.\n\n${text}`);
    expect(ms).toBeLessThan(ciSlack(3_000));
    expect(html).toMatch(/^<div class="typeset"><p>First\.<\/p>/);
    expect(html.match(/typeset-plain/g)).toHaveLength(1);
  });

  // The estimate ends a run of marks only where the parser does; each of these looks like such a place.
  test.each([
    ['a number in mid-paragraph', 'a\n', '2. *a_\n'],
    ['a quote that goes on', '', '> *a_\n'],
    ['a list marker indented too far', 'a\n', '    - *a_\n'],
    ['a marker too far in for its list', '- a\n', '          - *a_\n'],
    ['a line of no-break spaces', '', '*a_\n\u00a0\n'],
    ['a fence that has closed', '```\n```x\n```\n', '*a_ '],
    ['a fence inside HTML', '<div>\n```\n\n', '*a_ '],
    ['a fence its list item closed', '- a\n  ```\n', '*a_ '],
    ['a table that is not one', '> a|b\n-|-\n', '*a_|b\n'],
  ])('is not priced as harmless by %s', (_name, start, unit) => {
    expect(typesettingCost(start + fill(unit))).toBeGreaterThan(1_000);
  });

  test('looks for the end of a label only as far as one can be', () => {
    const started = performance.now();
    splitBlocks(fill('[\n', 400_000));
    expect(performance.now() - started).toBeLessThan(ciSlack(1_500));
  });

  test('has only so much maths typeset, and the rest left as source', () => {
    const { html } = timed(`- $${fill('a^2+', 3_000)}a$\n`.repeat(4));
    expect(html.match(/class="katex"/g)).toHaveLength(3);
    expect(html).toContain('<code class="language-math">a^2+a^2+');

    const budget = new MathsBudget();
    const block = (start: number) => budget.forBlock(start)(9_000);
    expect([0, 1, 2, 3, 4].map(block)).toEqual([true, true, true, true, false]);
    // Typeset again as it grows, a block gives back what it had.
    expect([3, 3, 4].map(block)).toEqual([true, true, false]);
  });
});

describe('an ordinary long reply', () => {
  const section = (n: number) =>
    [
      `## Step ${n}: *set up* the \`worker_${n}\``,
      `The **first** thing is to [read the docs](https://example.com/a_b_c?x=${n}), then _check_ that $x_{${n}}^2$ holds, and`,
      'keep `a * b * c` in mind [1]. It costs $5 or so.',
      '',
      `1. **Install** it with \`npm i thing_${n}\`:`,
      '',
      '   ```sh\n   npm i --save-dev thing_one thing_two\n   ```',
      '2. Then *run* it',
      '   - with `--flag_a`',
      '     - or **without**',
      '',
      '| Name | Cost | Note |\n|------|-----:|------|\n| **a_b** | 1 | `x*y` |\n| c | 2 | [link](https://e.example) |',
      '',
      '```ts',
      ...Array.from(
        { length: 30 },
        (_, i) => `const value_${i}: number[] = list[${i}] ?? [a * b * ${n}]; // *note* _this_`,
      ),
      '```',
    ].join('\n');

  test('is typeset whole', () => {
    const reply = Array.from({ length: 25 }, (_, n) => section(n)).join('\n\n');
    expect(reply.length).toBeGreaterThan(50_000);
    const { html } = timed(reply);
    expect(html).not.toContain('typeset-plain');
    expect(html.match(/<table>/g)).toHaveLength(25);
    expect(html.match(/class="katex"/g)).toHaveLength(25);
  });

  test('may hold one long table, list or piece of code', () => {
    const table = `| A | B |\n|---|---|\n${'| **a** and `b_c` | [d](https://e.example) *f* |\n'.repeat(500)}`;
    const list = '- **Item**: some words about it, with `code_here` and *more*\n'.repeat(500);
    const code = `\`\`\`c\n${'  *out++ = table[*in++ & 0xff] ^ (a_b * c_d);\n'.repeat(3_000)}\`\`\``;
    for (const text of [table, list, code]) expect(render(text)).not.toContain('typeset-plain');
  });
});

describe('long code', () => {
  // This alone took 19 seconds, before anything was drawn.
  test('is drawn plain first and coloured elsewhere', () => {
    const { html, ms } = timed(`\`\`\`ini\n${'a'.repeat(80_000)}\n\`\`\``);
    expect(ms).toBeLessThan(ciSlack(1_500));
    expect(html).toContain('<span>ini</span>');
    expect(html).not.toContain('hljs-');
  });

  test('is coloured where it stands when short, for as long as the allowance lasts', () => {
    expect(render('```ts\nconst x = 1;\n```')).toContain('hljs-keyword');
    // Short blocks too can be written to be slow; many of them must not add up. No slack on
    // GitHub: without the allowance these take about two seconds on a fast Mac, too near the limit to widen it.
    const { ms } = timed(Array.from({ length: 200 }, () => `\`\`\`cpp\n${'a '.repeat(990)}\n\`\`\``).join('\n\n'));
    expect(ms).toBeLessThan(1_500);
  });
});
