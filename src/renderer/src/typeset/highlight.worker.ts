import { highlight } from './highlight';
import type { HighlightRequest } from './highlighter';

self.onmessage = ({ data }: MessageEvent<HighlightRequest>) => {
  self.postMessage(highlight(data.code, data.language));
};
