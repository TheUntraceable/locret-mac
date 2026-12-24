import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { splitBlocks } from './blocks';
import { LinkAddress, linkHost, linkKind, siteFirst } from './link';
import { Markdown } from './markdown';

const render = (markdown: string) => renderToStaticMarkup(createElement(Markdown, { markdown }));

describe('links never navigate', () => {
  test('a web link keeps its address for showing and copying, but no target to open', () => {
    const html = render('See [the docs](https://example.com/a?b=1).');
    expect(html).toMatch(/<a href="https:\/\/example.com\/a\?b=1"[^>]*data-external-link=""/);
    expect(html).not.toContain('target=');
    expect(html).not.toContain('_blank');
  });

  test('a bare URL becomes the same kind of link', () => {
    expect(render('Go to https://example.com now')).toContain('data-external-link');
  });

  test('a link whose scheme could run code loses its href and is plain text', () => {
    for (const markdown of ['[x](javascript:alert(1))', '[x](JaVaScRiPt:alert(1))', '[x](data:text/html,hi)']) {
      const html = render(markdown);
      expect(html).not.toMatch(/href="\s*(javascript|data):/i);
      expect(html).not.toContain('<a');
    }
  });

  test('footnote links stay inside the reply', () => {
    const html = render('Text[^1]\n\n[^1]: The note.');
    const targets = [...html.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]);
    expect(targets.length).toBe(2);
    for (const id of targets) expect(html).toContain(`id="${id}"`);
    expect(html).not.toContain('data-external-link');
  });

  test('classifies hrefs', () => {
    expect(linkKind(undefined)).toBe('none');
    expect(linkKind('')).toBe('none');
    expect(linkKind('#fn-1')).toBe('fragment');
    expect(linkKind('https://a.b')).toBe('external');
  });

  test('says which site a link really goes to', () => {
    const padded = `https://trusted.example${'.sign-in'.repeat(30)}@evil.example/path?q=1`;
    expect(linkHost(padded)).toBe('evil.example');
    expect(siteFirst(padded)).toBe('evil.example/path?q=1');
    expect(linkHost('https://trusted.example:pass@evil.example:8443')).toBe('evil.example:8443');
    expect(linkHost('https://trusted.example\\@evil.example')).toBe('trusted.example');
    expect(linkHost('https://tr\u0443sted.example')).toMatch(/^xn--/);
    expect(linkHost('HTTPS://Example.COM/')).toBe('example.com');
    expect(siteFirst('https://example.com/')).toBe('example.com');
    for (const href of ['mailto:someone@example.com', 'not an address', '/path', '']) {
      expect(linkHost(href)).toBeNull();
      expect(siteFirst(href)).toBe(href);
    }
  });

  test('shows the site and the whole address, cut nowhere', () => {
    const href = `https://trusted.example/${'a'.repeat(300)}@evil.example`;
    const html = renderToStaticMarkup(createElement(LinkAddress, { href, host: linkHost(href) }));
    expect(html).toContain('>trusted.example</div>');
    expect(html).toContain(`>${href}</div>`);
    expect(html).toContain('wrap-anywhere');
    expect(html).not.toMatch(/truncate|line-clamp/);
  });
});

describe('nothing in a reply is fetched or run', () => {
  test('an image becomes a link to where it was, never an <img>', () => {
    const html = render('![chart](https://tracker.example/pixel.png)');
    expect(html).not.toMatch(/<img\b/);
    expect(html).toContain('href="https://tracker.example/pixel.png"');
    expect(html).toContain('>chart</a>');
  });

  test('raw HTML shows as the text it was written as', () => {
    for (const markdown of ['<script>alert(1)</script>', 'Inline <img src=x onerror=alert(1)> here', '<b>bold?</b>']) {
      const html = render(markdown);
      expect(html).not.toMatch(/<(script|img|b)\b/);
      expect(html).toContain('&lt;');
    }
  });
});

describe('typesetting', () => {
  test('maths, tables and code all render', () => {
    const html = render(
      '$e^{i\\pi} + 1 = 0$\n\n$$\n\\int_0^1 x\\,dx\n$$\n\n| a | b |\n|---|--:|\n| 1 | 2 |\n\n```ts\nconst x = 1;\n```',
    );
    expect(html).toContain('class="katex"');
    expect(html).toContain('katex-display');
    expect(html).toContain('<table>');
    expect(html).toContain('typeset-code');
    expect(html).toContain('hljs-keyword');
  });

  test('KaTeX keeps its inline layout styles, parsed without the DOM so the CSP cannot strip them', () => {
    const html = render('$x^2 + \\frac{a}{b}$');
    expect(html).toMatch(/class="strut" style="height:[\d.]+em/);
  });

  test('a formula that defines a command is an error, not a definition', () => {
    expect(render('$\\def\\x{y} \\x$')).toContain('katex-error');
  });

  test('an unknown language is shown plainly, labelled as written', () => {
    const html = render('```klingon\nqapla\n```');
    expect(html).toContain('<span>klingon</span>');
    expect(html).not.toContain('hljs-');
  });
});

describe('splitBlocks', () => {
  test('splits at blank lines between top-level blocks', () => {
    const text = '# Title\n\nFirst paragraph.\n\nSecond paragraph.';
    expect(splitBlocks(text).map((b) => b.text)).toEqual(['# Title', 'First paragraph.', 'Second paragraph.']);
  });

  test('keeps blank lines inside fenced code and display maths', () => {
    const text = 'Before\n\n```py\na = 1\n\nb = 2\n```\n\n$$\nx\n\ny\n$$\n\nAfter';
    expect(splitBlocks(text).map((b) => b.text)).toEqual([
      'Before',
      '```py\na = 1\n\nb = 2\n```',
      '$$\nx\n\ny\n$$',
      'After',
    ]);
  });

  test('a loose list and indented continuations stay one block', () => {
    const text = '1. One\n\n2. Two\n\n   More about two\n\n3. Three\n\nAfter';
    expect(splitBlocks(text).map((b) => b.text)).toEqual([
      '1. One\n\n2. Two\n\n   More about two\n\n3. Three',
      'After',
    ]);
  });

  test('text with a reference definition is typeset whole', () => {
    expect(splitBlocks('A [x][r]\n\nB\n\n[r]: https://e.com')).toHaveLength(1);
  });

  test('blocks finished while streaming keep their start and text as the reply grows', () => {
    const reply = 'Intro.\n\n```ts\nconst a = 1;\n```\n\nNext paragraph that keeps going';
    const early = splitBlocks(reply.slice(0, 40));
    const late = splitBlocks(reply);
    expect(late[0]).toEqual(early[0]);
    expect(late.map((b) => b.start)).toEqual([0, 8, 32]);
  });

  test('an unclosed fence while streaming swallows the rest, as Markdown does', () => {
    expect(splitBlocks('Text\n\n```\ncode\n\nmore')).toEqual([
      { start: 0, text: 'Text' },
      { start: 6, text: '```\ncode\n\nmore' },
    ]);
  });
});
