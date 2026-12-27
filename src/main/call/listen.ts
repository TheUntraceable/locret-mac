/** Samples in one block of what the listening helper judges at a time: 32 ms at `AUDIO_FORMAT.sampleRate`. */
export const LISTEN_BLOCK_SAMPLES = 512;

/**
 * What a call needs of the listening helper (`locret-listen`); tests give it one that hears what they say it
 * hears. Sound is 16-bit little-endian mono at `AUDIO_FORMAT.sampleRate`, and none of it is kept by either side.
 */
export interface ListenProcess {
  /**
   * How likely each block is to be speech, 0 to 1, in order. `samples` is a whole number of blocks, and carries
   * on from the blocks before it.
   */
  hear(samples: Uint8Array): Promise<number[]>;
  /** How likely it is, 0 to 1, that whoever is heard at the end of `samples` has said all they meant to. */
  finished(samples: Uint8Array): Promise<number>;
  kill(): void;
  readonly dead: boolean;
}
