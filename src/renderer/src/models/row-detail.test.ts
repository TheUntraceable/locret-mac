import { describe, expect, it } from 'vitest';
import { rowDetail } from './row-detail';

describe('rowDetail', () => {
  it('says nothing more about a file already named by its quantisation', () => {
    expect(rowDetail({ path: 'Model-Q4_K_M.gguf', quantization: 'Q4_K_M', shardCount: 1 })).toBe('');
  });

  it('names a file with no quantisation by the end of its name, where files in a repo differ', () => {
    const path = 'patch-unsloth/patch-unsloth-all/Huihui-Qwen3.6-35B-A3B-abliterated-patch-all-3.gguf';
    const detail = rowDetail({ path, quantization: null, shardCount: 1 });
    expect(detail.startsWith('…')).toBe(true);
    expect(detail.endsWith('patch-all-3.gguf')).toBe(true);
    expect(detail.length).toBeLessThanOrEqual(45);
  });

  it('keeps a short name whole and adds the part count of a split model', () => {
    expect(rowDetail({ path: 'tiny.gguf', quantization: null, shardCount: 3 })).toBe('tiny.gguf · 3 parts');
    expect(rowDetail({ path: 'Big-Q8_0-00001-of-00003.gguf', quantization: 'Q8_0', shardCount: 3 })).toBe('3 parts');
  });
});
