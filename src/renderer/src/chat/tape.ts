/** Sound as it was heard, by its place in samples since the start. Only what may still be wanted is kept. */
export class Tape {
  #pieces: Float32Array[] = [];
  #start = 0;
  #end = 0;

  /** The place of the next sample. */
  get end(): number {
    return this.#end;
  }

  push(samples: Float32Array): void {
    this.#pieces.push(samples);
    this.#end += samples.length;
  }

  /** Lets go of whatever lies wholly before `at`. */
  dropBefore(at: number): void {
    let first = this.#pieces[0];
    while (first && this.#start + first.length <= at) {
      this.#pieces.shift();
      this.#start += first.length;
      first = this.#pieces[0];
    }
  }

  cut(from: number, to: number): Float32Array {
    const samples = new Float32Array(to - from);
    let start = this.#start;
    for (const piece of this.#pieces) {
      const end = start + piece.length;
      if (end > from && start < to) {
        samples.set(piece.subarray(Math.max(0, from - start), to - start), Math.max(0, start - from));
      }
      start = end;
    }
    return samples;
  }
}
