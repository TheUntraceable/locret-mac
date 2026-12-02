import type { HfGgufFile } from '../../../shared/types';

const NAME_TAIL = 44;

// A file whose name carries no quantisation is told apart by its name. Files in one repo share a long
// prefix and differ at the end, so the end is what is kept.
export function rowDetail(file: Pick<HfGgufFile, 'path' | 'quantization' | 'shardCount'>): string {
  const name = file.path.split('/').at(-1) ?? file.path;
  const shown = name.length > NAME_TAIL ? `…${name.slice(-NAME_TAIL)}` : name;
  return [file.quantization ? null : shown, file.shardCount > 1 ? `${file.shardCount} parts` : null]
    .filter((part) => part !== null)
    .join(' · ');
}
