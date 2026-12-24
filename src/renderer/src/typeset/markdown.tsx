import 'katex/dist/katex.min.css';
import './typeset.css';
import { memo, useId, useMemo, useState } from 'react';
import ReactMarkdown, { type Components, type Options } from 'react-markdown';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import { splitBlocks } from './blocks';
import { CodeBlock } from './code';
import { affordable, MathsBudget } from './cost';
import { TypesetLink } from './link';
import { katexOptions, prepareMath, remarkPluginsFor } from './math';
import { rehypeKatex } from './rehype-katex';

type HastNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

// react-markdown passes its AST node as a prop; it must not reach the DOM.
function domProps<T extends { node?: unknown }>(props: T): Omit<T, 'node'> {
  const copy = { ...props };
  delete copy.node;
  return copy;
}

function textOf(node: HastNode | undefined): string {
  if (!node) return '';
  if (node.type === 'text') return node.value ?? '';
  return (node.children ?? []).map(textOf).join('');
}

const components: Components = {
  a: (props) => <TypesetLink {...domProps(props)} />,
  table: (props) => (
    <div className="typeset-scroll">
      <table {...domProps(props)} />
    </div>
  ),
  pre: ({ node }) => {
    const code = (node as HastNode | undefined)?.children?.find((child) => child.tagName === 'code');
    const classes = code?.properties?.className;
    const language = Array.isArray(classes)
      ? (classes
          .map(String)
          .find((name) => name.startsWith('language-'))
          ?.slice('language-'.length) ?? null)
      : null;
    return <CodeBlock code={textOf(code).replace(/\n$/, '')} language={language} />;
  },
};

const flowParents = new Set(['root', 'blockquote', 'listItem', 'footnoteDefinition']);

// Raw HTML is shown as the text it was written as, so `a<b and c>d` keeps its words and a tag does
// nothing; a block of it keeps a paragraph's spacing.
const remarkRehypeHandlers: NonNullable<Options['remarkRehypeOptions']>['handlers'] = {
  html: (_state, node, parent) => {
    const text = { type: 'text' as const, value: node.value };
    if (!parent || !flowParents.has(parent.type)) return text;
    return { type: 'element', tagName: 'p', properties: {}, children: [text] };
  },
};

const sanitizeSchema = {
  ...defaultSchema,
  // Footnote ids already carry this instance's prefix, from remark-rehype's clobberPrefix, and no
  // other id can be written: a second prefix would break every footnote link.
  clobberPrefix: '',
  attributes: {
    ...defaultSchema.attributes,
    code: [['className', /^language-./, 'math-display']],
  },
};

// An image loads as soon as the content renders, telling its host the reply was read, so each
// becomes a link to it, or just its alt text inside another link. Nothing in a reply is fetched.
function rehypeUntrusted(idPrefix: string) {
  const walk = (node: HastNode, inLink: boolean) => {
    node.children?.forEach((child, i, children) => {
      if (child.type !== 'element') return;
      child.properties ??= {};
      const props = child.properties;
      if (child.tagName === 'img') {
        const src = typeof props.src === 'string' ? props.src : '';
        const alt = typeof props.alt === 'string' ? props.alt : '';
        children[i] = inLink
          ? { type: 'text', value: alt }
          : {
              type: 'element',
              tagName: 'a',
              properties: { href: src },
              children: [{ type: 'text', value: alt || src }],
            };
        return;
      }
      // mdast-util-to-hast hard-codes this id instead of applying `clobberPrefix`.
      if (props.id === 'footnote-label') props.id = `${idPrefix}footnote-label`;
      if (Array.isArray(props.ariaDescribedBy)) {
        props.ariaDescribedBy = props.ariaDescribedBy.map((id) =>
          id === 'footnote-label' ? `${idPrefix}footnote-label` : id,
        );
      }
      walk(child, inLink || child.tagName === 'a');
    });
  };
  return () => (tree: HastNode) => walk(tree, false);
}

function typeset(markdown: string, idPrefix: string, affordsMaths: (length: number) => boolean) {
  try {
    // react-markdown's Markdown is a plain function with no hooks. Called here rather than
    // rendered, a failure inside its parser (thousands of nested quotes overflow the stack) falls
    // back to the text as written instead of taking the conversation down.
    return ReactMarkdown({
      children: prepareMath(markdown),
      remarkPlugins: remarkPluginsFor(markdown),
      // Sanitising comes first: KaTeX's markup, inline styles and all, is trusted and added after.
      rehypePlugins: [
        [rehypeSanitize, sanitizeSchema],
        rehypeUntrusted(idPrefix),
        rehypeKatex(katexOptions, affordsMaths),
      ],
      remarkRehypeOptions: { clobberPrefix: idPrefix, handlers: remarkRehypeHandlers },
      components,
    });
  } catch {
    return <div className="typeset-plain">{markdown}</div>;
  }
}

// Each block is its own memoised fragment, so while a reply streams only the block being written is
// parsed and typeset again; finished blocks are never touched. Fragments keep every block a direct
// child of .typeset, so the spacing rules between blocks still apply.
const TypesetBlock = memo(function TypesetBlock(props: {
  start: number;
  text: string;
  idPrefix: string;
  maths: MathsBudget;
}) {
  return typeset(props.text, props.idPrefix, props.maths.forBlock(props.start));
});

/** Font family, size, line height and colour come from the container. */
export const Markdown = memo(function Markdown({ markdown }: { markdown: string }) {
  const idPrefix = `${useId().replace(/[^\w-]/g, '')}-`;
  const blocks = useMemo(() => affordable(splitBlocks(markdown), markdown), [markdown]);
  const [maths] = useState(() => new MathsBudget());
  return (
    <div className="typeset">
      {blocks.map(({ start, text, plain }) =>
        plain ? (
          <div key={start} className="typeset-plain">
            {text}
          </div>
        ) : (
          <TypesetBlock key={start} start={start} text={text} idPrefix={idPrefix} maths={maths} />
        ),
      )}
    </div>
  );
});
