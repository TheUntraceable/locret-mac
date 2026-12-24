import { fromHtml } from 'hast-util-from-html';
import katex from 'katex';

type HastNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

const textOf = (node: HastNode): string =>
  node.type === 'text' ? (node.value ?? '') : (node.children ?? []).map(textOf).join('');

/**
 * rehype-katex, with KaTeX's markup parsed by parse5 instead of the browser. rehype-katex parses it
 * with `template.innerHTML`, and under the renderer's `style-src 'self'` Chromium drops every
 * `style` attribute that parse meets, so formulas lost their layout. Here the styles stay in the
 * tree and React applies them through the CSSOM, which the policy allows.
 *
 * `affords` is asked for each formula, by its length: one it turns down stays as code, source showing.
 */
export function rehypeKatex(
  options: katex.KatexOptions & { errorColor?: string },
  affords: (length: number) => boolean = () => true,
) {
  const visit = (parent: HastNode) => {
    const children = parent.children ?? [];
    for (let i = 0; i < children.length; i++) {
      const element = children[i];
      if (element?.type !== 'element') continue;
      const classes = Array.isArray(element.properties?.className) ? (element.properties.className as string[]) : [];
      const languageMath = classes.includes('language-math');
      const mathDisplay = classes.includes('math-display');
      if (!languageMath && !mathDisplay && !classes.includes('math-inline')) {
        visit(element);
        continue;
      }
      // remark-math puts block maths in <pre><code class="language-math">; the <pre> goes too.
      const onlyChild = element.children?.length === 1 ? element.children[0] : undefined;
      const fenced = element.tagName === 'pre' && onlyChild?.tagName === 'code';
      const value = textOf(element);
      if (!affords(value.length)) continue;
      const displayMode = mathDisplay || fenced;
      let html: string;
      try {
        html = katex.renderToString(value, { ...options, displayMode, throwOnError: true });
      } catch (error) {
        try {
          html = katex.renderToString(value, { ...options, displayMode, strict: 'ignore', throwOnError: false });
        } catch {
          children[i] = {
            type: 'element',
            tagName: 'span',
            properties: { className: ['katex-error'], style: `color:${options.errorColor}`, title: String(error) },
            children: [{ type: 'text', value }],
          };
          continue;
        }
      }
      const rendered = fromHtml(html, { fragment: true }).children as HastNode[];
      children.splice(i, 1, ...rendered);
      i += rendered.length - 1;
    }
  };
  return () => (tree: HastNode) => {
    // A ```math fence arrives as <pre><code class="language-math">: lift the class to the <pre>
    // so the whole block is replaced, as rehype-katex does.
    const liftFences = (node: HastNode) => {
      for (const child of node.children ?? []) {
        const code = child.tagName === 'pre' && child.children?.length === 1 ? child.children[0] : undefined;
        const codeClasses = code?.properties?.className;
        if (code?.tagName === 'code' && Array.isArray(codeClasses) && codeClasses.includes('language-math')) {
          child.properties = { ...child.properties, className: ['language-math'] };
        } else liftFences(child);
      }
    };
    liftFences(tree);
    visit(tree);
  };
}
