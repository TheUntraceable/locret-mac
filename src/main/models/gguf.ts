import { closeSync, openSync, readSync } from 'node:fs';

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
const MAX_STRING = 16 * 1024 * 1024;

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
    if (this.#end - this.#position < bytes) throw new Error('GGUF header is truncated');
  }

  #view(bytes: number): number {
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
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('GGUF value out of range');
    return Number(value);
  }

  string(): string {
    const length = this.u64();
    if (length > MAX_STRING) throw new Error('GGUF string too long');
    const offset = this.#view(length);
    return this.#buffer.toString('utf8', offset, offset + length);
  }

  skip(bytes: number): void {
    const buffered = this.#end - this.#position;
    this.#position += bytes;
    if (bytes > buffered) {
      this.#start = this.#position;
      this.#end = this.#position;
    }
  }

  scalar(type: T): unknown {
    const size = FIXED_SIZE[type];
    if (size === undefined) throw new Error(`Unknown GGUF type ${type}`);
    const offset = this.#view(size);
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

  /** Arrays (the tokenizer's vocabulary) are skipped, never materialised. */
  value(type: T): unknown {
    if (type === T.STRING) return this.string();
    if (type !== T.ARRAY) return this.scalar(type);
    const itemType = this.u32() as T;
    const count = this.u64();
    if (itemType === T.STRING) {
      for (let i = 0; i < count; i++) this.skip(this.u64());
    } else if (itemType === T.ARRAY) {
      throw new Error('Nested GGUF arrays are not supported');
    } else {
      const size = FIXED_SIZE[itemType];
      if (size === undefined) throw new Error(`Unknown GGUF type ${itemType}`);
      this.skip(size * count);
    }
    return undefined;
  }
}

/** Reads only the metadata block at the start of a GGUF file; the weights are never touched. */
export function readGgufSummary(path: string): GgufSummary {
  const fd = openSync(path, 'r');
  try {
    const reader = new Reader(fd);
    if (reader.u32() !== MAGIC) throw new Error('Not a GGUF file');
    const version = reader.u32();
    if (version < 2 || version > 3) throw new Error(`Unsupported GGUF version ${version}`);
    reader.u64();
    const kvCount = reader.u64();
    const kv = new Map<string, unknown>();
    for (let i = 0; i < kvCount; i++) {
      const key = reader.string();
      const value = reader.value(reader.u32() as T);
      if (value !== undefined) kv.set(key, value);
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
