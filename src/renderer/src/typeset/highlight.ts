import { common, createLowlight } from 'lowlight';

const lowlight = createLowlight(common);

export type HighlightNode = {
  type: string;
  value?: string;
  properties?: { className?: unknown };
  children?: HighlightNode[];
};

/** More pieces than any code worth colouring has; making an element of each would itself hold the window. */
const MAX_NODES = 60_000;

export const canHighlight = (language: string) => lowlight.registered(language);

/** Null for code that is better shown plain. Takes time in the square of the length for some code; see highlighter.ts. */
export function highlight(code: string, language: string): HighlightNode | null {
  try {
    const tree = lowlight.highlight(language, code) as HighlightNode;
    let nodes = 0;
    const count = (node: HighlightNode) => {
      if (++nodes > MAX_NODES) throw new Error('Too many pieces');
      node.children?.forEach(count);
    };
    count(tree);
    return tree;
  } catch {
    return null;
  }
}
