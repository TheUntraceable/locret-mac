import type { HfGgufFile, HfRepoListing, ModelFit } from '../../shared/types';
import { AppError } from '../errors';
import { type NetworkPolicy, openUrl, readJson } from './net';

export const HF_ORIGIN = 'https://huggingface.co';

export interface HfReference {
  repoId: string;
  revision: string;
  /** Set when the link pointed at one file. */
  filePath: string | null;
}

const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,94}[A-Za-z0-9])?$/;
const NOT_HF = 'That is not a Hugging Face model link. Paste a link like https://huggingface.co/user/model-GGUF.';

/**
 * Accepts https://huggingface.co/user/repo (optionally /tree/<rev>, /blob/<rev>/<file>, /resolve/<rev>/<file>),
 * the same on hf.co, without the scheme, or a bare user/repo.
 */
export function parseHfInput(input: string): HfReference {
  const text = input.trim();
  if (text.length === 0 || text.length > 2048) throw new AppError('invalid-request', NOT_HF);

  let segments: string[];
  if (/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(text)) {
    segments = text.split('/');
  } else {
    let url: URL;
    try {
      url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`);
    } catch {
      throw new AppError('invalid-request', NOT_HF);
    }
    const host = url.hostname.toLowerCase();
    if (
      !['huggingface.co', 'www.huggingface.co', 'hf.co'].includes(host) ||
      !['https:', 'http:'].includes(url.protocol)
    ) {
      throw new AppError('invalid-request', NOT_HF);
    }
    segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (['datasets', 'spaces', 'collections', 'docs', 'papers', 'organizations'].includes(segments[0] ?? '')) {
      throw new AppError('invalid-request', 'That link is not a model repository. Paste the link to a model page.');
    }
    if (segments[0] === 'models') segments = segments.slice(1);
  }

  const [owner, repo, mode, revision, ...rest] = segments;
  if (!owner || !repo || !NAME.test(owner) || !NAME.test(repo)) throw new AppError('invalid-request', NOT_HF);
  const repoId = `${owner}/${repo}`;
  if (mode === undefined) return { repoId, revision: 'main', filePath: null };
  if (!revision || !['tree', 'blob', 'resolve'].includes(mode)) throw new AppError('invalid-request', NOT_HF);
  const filePath = rest.length > 0 ? rest.join('/') : null;
  if (mode === 'tree') return { repoId, revision, filePath: null };
  if (!filePath) throw new AppError('invalid-request', NOT_HF);
  return { repoId, revision, filePath };
}

export function isRepoId(value: string): boolean {
  const [owner, repo, ...rest] = value.split('/');
  return rest.length === 0 && owner !== undefined && repo !== undefined && NAME.test(owner) && NAME.test(repo);
}

export interface HfTreeFile {
  path: string;
  size: number;
  /** SHA-256 Hugging Face publishes for LFS files; null for small non-LFS files. */
  sha256: string | null;
}

export interface HfRepoTree {
  repoId: string;
  /** Commit hash the revision resolved to; downloads use it so a later push cannot change the bytes. */
  commit: string;
  files: HfTreeFile[];
}

export function quoteRepo(repoId: string): string {
  return repoId.split('/').map(encodeURIComponent).join('/');
}

export async function fetchRepoTree(repoId: string, revision: string, policy: NetworkPolicy, origin = HF_ORIGIN) {
  const info = await getJson(
    `${origin}/api/models/${quoteRepo(repoId)}/revision/${encodeURIComponent(revision)}`,
    policy,
    {
      repoId,
      revision,
    },
  );
  const record = info as { sha?: unknown; gated?: unknown; disabled?: unknown };
  if (record.gated && record.gated !== false) {
    throw new AppError(
      'unavailable',
      `${repoId} is gated: Hugging Face only lets signed-in accounts that accepted its terms download it. Locret cannot download gated models yet; look for an ungated GGUF copy.`,
    );
  }
  if (record.disabled === true) throw new AppError('unavailable', `${repoId} has been disabled on Hugging Face`);
  if (typeof record.sha !== 'string' || !/^[0-9a-f]{40}$/.test(record.sha)) {
    throw new AppError('unavailable', 'Hugging Face sent a reply Locret could not read');
  }
  const commit = record.sha;

  const files: HfTreeFile[] = [];
  let next: string | null = `${origin}/api/models/${quoteRepo(repoId)}/tree/${commit}?recursive=true`;
  for (let page = 0; next && page < 50; page++) {
    const response = await openUrl(next, { policy });
    if (response.statusCode !== 200) {
      response.resume();
      throw statusError(response.statusCode ?? 0, { repoId, revision });
    }
    next = nextLink(typeof response.headers.link === 'string' ? response.headers.link : undefined);
    const entries = await readJson(response);
    if (!Array.isArray(entries)) throw new AppError('unavailable', 'Hugging Face sent a reply Locret could not read');
    for (const entry of entries as Record<string, unknown>[]) {
      if (entry.type !== 'file' || typeof entry.path !== 'string' || typeof entry.size !== 'number') continue;
      const lfs = entry.lfs as { oid?: unknown; size?: unknown } | undefined;
      const sha256 = typeof lfs?.oid === 'string' && /^[0-9a-f]{64}$/.test(lfs.oid) ? lfs.oid : null;
      files.push({ path: entry.path, size: typeof lfs?.size === 'number' ? lfs.size : entry.size, sha256 });
    }
  }
  return { repoId, commit, files } satisfies HfRepoTree;
}

async function getJson(url: string, policy: NetworkPolicy, ref: { repoId: string; revision: string }) {
  const response = await openUrl(url, { policy });
  if (response.statusCode !== 200) {
    response.resume();
    throw statusError(response.statusCode ?? 0, ref);
  }
  return readJson(response);
}

function statusError(status: number, ref: { repoId: string; revision: string }): AppError {
  // Hugging Face answers 401 both for repos that do not exist and for private ones, so they read the same.
  if (status === 401 || status === 403) {
    return new AppError(
      'not-found',
      `${ref.repoId} was not found on Hugging Face, or it is private. Locret can only download public models.`,
    );
  }
  if (status === 404) return new AppError('not-found', `${ref.repoId} has no revision called "${ref.revision}"`);
  if (status === 429)
    return new AppError('unavailable', 'Hugging Face is rate limiting requests. Try again in a minute.');
  return new AppError('unavailable', `Hugging Face answered with an error (${status}). Try again later.`);
}

function nextLink(header: string | undefined): string | null {
  const match = header?.match(/<([^>]+)>;\s*rel="next"/);
  return match?.[1] ?? null;
}

// Splits: name-00001-of-00003.gguf. llama.cpp loads the rest from the first shard's name.
const SHARD = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i;
const QUANT = /^(I?Q\d+(?:_[A-Z0-9]+)*|BF16|F16|FP16|F32|FP32|MXFP4(?:_MOE)?|TQ\d_\d)$/i;
const UNQUANTISED = new Set(['BF16', 'F16', 'FP16', 'F32', 'FP32']);

export function parseQuantization(path: string): string | null {
  const name = (path.split('/').pop() ?? path).replace(SHARD, '$1').replace(/\.gguf$/i, '');
  const parts = name.split(/[-.]/);
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i] ?? '';
    if (QUANT.test(part)) {
      const quant = part.toUpperCase();
      return parts[i - 1]?.toUpperCase() === 'UD' ? `UD-${quant}` : quant;
    }
  }
  return null;
}

export function isProjector(path: string): boolean {
  return /mmproj/i.test(path.split('/').pop() ?? path);
}

export function shardPaths(firstShard: string, count: number): string[] {
  const match = firstShard.match(SHARD);
  if (!match || count <= 1) return [firstShard];
  const total = String(count).padStart(5, '0');
  return Array.from({ length: count }, (_, i) => `${match[1]}-${String(i + 1).padStart(5, '0')}-of-${total}.gguf`);
}

interface GroupedFile {
  path: string;
  sizeBytes: number;
  shardCount: number;
}

/** One entry per model file; split models become their first shard, and incomplete splits are dropped. */
export function groupGgufFiles(files: HfTreeFile[]): GroupedFile[] {
  const singles: GroupedFile[] = [];
  const splits = new Map<string, { total: number; shards: Map<number, HfTreeFile> }>();
  for (const file of files) {
    if (!/\.gguf$/i.test(file.path)) continue;
    const match = file.path.match(SHARD);
    if (!match) {
      singles.push({ path: file.path, sizeBytes: file.size, shardCount: 1 });
      continue;
    }
    const key = `${match[1]}|${match[3]}`;
    const group = splits.get(key) ?? { total: Number(match[3]), shards: new Map() };
    group.shards.set(Number(match[2]), file);
    splits.set(key, group);
  }
  for (const group of splits.values()) {
    const first = group.shards.get(1);
    if (!first || group.shards.size !== group.total) continue;
    let size = 0;
    for (const shard of group.shards.values()) size += shard.size;
    singles.push({ path: first.path, sizeBytes: size, shardCount: group.total });
  }
  return singles.sort((a, b) => a.path.localeCompare(b.path));
}

const GIB = 1024 ** 3;

/**
 * Memory a model needs while running: its weights, plus about a fifth again for the KV cache at the
 * default context and compute buffers, plus a fixed allowance for the runtime and a projector.
 */
export function memoryNeeded(sizeBytes: number): number {
  return sizeBytes * 1.2 + GIB;
}

// Metal lets the GPU wire about three quarters of RAM on this class of Mac (measured: 78% of 48 GB), so a
// model needing more than that cannot run on the GPU at all. Under 55% leaves the rest of macOS and a
// browser's worth of apps comfortable; between 65% and 75% it runs but squeezes everything else.
export const FIT_THRESHOLDS = { comfortable: 0.55, fits: 0.65, possible: 0.75 } as const;

export function classifyFit(sizeBytes: number, totalMemoryBytes: number): Exclude<ModelFit, 'recommended'> {
  const share = memoryNeeded(sizeBytes) / totalMemoryBytes;
  if (share > FIT_THRESHOLDS.possible) return 'too-large';
  if (share > FIT_THRESHOLDS.fits) return 'tight';
  return 'fits';
}

/**
 * The best quality that runs comfortably: within one repo a bigger file of the same model is a
 * higher-precision quantisation, so this is the largest quantised file under the comfortable share.
 * 16/32-bit files are only picked when nothing quantised qualifies: past 8 bits the quality gain is
 * negligible while size and speed cost double.
 */
export function pickRecommended(files: GroupedFile[], totalMemoryBytes: number): string | null {
  const comfortable = files.filter(
    (file) => memoryNeeded(file.sizeBytes) / totalMemoryBytes <= FIT_THRESHOLDS.comfortable,
  );
  const quantised = comfortable.filter((file) => !UNQUANTISED.has(parseQuantization(file.path) ?? ''));
  const pool = quantised.length > 0 ? quantised : comfortable;
  const best = pool.reduce<GroupedFile | null>(
    (top, file) => (!top || file.sizeBytes > top.sizeBytes ? file : top),
    null,
  );
  return best?.path ?? null;
}

export function buildListing(tree: HfRepoTree, totalMemoryBytes: number): HfRepoListing {
  const grouped = groupGgufFiles(tree.files);
  const models = grouped.filter((file) => !isProjector(file.path));
  const projectors = grouped.filter((file) => isProjector(file.path));
  if (models.length === 0) {
    throw new AppError(
      'not-found',
      `${tree.repoId} has no GGUF model files. Locret runs models in GGUF format; look for a version of this model whose name ends in "-GGUF".`,
    );
  }
  const recommendedPath = pickRecommended(models, totalMemoryBytes);
  const describe = (file: GroupedFile): HfGgufFile => ({
    path: file.path,
    sizeBytes: file.sizeBytes,
    quantization: parseQuantization(file.path),
    shardCount: file.shardCount,
    fit: file.path === recommendedPath ? 'recommended' : classifyFit(file.sizeBytes, totalMemoryBytes),
  });
  return {
    repoId: tree.repoId,
    revision: tree.commit,
    files: models.map(describe),
    projectors: projectors.map(describe),
    recommendedPath,
  };
}

export async function resolveListing(
  input: string,
  policy: NetworkPolicy,
  totalMemoryBytes: number,
  origin = HF_ORIGIN,
): Promise<HfRepoListing> {
  const ref = parseHfInput(input);
  const tree = await fetchRepoTree(ref.repoId, ref.revision, policy, origin);
  const listing = buildListing(tree, totalMemoryBytes);
  const linked = ref.filePath
    ? [...listing.files, ...listing.projectors].find((file) =>
        shardPaths(file.path, file.shardCount).includes(ref.filePath ?? ''),
      )
    : undefined;
  return { ...listing, linkedPath: linked?.path ?? null };
}
