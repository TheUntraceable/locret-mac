import { closeSync, openSync, readSync } from 'node:fs';
import { AppError } from '../errors';

export interface GgufSummary {
  name: string | null;
  architecture: string | null;
  contextLength: number | null;
  /** A pooling type other than none means the model produces embeddings, not chat. */
  isEmbedding: boolean;
  isProjector: boolean;
  /** What a projector encodes for its model; both false for anything else. */
  projectorInputs: ProjectorInputs;
  /** A LoRA or other adapter: weights that only apply on top of a base model. */
  isAdapter: boolean;
  chatTemplate: string | null;
}

export interface ProjectorInputs {
  vision: boolean;
  audio: boolean;
}

const MAGIC = 0x46554747; // "GGUF" little-endian
// The header is read in the main process, so a crafted one must not take long or much memory. Real ones have under
// a hundred keys, templates under 200 KB, and in the largest vocabularies a few hundred thousand tokens and as many
// merges: tens of megabytes in all.
const MAX_HEADER = 256 * 1024 * 1024;
const MAX_KEYS = 4096;
const MAX_ARRAY_STRINGS = 8_000_000;

/** The strings the summary is made from, with the longest worth keeping. */
const TEXTS = new Map([
  ['general.architecture', 256],
  ['general.name', 1024],
  ['general.type', 256],
  ['tokenizer.chat_template', 4 * 1024 * 1024],
]);
/** Its numbers and flags; the architecture stands before the first two. */
const SCALARS = /\.(?:context_length|pooling_type)$|^clip\.has_(?:vision|audio)_encoder$/;
const MAX_KEY = 512;

const damaged = (message: string) => new AppError('corrupt', message);

enum T {
  U8 = 0,
  I8 = 1,
  U16 = 2,
  I16 = 3,
  U32 = 4,
  I32 = 5,
  F32 = 6,
  BOOL = 7,
  STRING = 8,
  ARRAY = 9,
  U64 = 10,
  I64 = 11,
  F64 = 12,
}

const FIXED_SIZE: Partial<Record<T, number>> = {
  [T.U8]: 1,
  [T.I8]: 1,
  [T.BOOL]: 1,
  [T.U16]: 2,
  [T.I16]: 2,
  [T.U32]: 4,
  [T.I32]: 4,
  [T.F32]: 4,
  [T.U64]: 8,
  [T.I64]: 8,
  [T.F64]: 8,
};

class Reader {
  #buffer = Buffer.alloc(1024 * 1024);
  #start = 0;
  #end = 0;
  #position = 0;
  #arrayStrings = 0;

  constructor(private readonly fd: number) {}

  #ensure(bytes: number): void {
    if (this.#end - this.#position >= bytes) return;
    const keep = this.#end - this.#position;
    if (bytes > this.#buffer.length) {
      const bigger = Buffer.alloc(Math.max(bytes, this.#buffer.length * 2));
      this.#buffer.copy(bigger, 0, this.#position - this.#start, this.#end - this.#start);
      this.#buffer = bigger;
    } else {
      this.#buffer.copy(this.#buffer, 0, this.#position - this.#start, this.#end - this.#start);
    }
    this.#start = this.#position;
    const read = readSync(this.fd, this.#buffer, keep, this.#buffer.length - keep, this.#start + keep);
    this.#end = this.#start + keep + read;
    if (this.#end - this.#position < bytes) throw damaged('GGUF header is truncated');
  }

  #limit(bytes: number): void {
    if (this.#position + bytes > MAX_HEADER) throw damaged('GGUF header is too large');
  }

  #view(bytes: number): number {
    this.#limit(bytes);
    this.#ensure(bytes);
    const offset = this.#position - this.#start;
    this.#position += bytes;
    return offset;
  }

  u32(): number {
    return this.#buffer.readUInt32LE(this.#view(4));
  }

  u64(): number {
    const value = this.#buffer.readBigUInt64LE(this.#view(8));
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw damaged('GGUF value out of range');
    return Number(value);
  }

  /** Null for one longer than `max`, which is passed over unread. */
  string(max: number): string | null {
    const length = this.u64();
    if (length > max) {
      this.skip(length);
      return null;
    }
    const offset = this.#view(length);
    return this.#buffer.toString('utf8', offset, offset + length);
  }

  skip(bytes: number): void {
    this.#limit(bytes);
    const buffered = this.#end - this.#position;
    this.#position += bytes;
    if (bytes > buffered) {
      this.#start = this.#position;
      this.#end = this.#position;
    }
  }

  scalar(type: T): unknown {
    const offset = this.#view(sizeOf(type));
    const b = this.#buffer;
    switch (type) {
      case T.U8:
        return b.readUInt8(offset);
      case T.I8:
        return b.readInt8(offset);
      case T.BOOL:
        return b.readUInt8(offset) !== 0;
      case T.U16:
        return b.readUInt16LE(offset);
      case T.I16:
        return b.readInt16LE(offset);
      case T.U32:
        return b.readUInt32LE(offset);
      case T.I32:
        return b.readInt32LE(offset);
      case T.F32:
        return b.readFloatLE(offset);
      case T.U64:
        return Number(b.readBigUInt64LE(offset));
      case T.I64:
        return Number(b.readBigInt64LE(offset));
      default:
        return b.readDoubleLE(offset);
    }
  }

  /** Arrays (the tokenizer's vocabulary) and values nobody asks for are passed over, never materialised. */
  skipValue(type: T): void {
    if (type === T.STRING) {
      this.skip(this.u64());
    } else if (type !== T.ARRAY) {
      this.skip(sizeOf(type));
    } else {
      const itemType = this.u32() as T;
      const count = this.u64();
      if (itemType === T.ARRAY) throw damaged('Nested GGUF arrays are not supported');
      if (itemType !== T.STRING) {
        this.skip(sizeOf(itemType) * count);
        return;
      }
      this.#arrayStrings += count;
      if (this.#arrayStrings > MAX_ARRAY_STRINGS) throw damaged('GGUF header is too large');
      for (let i = 0; i < count; i++) this.skip(this.u64());
    }
  }
}

function sizeOf(type: T): number {
  const size = FIXED_SIZE[type];
  if (size === undefined) throw damaged(`Unknown GGUF type ${type}`);
  return size;
}

/** Reads only the metadata block at the start of a GGUF file; the weights are never touched. */
export function readGgufSummary(path: string): GgufSummary {
  const fd = openSync(path, 'r');
  try {
    const reader = new Reader(fd);
    if (reader.u32() !== MAGIC) throw damaged('Not a GGUF file');
    const version = reader.u32();
    if (version < 2 || version > 3) throw damaged(`Unsupported GGUF version ${version}`);
    reader.u64();
    const kvCount = reader.u64();
    if (kvCount > MAX_KEYS) throw damaged('GGUF header has too many keys');
    const kv = new Map<string, unknown>();
    for (let i = 0; i < kvCount; i++) {
      const key = reader.string(MAX_KEY) ?? '';
      const type = reader.u32() as T;
      const longest = TEXTS.get(key);
      if (type === T.STRING && longest !== undefined) kv.set(key, reader.string(longest));
      else if (type !== T.STRING && type !== T.ARRAY && SCALARS.test(key)) kv.set(key, reader.scalar(type));
      else reader.skipValue(type);
    }
    const text = (key: string) => (typeof kv.get(key) === 'string' ? (kv.get(key) as string) : null);
    const architecture = text('general.architecture');
    const contextLength = architecture ? kv.get(`${architecture}.context_length`) : undefined;
    const pooling = architecture ? kv.get(`${architecture}.pooling_type`) : undefined;
    const isProjector = architecture === 'clip' || text('general.type') === 'mmproj';
    const flag = (key: string) => (kv.has(key) ? Boolean(kv.get(key)) : undefined);
    return {
      name: text('general.name'),
      architecture,
      contextLength: typeof contextLength === 'number' && contextLength > 0 ? contextLength : null,
      isEmbedding: typeof pooling === 'number' && pooling > 0,
      isProjector,
      // Projectors from before audio existed say neither, and are for images.
      projectorInputs: {
        vision: isProjector && (flag('clip.has_vision_encoder') ?? !flag('clip.has_audio_encoder')),
        audio: isProjector && flag('clip.has_audio_encoder') === true,
      },
      isAdapter: text('general.type') === 'adapter',
      chatTemplate: text('tokenizer.chat_template'),
    };
  } finally {
    closeSync(fd);
  }
}

// Templates that can think mention it: Qwen/DeepSeek <think>, enable_thinking switches, reasoning_content
// fields, gpt-oss's analysis channel.
const REASONING = /<think>|<\|think\|>|enable_thinking|reasoning_content|<seed:think>|<\|channel\|>analysis|thinking/;

export function templateSupportsReasoning(template: string | null): boolean {
  return template !== null && REASONING.test(template);
}
