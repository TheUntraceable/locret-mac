import { afterEach, describe, expect, it } from 'vitest';
import { COMMIT, type FakeHf, ggufBytes, LOCAL_ONLY, startFakeHf } from '../test/fake-hf';
import {
  buildListing,
  classifyFit,
  groupGgufFiles,
  type HfCredentials,
  isAdapter,
  isDraftHead,
  isProjector,
  parseHfInput,
  parseQuantization,
  pickRecommended,
  projectorInputFor,
  resolveListing,
  shardPaths,
} from './hf';

const GB = 1e9;
const RAM_48 = 48 * 1024 ** 3;
const RAM_64 = 64 * 1024 ** 3;

describe('parseHfInput', () => {
  it.each([
    ['https://huggingface.co/ggml-org/Qwen3.5-0.8B-GGUF', 'ggml-org/Qwen3.5-0.8B-GGUF', 'main', null],
    ['https://huggingface.co/ggml-org/Qwen3.5-0.8B-GGUF/', 'ggml-org/Qwen3.5-0.8B-GGUF', 'main', null],
    ['huggingface.co/user/repo', 'user/repo', 'main', null],
    ['http://huggingface.co/user/repo', 'user/repo', 'main', null],
    ['https://hf.co/user/repo', 'user/repo', 'main', null],
    ['hf.co/user/repo', 'user/repo', 'main', null],
    ['https://www.huggingface.co/user/repo', 'user/repo', 'main', null],
    ['https://huggingface.co/models/user/repo', 'user/repo', 'main', null],
    ['  user/repo  ', 'user/repo', 'main', null],
    ['unsloth/Qwen3.6-35B-A3B-GGUF', 'unsloth/Qwen3.6-35B-A3B-GGUF', 'main', null],
    ['https://huggingface.co/user/repo/tree/dev', 'user/repo', 'dev', null],
    ['https://huggingface.co/user/repo/tree/main/sub', 'user/repo', 'main', null],
    ['https://huggingface.co/user/repo/blob/main/model-Q4_K_M.gguf', 'user/repo', 'main', 'model-Q4_K_M.gguf'],
    [
      'https://huggingface.co/user/repo/resolve/main/Q4/m-00001-of-00002.gguf?download=true',
      'user/repo',
      'main',
      'Q4/m-00001-of-00002.gguf',
    ],
    ['https://huggingface.co/user/repo#files', 'user/repo', 'main', null],
  ])('accepts %s', (input, repoId, revision, filePath) => {
    expect(parseHfInput(input)).toEqual({ repoId, revision, filePath });
  });

  it.each([
    '',
    'hello',
    'https://github.com/user/repo',
    'https://huggingface.co.evil.com/user/repo',
    'https://evilhuggingface.co/user/repo',
    'https://huggingface.co/user',
    'https://huggingface.co/datasets/user/data',
    'https://huggingface.co/spaces/user/app',
    'https://huggingface.co/user/repo/blob/main',
    'https://huggingface.co/user/repo/commits/main',
    'ftp://huggingface.co/user/repo',
    'user/repo/extra',
    '../etc/passwd',
    'user/re po',
    'a'.repeat(3000),
  ])('rejects %j', (input) => {
    expect(() => parseHfInput(input)).toThrow(expect.objectContaining({ code: 'invalid-request' }));
  });
});

describe('file names', () => {
  it.each([
    ['Qwen3.5-0.8B-Q4_0.gguf', 'Q4_0'],
    ['Qwen3.6-35B-A3B-UD-Q4_K_XL.gguf', 'UD-Q4_K_XL'],
    ['qwen2.5-7b-instruct-q4_k_m.gguf', 'Q4_K_M'],
    ['Meta-Llama-3.1-8B-Instruct.Q5_K_S.gguf', 'Q5_K_S'],
    ['Qwen3.6-35B-A3B-MXFP4_MOE.gguf', 'MXFP4_MOE'],
    ['model-IQ4_XS.gguf', 'IQ4_XS'],
    ['BF16/Qwen3.6-35B-A3B-BF16-00001-of-00002.gguf', 'BF16'],
    ['mmproj-F16.gguf', 'F16'],
    ['model-f32.gguf', 'F32'],
    ['model.gguf', null],
  ])('reads the quantisation of %s', (path, quant) => {
    expect(parseQuantization(path)).toBe(quant);
  });

  it('recognises projectors', () => {
    expect(isProjector('mmproj-F16.gguf')).toBe(true);
    expect(isProjector('sub/mmproj-Qwen3.5-0.8B-Q8_0.gguf')).toBe(true);
    expect(isProjector('Qwen3.5-0.8B-Q8_0.gguf')).toBe(false);
  });

  it.each([
    ['Qwen4-35B-A3B-abliterated-P3-LoRA-r2-F16.gguf', true],
    ['sub/lora-Q8_0.gguf', true],
    ['model_adapter.gguf', true],
    ['Llama-3-8B.Adapter.F16.gguf', true],
    ['Flora-7B-Q4_0.gguf', false],
    ['Loral-7B-Q4_0.gguf', false],
    ['Adapters-Q4_0.gguf', false],
    ['lora-models/m-Q4_0.gguf', false],
  ])('tells whether %s is an adapter', (path, adapter) => {
    expect(isAdapter(path)).toBe(adapter);
  });

  it('expands a first shard to the whole set', () => {
    expect(shardPaths('Q8/m-00001-of-00003.gguf', 3)).toEqual([
      'Q8/m-00001-of-00003.gguf',
      'Q8/m-00002-of-00003.gguf',
      'Q8/m-00003-of-00003.gguf',
    ]);
    expect(shardPaths('m-Q4_0.gguf', 1)).toEqual(['m-Q4_0.gguf']);
  });
});

describe('grouping', () => {
  it('folds complete splits into one entry with the summed size, drops incomplete ones and non-GGUF files', () => {
    const grouped = groupGgufFiles([
      { path: 'README.md', size: 1, sha256: null },
      { path: 'BF16/m-BF16-00002-of-00002.gguf', size: 20, sha256: null },
      { path: 'BF16/m-BF16-00001-of-00002.gguf', size: 50, sha256: null },
      { path: 'Q8/m-Q8_0-00001-of-00003.gguf', size: 10, sha256: null },
      { path: 'Q8/m-Q8_0-00003-of-00003.gguf', size: 10, sha256: null },
      { path: 'm-Q4_0.gguf', size: 7, sha256: null },
    ]);
    expect(grouped).toEqual([
      { path: 'BF16/m-BF16-00001-of-00002.gguf', sizeBytes: 70, shardCount: 2 },
      { path: 'm-Q4_0.gguf', sizeBytes: 7, shardCount: 1 },
    ]);
  });
});

describe('fit', () => {
  it('classifies by the memory a model needs against total RAM', () => {
    expect(classifyFit(10 * GB, RAM_48)).toBe('fits');
    expect(classifyFit(28 * GB, RAM_48)).toBe('tight');
    expect(classifyFit(36.9 * GB, RAM_48)).toBe('too-large');
    expect(classifyFit(10 * GB, 16 * 1024 ** 3)).toBe('too-large');
  });

  it('recommends the largest quantised file that leaves headroom, never 16-bit when a quant fits', () => {
    const files = [
      { path: 'm-Q4_K_M.gguf', sizeBytes: 22.1 * GB, shardCount: 1 },
      { path: 'm-IQ4_XS.gguf', sizeBytes: 17.7 * GB, shardCount: 1 },
      { path: 'm-Q8_0.gguf', sizeBytes: 36.9 * GB, shardCount: 1 },
      { path: 'm-BF16-00001-of-00002.gguf', sizeBytes: 69 * GB, shardCount: 2 },
    ];
    expect(pickRecommended(files, RAM_48)).toBe('m-Q4_K_M.gguf');
    const small = [
      { path: 'm-Q4_0.gguf', sizeBytes: 0.56 * GB, shardCount: 1 },
      { path: 'm-Q8_0.gguf', sizeBytes: 0.83 * GB, shardCount: 1 },
      { path: 'm-BF16.gguf', sizeBytes: 1.56 * GB, shardCount: 1 },
    ];
    expect(pickRecommended(small, RAM_48)).toBe('m-Q8_0.gguf');
    expect(pickRecommended([{ path: 'm-F16.gguf', sizeBytes: 2 * GB, shardCount: 1 }], RAM_48)).toBe('m-F16.gguf');
    expect(pickRecommended([{ path: 'm-Q4_0.gguf', sizeBytes: 40 * GB, shardCount: 1 }], RAM_48)).toBeNull();
  });

  it('builds a listing with projectors apart and exactly one recommended file', () => {
    const listing = buildListing(
      {
        repoId: 'u/r',
        commit: COMMIT,
        gated: false,
        files: [
          { path: 'm-Q4_0.gguf', size: 5e8, sha256: null },
          { path: 'm-Q8_0.gguf', size: 8e8, sha256: null },
          { path: 'mmproj-m-Q8_0.gguf', size: 1e8, sha256: null },
          { path: 'big/m-F32-00001-of-00002.gguf', size: 30e9, sha256: null },
          { path: 'big/m-F32-00002-of-00002.gguf', size: 30e9, sha256: null },
        ],
      },
      RAM_48,
    );
    expect(listing.revision).toBe(COMMIT);
    expect(listing.recommendedPath).toBe('m-Q8_0.gguf');
    expect(listing.files.map((f) => [f.path, f.fit, f.quantization, f.shardCount])).toEqual([
      ['big/m-F32-00001-of-00002.gguf', 'too-large', 'F32', 2],
      ['m-Q4_0.gguf', 'fits', 'Q4_0', 1],
      ['m-Q8_0.gguf', 'recommended', 'Q8_0', 1],
    ]);
    expect(listing.projectors.map((f) => f.path)).toEqual(['mmproj-m-Q8_0.gguf']);
  });

  it('leaves LoRA adapters out, so a small one is never recommended over a real quant', () => {
    const listing = buildListing(
      {
        repoId: 'SC117/Qwen4-35B-A3B-abliterated-UD-GGUF',
        commit: COMMIT,
        gated: false,
        files: [
          { path: 'UD-IQ2_XS/Qwen4-35B-A3B-abliterated-UD-IQ2_XS-00001-of-00002.gguf', size: 12.3e9, sha256: null },
          { path: 'UD-IQ2_XS/Qwen4-35B-A3B-abliterated-UD-IQ2_XS-00002-of-00002.gguf', size: 12.2e9, sha256: null },
          { path: 'Qwen4-35B-A3B-abliterated-P3-LoRA-r2-F16.gguf', size: 69e6, sha256: null },
          { path: 'mmproj-BF16.gguf', size: 9e8, sha256: null },
        ],
      },
      RAM_64,
    );
    expect(listing.files.map((f) => f.path)).toEqual([
      'UD-IQ2_XS/Qwen4-35B-A3B-abliterated-UD-IQ2_XS-00001-of-00002.gguf',
    ]);
    expect(listing.recommendedPath).toBe('UD-IQ2_XS/Qwen4-35B-A3B-abliterated-UD-IQ2_XS-00001-of-00002.gguf');
    expect(listing.files[0]?.quantization).toBe('UD-IQ2_XS');
    expect(listing.projectors.map((f) => f.path)).toEqual(['mmproj-BF16.gguf']);
  });
});

describe("a speech model's repo", () => {
  // ggml-org/Realtime1-Mini-Thinker-GGUF as Hugging Face lists it.
  const tree = {
    repoId: 'ggml-org/Realtime1-Mini-Thinker-GGUF',
    commit: COMMIT,
    gated: false,
    pipelineTag: 'audio-text-to-text',
    files: [
      { path: 'Realtime1-Mini-Thinker-BF16.gguf', size: 69_409_258_688, sha256: null },
      { path: 'Realtime1-Mini-Thinker-Q4_K_M.gguf', size: 20_556_053_376, sha256: null },
      { path: 'Realtime1-Mini-Thinker-Q8_0.gguf', size: 36_920_523_648, sha256: null },
      { path: 'mmproj-Realtime1-Mini-Thinker-BF16.gguf', size: 1_296_964_768, sha256: null },
      { path: 'mmproj-Realtime1-Mini-Thinker-Q8_0.gguf', size: 703_147_168, sha256: null },
      { path: 'mtp-Realtime1-Mini-Thinker-BF16.gguf', size: 3_768_167_104, sha256: null },
      { path: 'mtp-Realtime1-Mini-Thinker-Q4_0.gguf', size: 1_069_296_288, sha256: null },
      { path: 'mtp-Realtime1-Mini-Thinker-Q8_0.gguf', size: 2_008_033_952, sha256: null },
    ],
  };

  it('lists the models without the draft heads beside them, and says the projector is for audio', () => {
    const listing = buildListing(tree, RAM_48);
    expect(listing.files.map((f) => [f.path, f.fit])).toEqual([
      ['Realtime1-Mini-Thinker-BF16.gguf', 'too-large'],
      ['Realtime1-Mini-Thinker-Q4_K_M.gguf', 'recommended'],
      ['Realtime1-Mini-Thinker-Q8_0.gguf', 'too-large'],
    ]);
    expect(listing.projectors.map((f) => f.path)).toEqual([
      'mmproj-Realtime1-Mini-Thinker-BF16.gguf',
      'mmproj-Realtime1-Mini-Thinker-Q8_0.gguf',
    ]);
    expect(listing.projectorInput).toBe('audio');
  });

  it.each([
    ['mtp-Realtime1-Mini-Thinker-Q8_0.gguf', true],
    ['dir/model.mtp.Q4_0.gguf', true],
    ['Realtime1-Mini-Thinker-Q4_K_M.gguf', false],
    ['smtp-relay-Q4_0.gguf', false],
    ['mtpx-Q4_0.gguf', false],
  ])('%s is a draft head: %s', (path, head) => {
    expect(isDraftHead(path)).toBe(head);
  });

  it('reads what a projector is for from the task the repo is filed under', () => {
    expect(projectorInputFor('image-text-to-text')).toBe('vision');
    expect(projectorInputFor('video-text-to-text')).toBe('vision');
    expect(projectorInputFor('audio-text-to-text')).toBe('audio');
    expect(projectorInputFor('automatic-speech-recognition')).toBe('audio');
    expect(projectorInputFor('any-to-any')).toBeNull();
    expect(projectorInputFor('text-generation')).toBeNull();
    expect(projectorInputFor(null)).toBeNull();
    // Nothing to say about a repo with no projector, whatever it is filed under.
    const bare = buildListing({ ...tree, files: tree.files.filter((file) => !file.path.startsWith('mmproj')) }, RAM_48);
    expect(bare.projectorInput).toBeNull();
  });
});

describe('resolveListing against a local Hugging Face', () => {
  let hf: FakeHf | null = null;
  afterEach(async () => {
    await hf?.close();
    hf = null;
  });

  const model = ggufBytes({ 'general.architecture': 'llama' });

  it('lists a public repo and marks the file a /blob/ link pointed at', async () => {
    hf = await startFakeHf([
      {
        repoId: 'u/r',
        files: [
          { path: 'm-Q4_0.gguf', bytes: model },
          { path: 'm-Q8_0.gguf', bytes: model },
        ],
      },
    ]);
    const result = await resolveListing(`hf.co/u/r/blob/main/m-Q4_0.gguf`, LOCAL_ONLY, RAM_48, hf.origin);
    if (result.status !== 'found') throw new Error('not found');
    expect(result.listing.files).toHaveLength(2);
    expect(result.listing.linkedPath).toBe('m-Q4_0.gguf');
  });

  it('explains a missing or private repo, a bad revision and a repo without GGUF', async () => {
    hf = await startFakeHf([
      { repoId: 'u/safetensors', files: [{ path: 'model.safetensors', bytes: model }] },
      { repoId: 'u/r', files: [{ path: 'm-Q4_0.gguf', bytes: model }] },
    ]);
    const origin = hf.origin;
    await expect(resolveListing('u/missing', LOCAL_ONLY, RAM_48, origin)).rejects.toMatchObject({
      code: 'not-found',
      message: expect.stringMatching(/not found.*private/),
    });
    await expect(resolveListing('hf.co/u/r/tree/nope', LOCAL_ONLY, RAM_48, origin)).rejects.toMatchObject({
      code: 'not-found',
      message: expect.stringContaining('"nope"'),
    });
    await expect(resolveListing('u/safetensors', LOCAL_ONLY, RAM_48, origin)).rejects.toMatchObject({
      message: expect.stringContaining('-GGUF'),
    });
  });

  describe('gated repos', () => {
    const repos = [
      { repoId: 'u/open', files: [{ path: 'm-Q4_0.gguf', bytes: model }] },
      { repoId: 'u/gated', gated: 'manual' as const, granted: true, files: [{ path: 'm-Q4_0.gguf', bytes: model }] },
      { repoId: 'u/terms', gated: 'auto' as const, granted: false, files: [{ path: 'm-Q4_0.gguf', bytes: model }] },
    ];
    let cdn: FakeHf | null = null;
    afterEach(async () => {
      await cdn?.close();
      cdn = null;
    });

    async function start() {
      hf = await startFakeHf(repos);
      cdn = await startFakeHf(repos);
      hf.cdnOrigin = cdn.origin;
      hf.oauth.tokens.set('hf_oauth_secret', 'owner');
      const credentials: HfCredentials = { bearer: async () => 'hf_oauth_secret', rejected: async () => 'valid' };
      return { hf, cdn, credentials };
    }

    it('send ungated repos no token, even when signed in', async () => {
      const { hf, credentials } = await start();
      const result = await resolveListing('u/open', LOCAL_ONLY, RAM_48, hf.origin, credentials);
      expect(result.status).toBe('found');
      expect(hf.requests.length).toBeGreaterThan(0);
      expect(hf.requests.every((request) => request.authorization === undefined)).toBe(true);
    });

    it('list a gated repo the account was let into, with the token on huggingface.co only', async () => {
      const { hf, cdn, credentials } = await start();
      const result = await resolveListing('u/gated', LOCAL_ONLY, RAM_48, hf.origin, credentials);
      if (result.status !== 'found') throw new Error(`gated: ${result.access}`);
      expect(result.listing.files.map((f) => f.path)).toEqual(['m-Q4_0.gguf']);
      // The gated check itself goes without a token; the file list and the access probe carry it.
      expect(hf.requests.map((r) => [r.path, r.authorization])).toEqual([
        [`/api/models/u/gated/revision/main`, undefined],
        [`/api/models/u/gated/tree/${COMMIT}`, 'Bearer hf_oauth_secret'],
        [`/u/gated/resolve/${COMMIT}/m-Q4_0.gguf`, 'Bearer hf_oauth_secret'],
      ]);
      expect(cdn.requests.map((r) => [r.path, r.authorization])).toEqual([[`/cdn/u/gated/m-Q4_0.gguf`, undefined]]);
    });

    it('ask to sign in when signed out, and to accept the terms when the account was not let in', async () => {
      const { hf, credentials } = await start();
      const signedOut: HfCredentials = { bearer: async () => null, rejected: async () => 'signed-out' };
      expect(await resolveListing('u/gated', LOCAL_ONLY, RAM_48, hf.origin)).toEqual({
        status: 'gated',
        repoId: 'u/gated',
        access: 'sign-in',
      });
      expect(await resolveListing('u/gated', LOCAL_ONLY, RAM_48, hf.origin, signedOut)).toMatchObject({
        status: 'gated',
        access: 'sign-in',
      });
      expect(hf.requests.every((request) => request.authorization === undefined)).toBe(true);
      expect(await resolveListing('u/terms', LOCAL_ONLY, RAM_48, hf.origin, credentials)).toEqual({
        status: 'gated',
        repoId: 'u/terms',
        access: 'no-access',
      });
    });

    it('ask to sign in again when Hugging Face no longer accepts the token', async () => {
      const { hf } = await start();
      let rejected = 0;
      const expired: HfCredentials = {
        bearer: async () => 'hf_oauth_revoked',
        rejected: async () => {
          rejected++;
          return 'signed-out';
        },
      };
      expect(await resolveListing('u/gated', LOCAL_ONLY, RAM_48, hf.origin, expired)).toMatchObject({
        access: 'sign-in',
      });
      expect(rejected).toBe(1);
    });
  });

  it('says plainly when Hugging Face cannot be reached', async () => {
    hf = await startFakeHf([]);
    const origin = hf.origin;
    await hf.close();
    hf = null;
    await expect(resolveListing('u/r', LOCAL_ONLY, RAM_48, origin)).rejects.toMatchObject({
      code: 'unavailable',
      message: expect.stringContaining("Can't reach Hugging Face"),
    });
  });
});
