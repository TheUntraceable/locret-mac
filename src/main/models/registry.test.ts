import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { tempDirs } from '../test/helpers';
import { type ModelRecord, ModelRegistry } from './registry';

const tempDir = tempDirs();

function record(overrides: Partial<ModelRecord> = {}): ModelRecord {
  return {
    id: 'm1',
    kind: 'chat',
    repoId: 'u/r',
    revision: 'a'.repeat(40),
    dir: 'u__r',
    files: ['m-Q4_0.gguf'],
    projector: 'mmproj.gguf',
    sizeBytes: 10,
    quantization: 'Q4_0',
    displayName: 'M',
    architecture: 'llama',
    maxContextLength: 8192,
    reasoning: false,
    installedAt: 1,
    ...overrides,
  };
}

function setup() {
  const dir = tempDir();
  const root = join(dir, 'models');
  mkdirSync(join(root, 'u__r'), { recursive: true });
  for (const name of ['m-Q4_0.gguf', 'm-Q8_0.gguf', 'mmproj.gguf']) writeFileSync(join(root, 'u__r', name), 'x');
  return { file: join(dir, 'models.json'), root };
}

describe('ModelRegistry', () => {
  it('persists entries across instances', () => {
    const { file, root } = setup();
    new ModelRegistry(file, root).add(record());
    expect(new ModelRegistry(file, root).list()).toEqual([
      expect.objectContaining({ id: 'm1', fileName: 'm-Q4_0.gguf', vision: true }),
    ]);
  });

  it('prunes an entry whose model file was deleted by hand, and announces it', () => {
    const { file, root } = setup();
    const registry = new ModelRegistry(file, root);
    registry.add(record());
    const changed = vi.fn();
    registry.onChange(changed);
    rmSync(join(root, 'u__r', 'm-Q4_0.gguf'));
    expect(registry.list()).toEqual([]);
    expect(registry.get('m1')).toBeNull();
    expect(changed).toHaveBeenCalledWith([]);
    expect(new ModelRegistry(file, root).list()).toEqual([]);
  });

  it('keeps a model whose projector was deleted, without vision', () => {
    const { file, root } = setup();
    const registry = new ModelRegistry(file, root);
    registry.add(record());
    rmSync(join(root, 'u__r', 'mmproj.gguf'));
    expect(registry.list()).toEqual([expect.objectContaining({ id: 'm1', vision: false })]);
  });

  it('survives a missing directory and a damaged or hostile file', () => {
    const { file, root } = setup();
    const registry = new ModelRegistry(file, root);
    registry.add(record());
    rmSync(root, { recursive: true });
    expect(registry.list()).toEqual([]);

    writeFileSync(file, '{not json');
    expect(new ModelRegistry(file, root).list()).toEqual([]);
    writeFileSync(file, JSON.stringify([record({ dir: '../../etc' }), record({ id: 'm2', files: ['../x.gguf'] })]));
    expect(new ModelRegistry(file, root).records()).toEqual([]);
  });

  it('deletes only files no other install of the same repo uses', () => {
    const { file, root } = setup();
    const registry = new ModelRegistry(file, root);
    registry.add(record());
    registry.add(record({ id: 'm2', files: ['m-Q8_0.gguf'] }));
    registry.remove('m1');
    expect(existsSync(join(root, 'u__r', 'm-Q4_0.gguf'))).toBe(false);
    expect(existsSync(join(root, 'u__r', 'mmproj.gguf'))).toBe(true);
    registry.remove('m2');
    expect(existsSync(join(root, 'u__r'))).toBe(false);
    expect(registry.list()).toEqual([]);
  });
});
