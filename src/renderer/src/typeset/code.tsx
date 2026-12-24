import { Check, Copy } from 'lucide-react';
import { createElement, memo, type ReactNode, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { copyText } from '../lib/clipboard';
import { canHighlight, type HighlightNode, highlight } from './highlight';
import { Highlighter } from './highlighter';

const highlighter = new Highlighter(
  () => new Worker(new URL('./highlight.worker.ts', import.meta.url), { type: 'module' }),
);

// lowlight's tree holds only spans with class names and text, so it maps straight onto elements;
// children are passed as arguments, which React does not ask keys of.
function toReact(node: HighlightNode): ReactNode {
  if (node.type === 'text') return node.value ?? '';
  const children = (node.children ?? []).map(toReact);
  if (node.type !== 'element') return createElement('span', null, ...children);
  const className = Array.isArray(node.properties?.className) ? node.properties.className.join(' ') : undefined;
  return createElement('span', { className }, ...children);
}

// Code this short is coloured where it is drawn, with no wait: the worst of it takes about 20 ms. A reply can hold
// any number of such blocks, so there is an allowance for them all, which fills up again at a tenth of real time.
const SHORT_CHARS = 2_000;
const ALLOWANCE_MS = 100;
let allowance = ALLOWANCE_MS;
let countedAt = 0;

/** Undefined when the worker should do it. */
function highlightNow(code: string, language: string | null): ReactNode | undefined {
  if (!language || !canHighlight(language)) return code;
  const started = performance.now();
  allowance = Math.min(ALLOWANCE_MS, allowance + (started - countedAt) / 10);
  countedAt = started;
  if (code.length > SHORT_CHARS || allowance <= 0) return undefined;
  const tree = highlight(code, language);
  allowance -= performance.now() - started;
  return tree ? toReact(tree) : code;
}

/** The code in colour, or as much of it as has been coloured so far with the rest plain. */
function useHighlighted(code: string, language: string | null): ReactNode {
  const now = useMemo(() => highlightNow(code, language), [code, language]);
  const latest = useRef<{ code: string; language: string | null; shown: ReactNode } | null>(null);
  const gaveUpOn = useRef<string | null>(null);
  const owner = useRef({}).current;
  const [, redraw] = useReducer((count: number) => count + 1, 0);

  useEffect(() => {
    if (now !== undefined || !language) {
      latest.current = { code, language, shown: now };
      return;
    }
    // More of the same would only be given up on again.
    if (gaveUpOn.current !== null && code.startsWith(gaveUpOn.current)) return;
    highlighter.want(owner, { code, language }, (tree) => {
      if (tree) latest.current = { code, language, shown: toReact(tree) };
      else gaveUpOn.current = code;
      redraw();
    });
  }, [now, code, language, owner]);
  useEffect(() => () => highlighter.forget(owner), [owner]);

  if (now !== undefined) return now;
  const done = latest.current;
  if (!done || done.language !== language || !code.startsWith(done.code)) return code;
  return (
    <>
      {done.shown}
      {code.slice(done.code.length)}
    </>
  );
}

export const CodeBlock = memo(function CodeBlock({ code, language }: { code: string; language: string | null }) {
  const [copied, setCopied] = useState(false);
  const shown = useHighlighted(code, language);
  const copy = async () => {
    await copyText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1_500);
  };
  return (
    <div className="typeset-code">
      <div className="typeset-code-bar">
        <span>{language ?? 'text'}</span>
        <button type="button" onClick={() => void copy()} aria-label={copied ? 'Copied' : 'Copy code'}>
          {copied ? <Check size={13} strokeWidth={2} /> : <Copy size={13} strokeWidth={1.75} />}
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre>
        <code>{shown}</code>
      </pre>
    </div>
  );
});
