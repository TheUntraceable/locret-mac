import { common, createLowlight } from 'lowlight';
import { Check, Copy } from 'lucide-react';
import { createElement, memo, type ReactNode, useState } from 'react';
import { copyText } from '../lib/clipboard';

const lowlight = createLowlight(common);

type HastNode = { type: string; value?: string; properties?: { className?: unknown }; children?: HastNode[] };

// lowlight's tree holds only spans with class names and text, so it maps straight onto elements;
// children are passed as arguments, which React does not ask keys of.
function toReact(node: HastNode): ReactNode {
  if (node.type === 'text') return node.value ?? '';
  const children = (node.children ?? []).map(toReact);
  if (node.type !== 'element') return createElement('span', null, ...children);
  const className = Array.isArray(node.properties?.className) ? node.properties.className.join(' ') : undefined;
  return createElement('span', { className }, ...children);
}

function highlight(code: string, language: string | null): ReactNode {
  if (!language || !lowlight.registered(language)) return code;
  try {
    return toReact(lowlight.highlight(language, code) as HastNode);
  } catch {
    return code;
  }
}

export const CodeBlock = memo(function CodeBlock({ code, language }: { code: string; language: string | null }) {
  const [copied, setCopied] = useState(false);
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
        <code>{highlight(code, language)}</code>
      </pre>
    </div>
  );
});
