import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ggufBytes } from '../test/fake-hf';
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

  it('says what a model takes from its projector, reading the file for entries written before audio', () => {
    const { file, root } = setup();
    const projector = join(root, 'u__r', 'mmproj.gguf');
    writeFileSync(projector, ggufBytes({ 'general.architecture': 'clip', 'clip.has_audio_encoder': true }));
    const registry = new ModelRegistry(file, root);
    registry.add(record());
    expect(registry.list()).toEqual([expect.objectContaining({ vision: false, audio: true })]);
    // Read once and kept: the entry answers the same after the file changes under it.
    writeFileSync(projector, ggufBytes({ 'general.architecture': 'clip' }));
    expect(new ModelRegistry(file, root).get('m1')?.projectorInputs).toEqual({ vision: false, audio: true });

    registry.add(record({ id: 'm2', files: ['m-Q8_0.gguf'], projectorInputs: { vision: true, audio: true } }));
    registry.add(record({ id: 'm3', files: ['m-Q8_0.gguf'], projector: null }));
    expect(registry.list().map((model) => [model.id, model.vision, model.audio])).toEqual([
      ['m1', false, true],
      ['m2', true, true],
      ['m3', false, false],
    ]);
  });

  it('takes a projector it cannot read for a vision one, and drops what it said of one that is gone', () => {
    const { file, root } = setup();
    const registry = new ModelRegistry(file, root);
    registry.add(record());
    expect(registry.list()).toEqual([expect.objectContaining({ vision: true, audio: false })]);
    registry.add(record({ projectorInputs: { vision: false, audio: true } }));
    rmSync(join(root, 'u__r', 'mmproj.gguf'));
    expect(registry.get('m1')).toMatchObject({ projector: null });
    expect(registry.get('m1')).not.toHaveProperty('projectorInputs');
    expect(registry.list()).toEqual([expect.objectContaining({ vision: false, audio: false })]);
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
    mkdirSync(join(root, 'u__r', 'inner'), { recursive: true });
    for (const name of ['m-Q4_0.gguf', 'a..b.gguf']) writeFileSync(join(root, 'u__r', name), 'x');
    const hostile = [
      { dir: '../../etc' },
      { dir: '.' },
      { dir: 'u__r/inner' },
      { repoId: '../..' },
      { filePath: '../m-Q4_0.gguf' },
      { files: ['../x.gguf'] },
      { projector: '..' },
    ].map((bad) => record({ projector: null, ...bad }));
    const good = record({ files: ['a..b.gguf'], filePath: 'x/a..b.gguf', projector: null });
    writeFileSync(file, JSON.stringify([...hostile, good]));
    expect(new ModelRegistry(file, root).records()).toEqual([good]);
  });

  it('knows a folder two old installs share by what it is, not how it is spelled', () => {
    const { file, root } = setup();
    const registry = new ModelRegistry(file, root);
    registry.add(record());
    registry.add(record({ id: 'm2', dir: 'U__R', files: ['M-Q4_0.gguf'] }));
    // One folder and one file on a disk that ignores case, as Macs' do unless formatted otherwise.
    if (!existsSync(join(root, 'U__R'))) return;
    registry.remove('m1');
    expect(existsSync(join(root, 'u__r', 'm-Q4_0.gguf'))).toBe(true);
    expect(registry.list()).toHaveLength(1);
  });

  it('deletes a file from a shared folder though another folder has one of the same name', () => {
    const { file, root } = setup();
    mkdirSync(join(root, 'a__b'));
    writeFileSync(join(root, 'a__b', 'm-Q4_0.gguf'), 'x');
    const registry = new ModelRegistry(file, root);
    registry.add(record({ id: 'other', repoId: 'a/b', dir: 'a__b', projector: null }));
    registry.add(record());
    registry.add(record({ id: 'm2', files: ['m-Q8_0.gguf'] }));
    registry.remove('m1');
    expect(existsSync(join(root, 'u__r', 'm-Q4_0.gguf'))).toBe(false);
    expect(existsSync(join(root, 'a__b', 'm-Q4_0.gguf'))).toBe(true);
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
