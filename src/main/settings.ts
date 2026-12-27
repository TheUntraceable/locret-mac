import { readFileSync } from 'node:fs';
import {
  APPEARANCES,
  type Appearance,
  AUTO_LOCK_OPTIONS,
  PROJECT_LIMITS,
  type Settings,
  SPEECH_SPEEDS,
  type SpeechSpeed,
} from '../shared/types';
import { AppError } from './errors';
import { writePrivateFile } from './private-files';

export const DEFAULT_SETTINGS: Settings = {
  autoLockMinutes: 5,
  defaultModelId: null,
  recallEnabled: true,
  sidebarCollapsed: false,
  expandedProjects: [],
};

const VALIDATORS: { [K in keyof Settings]-?: (value: unknown) => value is Settings[K] } = {
  autoLockMinutes: (value): value is Settings['autoLockMinutes'] =>
    (AUTO_LOCK_OPTIONS as readonly unknown[]).includes(value),
  defaultModelId: (value): value is string | null => value === null || (typeof value === 'string' && value.length > 0),
  recallEnabled: (value): value is boolean => typeof value === 'boolean',
  sidebarCollapsed: (value): value is boolean => typeof value === 'boolean',
  expandedProjects: (value): value is string[] =>
    Array.isArray(value) &&
    value.length <= PROJECT_LIMITS.count &&
    value.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 100),
  appearance: (value): value is Appearance => (APPEARANCES as readonly unknown[]).includes(value),
  speakReplies: (value): value is boolean => typeof value === 'boolean',
  speechSpeed: (value): value is SpeechSpeed => (SPEECH_SPEEDS as readonly unknown[]).includes(value),
  voiceInterrupts: (value): value is boolean => typeof value === 'boolean',
  dynamicIsland: (value): value is boolean => typeof value === 'boolean',
};

/** Plain JSON, deliberately outside the vault: nothing stored here may describe chat content. */
export class SettingsStore {
  #settings: Settings;
  readonly #listeners = new Set<(settings: Settings) => void>();

  constructor(private readonly path: string) {
    this.#settings = load(path);
  }

  get(): Settings {
    return { ...this.#settings };
  }

  /** `patch` comes from the renderer, so it is validated key by key and rejected whole if any part is wrong. */
  update(patch: unknown): Settings {
    if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
      throw new AppError('invalid-request', 'Settings patch must be an object');
    }
    const next: Record<string, unknown> = { ...this.#settings };
    for (const [key, value] of Object.entries(patch)) {
      // `in` or a plain lookup would find what every object inherits, such as "constructor".
      if (!Object.hasOwn(VALIDATORS, key)) throw new AppError('invalid-request', `Unknown setting ${key}`);
      if (!VALIDATORS[key as keyof Settings](value)) throw new AppError('invalid-request', `Invalid value for ${key}`);
      next[key] = value;
    }
    this.#settings = next as unknown as Settings;
    writePrivateFile(this.path, `${JSON.stringify(this.#settings, null, 2)}\n`);
    for (const listener of this.#listeners) listener(this.get());
    return this.get();
  }

  onChange(listener: (settings: Settings) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}

// A missing or hand-damaged file falls back field by field to defaults rather than failing launch.
function load(path: string): Settings {
  let stored: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof parsed === 'object' && parsed !== null) stored = parsed as Record<string, unknown>;
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
  const settings: Record<string, unknown> = { ...DEFAULT_SETTINGS };
  for (const [key, valid] of Object.entries(VALIDATORS)) {
    if (Object.hasOwn(stored, key) && (valid as (value: unknown) => boolean)(stored[key])) settings[key] = stored[key];
  }
  return settings as unknown as Settings;
}
