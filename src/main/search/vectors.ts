/**
 * EmbeddingGemma is trained Matryoshka-style, so its first 256 dimensions, renormalised, are an embedding
 * of their own. Measured on chat-like text with the real model, 256 separated related from unrelated
 * snippets as well as 768 did (see search-index.ts) at a third of the memory: 1 KB per chunk.
 */
export const VECTOR_DIMENSIONS = 256;

export function truncate(vector: Float32Array, dimensions = VECTOR_DIMENSIONS): Float32Array {
  const out = vector.slice(0, dimensions);
  let norm = 0;
  for (const value of out) norm += value * value;
  norm = Math.sqrt(norm);
  if (norm > 0) for (let index = 0; index < out.length; index++) out[index] = (out[index] ?? 0) / norm;
  return out;
}

export interface VectorHit {
  chunkId: number;
  messageSeq: number;
  score: number;
}

/**
 * Every chunk vector in one flat array, searched by brute force. Unit vectors, so the dot product is the
 * cosine. At 100,000 chunks (years of daily use) that is 100 MB (up to a third more while the array has room
 * to grow) and measured 14 ms a query on Apple silicon.
 * Decrypted-derived data: cleared on lock.
 */
export class VectorStore {
  #data = new Float32Array(0);
  #chunkIds = new Float64Array(0);
  #messageSeqs = new Float64Array(0);
  #size = 0;
  readonly #slots = new Map<number, number>();

  get size(): number {
    return this.#size;
  }

  has(chunkId: number): boolean {
    return this.#slots.has(chunkId);
  }

  add(chunkId: number, messageSeq: number, vector: Float32Array): void {
    if (vector.length !== VECTOR_DIMENSIONS) throw new Error('Vector has the wrong number of dimensions');
    let slot = this.#slots.get(chunkId);
    if (slot === undefined) {
      if (this.#size === this.#chunkIds.length) this.#grow();
      slot = this.#size++;
      this.#slots.set(chunkId, slot);
    }
    this.#data.set(vector, slot * VECTOR_DIMENSIONS);
    this.#chunkIds[slot] = chunkId;
    this.#messageSeqs[slot] = messageSeq;
  }

  /** The last slot moves into the freed one. */
  remove(chunkId: number): void {
    const slot = this.#slots.get(chunkId);
    if (slot === undefined) return;
    this.#slots.delete(chunkId);
    const last = --this.#size;
    if (slot !== last) {
      this.#data.copyWithin(slot * VECTOR_DIMENSIONS, last * VECTOR_DIMENSIONS, (last + 1) * VECTOR_DIMENSIONS);
      const movedId = this.#chunkIds[last] ?? 0;
      this.#chunkIds[slot] = movedId;
      this.#messageSeqs[slot] = this.#messageSeqs[last] ?? 0;
      this.#slots.set(movedId, slot);
    }
    this.#data.fill(0, last * VECTOR_DIMENSIONS, (last + 1) * VECTOR_DIMENSIONS);
  }

  /**
   * The best `limit` chunks by cosine, among those `include` accepts, and the mean score over all of
   * them: how similar the query is to everything, which a relevant hit must clearly beat.
   */
  search(
    query: Float32Array,
    limit: number,
    include: (messageSeq: number, chunkId: number) => boolean = () => true,
  ): { hits: VectorHit[]; mean: number } {
    const data = this.#data;
    const hits: VectorHit[] = [];
    let total = 0;
    let counted = 0;
    let floor = Number.NEGATIVE_INFINITY;
    for (let slot = 0; slot < this.#size; slot++) {
      const messageSeq = this.#messageSeqs[slot] ?? 0;
      const chunkId = this.#chunkIds[slot] ?? 0;
      if (!include(messageSeq, chunkId)) continue;
      let score = 0;
      const base = slot * VECTOR_DIMENSIONS;
      for (let index = 0; index < VECTOR_DIMENSIONS; index++) score += (query[index] ?? 0) * (data[base + index] ?? 0);
      total += score;
      counted++;
      if (hits.length < limit || score > floor) {
        hits.push({ chunkId, messageSeq, score });
        if (hits.length > limit * 2) {
          hits.sort((a, b) => b.score - a.score);
          hits.length = limit;
          floor = hits[limit - 1]?.score ?? floor;
        }
      }
    }
    hits.sort((a, b) => b.score - a.score);
    hits.length = Math.min(hits.length, limit);
    return { hits, mean: counted > 0 ? total / counted : 0 };
  }

  /** Zeroes and drops everything. */
  clear(): void {
    this.#data.fill(0);
    this.#data = new Float32Array(0);
    this.#chunkIds = new Float64Array(0);
    this.#messageSeqs = new Float64Array(0);
    this.#slots.clear();
    this.#size = 0;
  }

  #grow(): void {
    const capacity = Math.max(1024, this.#chunkIds.length * 2);
    const data = new Float32Array(capacity * VECTOR_DIMENSIONS);
    data.set(this.#data);
    this.#data.fill(0);
    this.#data = data;
    const chunkIds = new Float64Array(capacity);
    chunkIds.set(this.#chunkIds);
    this.#chunkIds = chunkIds;
    const messageSeqs = new Float64Array(capacity);
    messageSeqs.set(this.#messageSeqs);
    this.#messageSeqs = messageSeqs;
  }
}
