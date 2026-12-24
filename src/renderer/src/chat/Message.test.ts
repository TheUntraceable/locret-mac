import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import type { WebSearch } from '../../../shared/types';
import { WebSearchChip } from './Message';

describe('a web search in a reply', () => {
  // As long as a query can be, with what a page might want hidden at its end.
  const query = `${'word '.repeat(76)}the very last words`;

  test.each<[string, Partial<WebSearch>]>([
    ['with pages', { results: [{ title: 'Page', url: 'https://a.example/' }] }],
    ['that found nothing', {}],
    ['that failed', { error: 'It failed.' }],
    ['still out', { pending: true }],
  ])('%s shows the whole query, on as many lines as it takes', (_name, search) => {
    const whole = { id: 'w', query, results: [], error: null, pending: false, ...search };
    const html = renderToStaticMarkup(createElement(WebSearchChip, { search: whole }));
    expect(html).toContain(query);
    expect(html).toContain('wrap-anywhere');
    expect(html).not.toMatch(/truncate|line-clamp|[ "]h-7/);
  });
});
