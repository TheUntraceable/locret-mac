import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import type { Id, InstalledModel, ModelKind } from '../../shared/types';
import { writePrivateFile } from '../private-files';
import { type ProjectorInputs, readGgufSummary } from './gguf';

/** What main keeps per install; `InstalledModel` is the view the renderer gets. */
export interface ModelRecord {
  id: Id;
  kind: ModelKind;
  repoId: string;
  revision: string;
  /** Directory under the models root holding every file of this install. */
  dir: string;
  /** All shards in order; the first is what llama-server is given. */
  files: string[];
  projector: string | null;
  /** What the projector lets the model take; absent in entries written before audio, and then read from the file. */
  projectorInputs?: ProjectorInputs;
  sizeBytes: number;
  quantization: string | null;
  displayName: string;
  architecture: string | null;
  maxContextLength: number | null;
  reasoning: boolean;
  installedAt: number;
}

/**
 * Plain JSON by design: the installed list and model files are not secret. Entries whose files were
 * removed by hand are pruned when read, so a missing file never reaches the runtime.
 */
export class ModelRegistry {
  #records: ModelRecord[];
  readonly #listeners = new Set<(models: InstalledModel[]) => void>();

  constructor(
    private readonly file: string,
    readonly modelsRoot: string,
  ) {
    this.#records = load(file);
  }

  records(): ModelRecord[] {
    const before = JSON.stringify(this.#records);
    this.#records = this.#records.flatMap((record) => {
      if (!record.files.every((file) => existsSync(this.pathOf(record, file)))) return [];
      if (record.projector && !existsSync(this.pathOf(record, record.projector))) {
        const { projectorInputs: _, ...rest } = record;
        return [{ ...rest, projector: null }];
      }
      if (record.projector && !record.projectorInputs) {
        return [{ ...record, projectorInputs: readProjectorInputs(this.pathOf(record, record.projector)) }];
      }
      return [record];
    });
    if (JSON.stringify(this.#records) !== before) this.#save();
    return this.#records.map((record) => ({ ...record, files: [...record.files] }));
  }

  list(): InstalledModel[] {
    return this.records().map(toInstalled);
  }

  get(id: Id): ModelRecord | null {
    return this.records().find((record) => record.id === id) ?? null;
  }

  find(repoId: string, firstFile: string): ModelRecord | null {
    return this.records().find((record) => record.repoId === repoId && record.files[0] === firstFile) ?? null;
  }

  pathOf(record: ModelRecord, file: string): string {
    return join(this.modelsRoot, record.dir, file);
  }

  /** An install's folder with symlinks resolved, as the server's sandbox sees it: people move models to other disks. */
  folderOf(record: ModelRecord): string {
    const folder = join(this.modelsRoot, record.dir);
    return existsSync(folder) ? realpathSync(folder) : folder;
  }

  add(record: ModelRecord): void {
    this.#records = [...this.#records.filter((existing) => existing.id !== record.id), record];
    this.#save();
  }

  /** Removes the entry and its directory. */
  remove(id: Id): void {
    const record = this.#records.find((existing) => existing.id === id);
    if (!record) return;
    this.#records = this.#records.filter((existing) => existing.id !== id);
    this.#save();
    const dir = resolve(this.modelsRoot, record.dir);
    const inside = relative(this.modelsRoot, dir);
    if (inside && !inside.startsWith('..')) {
      const shared = this.#records.some((other) => resolve(this.modelsRoot, other.dir) === dir);
      if (shared) {
        for (const file of [...record.files, record.projector]) {
          if (file && !this.#records.some((other) => other.files.includes(file) || other.projector === file)) {
            rmSync(join(dir, file), { force: true });
          }
        }
      } else {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }

  onChange(listener: (models: InstalledModel[]) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #save(): void {
    writePrivateFile(this.file, `${JSON.stringify(this.#records, null, 2)}\n`);
    const models = this.#records.map(toInstalled);
    for (const listener of this.#listeners) listener(models);
  }
}

/** A projector whose header cannot be read is taken for a vision one, as every projector once was. */
export function readProjectorInputs(path: string): ProjectorInputs {
  try {
    const { isProjector, projectorInputs } = readGgufSummary(path);
    if (isProjector) return projectorInputs;
  } catch {}
  return { vision: true, audio: false };
}

export function seesImages(record: ModelRecord): boolean {
  return record.projector !== null && (record.projectorInputs?.vision ?? true);
}

export function hearsAudio(record: ModelRecord): boolean {
  return record.projector !== null && record.projectorInputs?.audio === true;
}

function toInstalled(record: ModelRecord): InstalledModel {
  return {
    id: record.id,
    kind: record.kind,
    repoId: record.repoId,
    fileName: record.files[0] ?? '',
    displayName: record.displayName,
    sizeBytes: record.sizeBytes,
    quantization: record.quantization,
    vision: seesImages(record),
    audio: hearsAudio(record),
    reasoning: record.reasoning,
    maxContextLength: record.maxContextLength,
    installedAt: record.installedAt,
  };
}

// A hand-edited or damaged file must not stop launch; unreadable entries are dropped.
function load(file: string): ModelRecord[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (entry): entry is ModelRecord =>
      typeof entry === 'object' &&
      entry !== null &&
      typeof entry.id === 'string' &&
      (entry.kind === 'chat' || entry.kind === 'embedding' || entry.kind === 'voice') &&
      typeof entry.repoId === 'string' &&
      typeof entry.dir === 'string' &&
      !entry.dir.includes('..') &&
      Array.isArray(entry.files) &&
      entry.files.length > 0 &&
      entry.files.every((file: unknown) => typeof file === 'string' && !file.includes('/') && !file.includes('..')) &&
      (entry.projector === null || (typeof entry.projector === 'string' && !entry.projector.includes('/'))),
  );
}
