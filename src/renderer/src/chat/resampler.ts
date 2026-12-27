const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

/** Zero crossings of the sinc kept on each side of its centre: enough that what is folded back is not heard. */
const CROSSINGS = 16;
/** How much of the band both rates share is kept; the rest is where the filter falls off. */
const PASSBAND = 0.92;

/**
 * Changes the rate of sound that arrives a piece at a time, with a windowed sinc filter that carries over from one
 * piece to the next. What comes out runs a couple of milliseconds behind what goes in.
 */
export class Resampler {
  readonly #up: number;
  readonly #down: number;
  readonly #reach: number;
  /** One filter for each place an output sample can fall between two input samples. */
  readonly #filters: Float32Array[];
  #input: Float32Array;
  /** The next output sample's place in `#input`, in steps of 1/`#up` of a sample. */
  #at: number;

  constructor(
    readonly from: number,
    to: number,
  ) {
    const common = gcd(from, to);
    this.#up = to / common;
    this.#down = from / common;
    const cutoff = Math.min(1, to / from) * PASSBAND;
    const reach = Math.ceil(CROSSINGS / cutoff);
    this.#reach = reach;
    this.#filters = Array.from({ length: this.#up }, (_, phase) => {
      const filter = new Float32Array(2 * reach).map((_, tap) => {
        const distance = tap - reach + 1 - phase / this.#up;
        const x = Math.PI * distance * cutoff;
        const window = Math.cos((Math.PI * distance) / (2 * reach)) ** 2;
        return (x === 0 ? 1 : Math.sin(x) / x) * window;
      });
      // Each adds up to one, or a steady level would ripple.
      const sum = filter.reduce((total, weight) => total + weight, 0);
      return filter.map((weight) => weight / sum);
    });
    this.#input = new Float32Array(reach);
    this.#at = reach * this.#up;
  }

  push(samples: Float32Array): Float32Array<ArrayBuffer> {
    const input = new Float32Array(this.#input.length + samples.length);
    input.set(this.#input);
    input.set(samples, this.#input.length);
    const end = (input.length - this.#reach) * this.#up;
    const output = new Float32Array(Math.max(0, Math.ceil((end - this.#at) / this.#down)));
    for (let index = 0; index < output.length; index++) {
      const filter = this.#filters[this.#at % this.#up] as Float32Array;
      const first = Math.floor(this.#at / this.#up) - this.#reach + 1;
      let sum = 0;
      for (let tap = 0; tap < filter.length; tap++) sum += (filter[tap] ?? 0) * (input[first + tap] ?? 0);
      output[index] = sum;
      this.#at += this.#down;
    }
    const spent = Math.max(0, Math.floor(this.#at / this.#up) - this.#reach);
    this.#input = input.slice(spent);
    this.#at -= spent * this.#up;
    return output;
  }
}
