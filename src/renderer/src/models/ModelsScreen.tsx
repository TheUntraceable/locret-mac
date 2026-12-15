import { Radio } from '@base-ui/react/radio';
import { RadioGroup } from '@base-ui/react/radio-group';
import { AudioLines, Brain, Check, Ellipsis, Eye, Pause, Play, RotateCcw, Trash2, X } from 'lucide-react';
import { type FormEvent, type ReactNode, useEffect, useState } from 'react';
import {
  DEFAULT_EMBEDDING_MODEL,
  type Download,
  type HfGgufFile,
  type HfRepoListing,
  type HfResolveResult,
  type HfSignInState,
  type InstalledModel,
  type ModelFit,
} from '../../../shared/types';
import { Button, IconButton } from '../components/ui/button';
import { Input, Progress, Switch } from '../components/ui/controls';
import { ConfirmDialog } from '../components/ui/dialog';
import { ICON, ICON_SM } from '../components/ui/icon';
import { Badge } from '../components/ui/kbd';
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from '../components/ui/menu';
import { toast } from '../components/ui/toast';
import { call, errorMessage } from '../ipc';
import { formatBytes, formatContext, formatMemory, formatSpeed, formatTimeLeft } from '../lib/format';
import { useStore } from '../lib/store';
import { HeaderBar } from '../shell/HeaderBar';
import {
  cancelSignIn,
  deleteModel,
  downloadAction,
  loadDownloads,
  loadHfAccount,
  loadInstalled,
  loadModel,
  loadSearchStatus,
  models,
  openHfPage,
  signOut,
  startSignIn,
  unloadModel,
  upsertDownload,
} from '../state/models';
import { rowDetail } from './row-detail';

export function ModelsScreen() {
  const system = useStore(models, (state) => state.system);
  const installed = useStore(models, (state) => state.installed);
  // Nothing says a search model is needed until recall and search by meaning quietly do nothing, so
  // until it is installed it sits where someone getting their first model will see it.
  const searchModelFirst = installed.status === 'ready' && !hasSearchModel(installed.value);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <HeaderBar>
        <h1 className="px-1.5 font-medium text-fg text-sm">Models</h1>
      </HeaderBar>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[720px] px-6 pt-4 pb-16">
          <p className="text-muted text-sm">
            Models run entirely on this Mac.
            {system &&
              ` This one has an ${system.chip}, ${formatMemory(system.totalMemoryBytes)} of memory and ${formatBytes(system.freeDiskBytes)} free.`}
          </p>
          <AddModel />
          <HfAccountSection />
          <Downloads />
          {searchModelFirst && <SearchModel />}
          <Installed />
          {!searchModelFirst && <SearchModel />}
        </div>
      </div>
    </div>
  );
}

function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="mt-10">
      <div className="mb-3 flex items-baseline justify-between gap-4">
        <h2 className="font-semibold text-fg text-sm">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

const FIT: Record<ModelFit, { label: string; tone: 'success' | 'neutral' | 'warning' | 'danger' }> = {
  recommended: { label: 'Recommended', tone: 'success' },
  fits: { label: 'Fits', tone: 'neutral' },
  tight: { label: 'Tight', tone: 'warning' },
  'too-large': { label: 'Too large for this Mac', tone: 'danger' },
};

function AddModel() {
  const [input, setInput] = useState('');
  const [state, setState] = useState<
    { status: 'idle' } | { status: 'looking' } | HfResolveResult | { status: 'error'; error: string }
  >({ status: 'idle' });
  const signedIn = useStore(models, (state) => state.hfAccount?.signedIn ?? false);

  const lookUp = async () => {
    setState({ status: 'looking' });
    try {
      const result = await call('models:resolve', { input: input.trim() });
      setState(result);
      // Main drops a sign-in Hugging Face no longer accepts; the account section should say so.
      if (result.status === 'gated') void loadHfAccount();
    } catch (error) {
      setState({ status: 'error', error: errorMessage(error) });
    }
  };

  const find = (event: FormEvent) => {
    event.preventDefault();
    if (input.trim()) void lookUp();
  };

  const waitingForSignIn = state.status === 'gated' && state.access === 'sign-in';
  // biome-ignore lint/correctness/useExhaustiveDependencies: looks again only when a sign-in lands while it waits for one
  useEffect(() => {
    if (signedIn && waitingForSignIn) void lookUp();
  }, [signedIn]);

  return (
    <Section title="Add a model">
      <form onSubmit={find} className="flex gap-2">
        <Input
          value={input}
          onChange={(event) => setInput(event.target.value)}
          placeholder="Paste a Hugging Face link"
          aria-label="Hugging Face link"
          aria-invalid={state.status === 'error' || undefined}
          aria-describedby="model-link-help"
          spellCheck={false}
          className="flex-1"
        />
        <Button type="submit" variant="secondary" disabled={state.status === 'looking' || !input.trim()}>
          {state.status === 'looking' ? 'Looking…' : 'Find'}
        </Button>
      </form>
      <p id="model-link-help" className={`mt-2 text-sm ${state.status === 'error' ? 'text-danger-fg' : 'text-faint'}`}>
        {state.status === 'error' ? state.error : 'A repository link, a link to one .gguf file, or just user/repo.'}
      </p>
      {state.status === 'gated' && <Gated repoId={state.repoId} access={state.access} />}
      {state.status === 'found' && (
        <Listing
          key={state.listing.repoId}
          listing={state.listing}
          onStarted={() => {
            setState({ status: 'idle' });
            setInput('');
          }}
        />
      )}
    </Section>
  );
}

// What the repo's projector adds, as far as Hugging Face says what the model takes.
const PROJECTOR_COPY = {
  vision: { title: 'Include the vision projector', body: 'Lets this model see images you attach.' },
  audio: { title: 'Include the audio projector', body: 'Lets this model hear audio you record or attach.' },
  either: { title: 'Include the projector', body: 'Lets this model take the images or audio it was trained on.' },
} as const;

function Listing({ listing, onStarted }: { listing: HfRepoListing; onStarted: () => void }) {
  const [path, setPath] = useState(listing.recommendedPath ?? listing.files[0]?.path ?? null);
  const [withProjector, setWithProjector] = useState(listing.projectors.length > 0);
  const [starting, setStarting] = useState(false);
  const file = listing.files.find((candidate) => candidate.path === path);
  const projector = listing.projectors[0] ?? null;

  if (listing.files.length === 0) {
    return (
      <div className="mt-4 rounded-card border border-border bg-surface px-4 py-3.5">
        <p className="font-medium text-fg text-sm">{listing.repoId}</p>
        <p className="mt-1 text-muted text-sm">
          This repository has no GGUF files, so Locret can’t run it. Look for a copy whose name ends in “GGUF”.
        </p>
      </div>
    );
  }

  const start = async () => {
    if (!file) return;
    setStarting(true);
    try {
      upsertDownload(
        await call('downloads:start', {
          kind: 'chat',
          repoId: listing.repoId,
          revision: listing.revision,
          filePath: file.path,
          projectorPath: withProjector && projector ? projector.path : null,
        }),
      );
      toast('Download started.', { description: `${fileName(file.path)} is downloading in the background.` });
      onStarted();
    } catch (error) {
      toast('Couldn’t start the download.', { description: errorMessage(error), tone: 'danger' });
    } finally {
      setStarting(false);
    }
  };

  const total = (file?.sizeBytes ?? 0) + (withProjector && projector ? projector.sizeBytes : 0);
  const projectorCopy = PROJECTOR_COPY[listing.projectorInput ?? 'either'];

  return (
    <div className="mt-4 overflow-hidden rounded-card border border-border bg-surface">
      <div className="flex items-baseline gap-2 border-border border-b px-4 py-3">
        <p className="truncate font-medium text-fg text-sm">{listing.repoId}</p>
        <span className="text-faint text-xs">{listing.files.length} files</span>
      </div>
      <RadioGroup
        value={path}
        onValueChange={(value) => setPath(value as string)}
        aria-label="File to download"
        className="flex flex-col py-1"
      >
        {listing.files.map((candidate) => (
          <FileRow key={candidate.path} file={candidate} />
        ))}
      </RadioGroup>
      {file?.fit === 'too-large' && (
        <p className="px-4 pb-2 text-danger-fg text-sm">
          This file needs more memory than this Mac has. It will download but won’t load; choose a smaller one.
        </p>
      )}
      {projector && (
        <div className="flex items-center justify-between gap-4 border-border border-t px-4 py-3">
          <div>
            <p className="text-fg text-sm">{projectorCopy.title}</p>
            <p className="mt-0.5 text-faint text-xs">
              {projectorCopy.body} Adds {formatBytes(projector.sizeBytes)}.
            </p>
          </div>
          <Switch label={projectorCopy.title} checked={withProjector} onCheckedChange={setWithProjector} />
        </div>
      )}
      <div className="flex items-center justify-between gap-4 border-border border-t px-4 py-3">
        <span className="text-muted text-sm tabular-nums">{file ? `${formatBytes(total)} to download` : ''}</span>
        <Button size="sm" disabled={!file || starting} onClick={() => void start()}>
          {starting ? 'Starting…' : 'Download'}
        </Button>
      </div>
    </div>
  );
}

function Gated({ repoId, access }: { repoId: string; access: 'sign-in' | 'no-access' }) {
  const waiting = useStore(models, (state) => state.hfSignIn?.status === 'waiting');
  return (
    <div className="mt-4 rounded-card border border-border bg-surface px-4 py-3.5">
      <p className="font-medium text-fg text-sm">{repoId}</p>
      {access === 'sign-in' ? (
        <p className="mt-1 text-muted text-sm">
          This model is gated: Hugging Face only lets signed-in accounts that accepted its terms download it.
          {waiting && ' Finish signing in below and Locret will look again.'}
        </p>
      ) : (
        <p className="mt-1 text-muted text-sm">
          Your Hugging Face account doesn’t have access to this model yet. Accept its terms on the model page, then
          press Find again.
        </p>
      )}
      <div className="mt-3 flex gap-2">
        {access === 'sign-in' && !waiting && (
          <Button size="sm" onClick={() => void startSignIn()}>
            Sign in with Hugging Face
          </Button>
        )}
        <Button
          variant={access === 'sign-in' ? 'ghost' : 'secondary'}
          size="sm"
          onClick={() => void openHfPage({ page: 'repo', repoId })}
        >
          Open model page
        </Button>
      </div>
    </div>
  );
}

function HfAccountSection() {
  const account = useStore(models, (state) => state.hfAccount);
  const signIn = useStore(models, (state) => state.hfSignIn);
  const [justSignedOut, setJustSignedOut] = useState(false);
  if (!account) return null;

  if (signIn?.status === 'waiting') {
    return (
      <Section title="Hugging Face account">
        <SignInCode signIn={signIn} />
      </Section>
    );
  }
  const ended = signIn && signIn.status !== 'signed-in' ? signInEnded(signIn) : null;
  return (
    <Section title="Hugging Face account">
      <div className="rounded-card border border-border bg-surface px-4 py-3.5">
        <div className="flex items-center gap-4">
          <div className="min-w-0 flex-1">
            <p className="truncate text-fg text-sm">
              {account.signedIn ? `Signed in as ${account.username ?? 'your account'}` : 'Not signed in'}
            </p>
            <p className="mt-0.5 text-muted text-sm">
              {account.signedIn
                ? 'Gated models your account can use download like any other. Locret uses this sign-in only for them, and only with Hugging Face.'
                : 'Sign in to download gated models, the ones Hugging Face only serves to accounts that accepted their terms.'}
            </p>
          </div>
          {account.signedIn ? (
            <Button variant="secondary" size="sm" onClick={() => void signOut().then((done) => setJustSignedOut(done))}>
              Sign out
            </Button>
          ) : (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setJustSignedOut(false);
                void startSignIn();
              }}
            >
              Sign in
            </Button>
          )}
        </div>
        {ended && <p className="mt-2 text-danger-fg text-xs">{ended}</p>}
        {justSignedOut && !account.signedIn && (
          <p className="mt-2 text-muted text-xs">
            Locret has forgotten the sign-in. To revoke its access too, remove it from your Hugging Face{' '}
            <button
              type="button"
              className="text-fg underline underline-offset-2"
              onClick={() => void openHfPage({ page: 'connected-applications' })}
            >
              connected applications
            </button>
            .
          </p>
        )}
      </div>
    </Section>
  );
}

function signInEnded(signIn: Exclude<HfSignInState, { status: 'waiting' } | { status: 'signed-in' }>): string {
  if (signIn.status === 'expired') return 'The code expired before it was approved. Sign in again for a new one.';
  if (signIn.status === 'denied') return 'The sign-in was declined on Hugging Face.';
  return signIn.message;
}

function SignInCode({ signIn }: { signIn: Extract<HfSignInState, { status: 'waiting' }> }) {
  return (
    <div className="rounded-card border border-border bg-surface px-4 py-3.5">
      <p className="text-muted text-sm">
        Enter this code at <span className="text-fg">{signIn.verificationUri.replace(/^https:\/\//, '')}</span>, then
        approve Locret.
      </p>
      <p className="selectable mt-2 font-mono font-semibold text-fg text-xl tracking-[0.12em]">{signIn.userCode}</p>
      <div className="mt-3 flex items-center gap-2">
        <Button variant="secondary" size="sm" onClick={() => void openHfPage({ page: 'sign-in' })}>
          Open Hugging Face
        </Button>
        <Button variant="ghost" size="sm" onClick={() => void cancelSignIn()}>
          Cancel
        </Button>
        <span className="ml-auto text-faint text-xs" aria-live="polite">
          Waiting for approval…
        </span>
      </div>
    </div>
  );
}

function FileRow({ file }: { file: HfGgufFile }) {
  const fit = FIT[file.fit];
  return (
    <Radio.Root
      value={file.path}
      className="group flex h-10 w-full items-center gap-3 px-4 text-left outline-none hover:bg-surface-2 focus-visible:bg-surface-2"
    >
      <span className="flex size-4 shrink-0 items-center justify-center rounded-full border border-border-strong group-focus-visible:border-fg group-data-checked:border-fg">
        <Radio.Indicator className="size-2 rounded-full bg-fg" />
      </span>
      <span className="w-20 shrink-0 font-medium text-fg text-sm tabular-nums">{file.quantization ?? '—'}</span>
      <span className="w-20 shrink-0 text-muted text-sm tabular-nums">{formatBytes(file.sizeBytes)}</span>
      <span className="min-w-0 flex-1 truncate text-faint text-xs" title={file.path}>
        {rowDetail(file)}
      </span>
      <Badge tone={fit.tone}>{fit.label}</Badge>
    </Radio.Root>
  );
}

const fileName = (path: string) => path.split('/').at(-1) ?? path;

const hasSearchModel = (installed: InstalledModel[]) =>
  installed.some(
    (model) => model.kind === 'embedding' && model.fileName === fileName(DEFAULT_EMBEDDING_MODEL.filePath),
  );

function Downloads() {
  const downloads = useStore(models, (state) => state.downloads);
  if (downloads.status === 'error') {
    return (
      <Section title="Downloads">
        <ErrorLine text={`Couldn’t load downloads. ${downloads.error}`} onRetry={() => void loadDownloads()} />
      </Section>
    );
  }
  if (downloads.status !== 'ready') return null;
  const shown = downloads.value.filter(
    (download) => download.kind === 'chat' && download.status !== 'completed' && download.status !== 'cancelled',
  );
  if (shown.length === 0) return null;
  return (
    <Section title="Downloads">
      <div className="divide-y divide-border overflow-hidden rounded-card border border-border bg-surface">
        {shown.map((download) => (
          <DownloadRow key={download.id} download={download} />
        ))}
      </div>
    </Section>
  );
}

function downloadStatus(download: Download): string {
  const amount = `${formatBytes(download.receivedBytes)} of ${formatBytes(download.totalBytes)}`;
  switch (download.status) {
    case 'queued':
      return 'Waiting to start';
    case 'downloading': {
      if (!download.bytesPerSecond) return amount;
      const left = (download.totalBytes - download.receivedBytes) / download.bytesPerSecond;
      return `${amount} · ${formatSpeed(download.bytesPerSecond)} · ${formatTimeLeft(left)}`;
    }
    case 'paused':
      return `Paused at ${amount}`;
    case 'verifying':
      return 'Checking the file…';
    default:
      return amount;
  }
}

export function DownloadControls({ download }: { download: Download }) {
  return (
    <div className="flex items-center gap-1">
      {download.status === 'downloading' && (
        <IconButton label="Pause" size="sm" onClick={() => void downloadAction('pause', download.id)}>
          <Pause {...ICON_SM} />
        </IconButton>
      )}
      {download.status === 'paused' && (
        <IconButton label="Resume" size="sm" onClick={() => void downloadAction('resume', download.id)}>
          <Play {...ICON_SM} />
        </IconButton>
      )}
      {download.status === 'failed' && (
        <Button variant="secondary" size="xs" onClick={() => void downloadAction('resume', download.id)}>
          <RotateCcw {...ICON_SM} />
          Retry
        </Button>
      )}
      {download.status !== 'verifying' && (
        <IconButton label="Cancel download" size="sm" onClick={() => void downloadAction('cancel', download.id)}>
          <X {...ICON_SM} />
        </IconButton>
      )}
    </div>
  );
}

export function DownloadProgress({ download }: { download: Download }) {
  const fraction = download.totalBytes > 0 ? (download.receivedBytes / download.totalBytes) * 100 : null;
  const failed = download.status === 'failed';
  return (
    <>
      <Progress
        value={download.status === 'verifying' || download.status === 'queued' ? null : fraction}
        label={`Downloading ${download.kind === 'voice' ? 'the voice model' : fileName(download.filePath)}`}
        className="mt-3"
      />
      <p className={`mt-2 text-xs tabular-nums ${failed ? 'text-danger-fg' : 'text-muted'}`}>
        {failed
          ? `Failed at ${formatBytes(download.receivedBytes)}. ${download.error ?? ''}`
          : downloadStatus(download)}
      </p>
    </>
  );
}

function DownloadRow({ download }: { download: Download }) {
  return (
    <div className="px-4 py-3.5">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="truncate text-fg text-sm">{fileName(download.filePath)}</p>
          <p className="mt-0.5 truncate text-faint text-xs">{download.repoId}</p>
        </div>
        <DownloadControls download={download} />
      </div>
      <DownloadProgress download={download} />
    </div>
  );
}

function Installed() {
  const installed = useStore(models, (state) => state.installed);
  if (installed.status === 'loading') return null;
  if (installed.status === 'error') {
    return (
      <Section title="On this Mac">
        <ErrorLine text={`Couldn’t load your models. ${installed.error}`} onRetry={() => void loadInstalled()} />
      </Section>
    );
  }
  const chatModels = installed.value.filter((model) => model.kind === 'chat');
  const total = chatModels.reduce((sum, model) => sum + model.sizeBytes, 0);
  return (
    <Section
      title="On this Mac"
      aside={chatModels.length > 0 && <span className="text-faint text-xs">{formatBytes(total)} in all</span>}
    >
      {chatModels.length === 0 ? (
        <p className="rounded-card border border-border px-4 py-3.5 text-muted text-sm">
          No chat models yet. Paste a Hugging Face link above to download one. Small models (3–8B, Q4_K_M) are a good
          start.
        </p>
      ) : (
        <div className="divide-y divide-border overflow-hidden rounded-card border border-border bg-surface">
          {chatModels.map((model) => (
            <InstalledRow key={model.id} model={model} />
          ))}
        </div>
      )}
    </Section>
  );
}

function InstalledRow({ model }: { model: InstalledModel }) {
  const runtime = useStore(models, (state) => state.runtime);
  const [confirming, setConfirming] = useState(false);
  const mine = runtime?.modelId === model.id ? runtime.status : 'unloaded';
  const meta = [
    model.quantization,
    formatBytes(model.sizeBytes),
    model.maxContextLength ? `${formatContext(model.maxContextLength)} context` : null,
  ].filter(Boolean);
  return (
    <div className="flex items-center gap-3 px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-fg text-sm">{model.displayName}</span>
          {model.vision && (
            <span className="flex items-center gap-1 text-faint text-xs">
              <Eye size={12} strokeWidth={1.75} aria-hidden /> Vision
            </span>
          )}
          {model.audio && (
            <span className="flex items-center gap-1 text-faint text-xs">
              <AudioLines size={12} strokeWidth={1.75} aria-hidden /> Audio
            </span>
          )}
          {model.reasoning && (
            <span className="flex items-center gap-1 text-faint text-xs">
              <Brain size={12} strokeWidth={1.75} aria-hidden /> Reasoning
            </span>
          )}
        </div>
        <p className="mt-0.5 truncate text-faint text-xs tabular-nums">
          {meta.join(' · ')} · {model.repoId}
        </p>
      </div>
      {mine === 'loaded' && <span className="text-success-fg text-xs">Loaded</span>}
      {mine === 'error' && <span className="text-danger-fg text-xs">{runtime?.error ?? 'Failed to load'}</span>}
      {mine === 'loading' || mine === 'unloading' ? (
        <span className="w-16 text-right text-muted text-xs">{mine === 'loading' ? 'Loading…' : 'Unloading…'}</span>
      ) : mine === 'loaded' ? (
        <Button variant="secondary" size="xs" onClick={() => void unloadModel()}>
          Unload
        </Button>
      ) : (
        <Button variant="secondary" size="xs" onClick={() => void loadModel(model.id)}>
          Load
        </Button>
      )}
      <MenuRoot>
        <MenuTrigger
          render={
            <IconButton label={`More for ${model.displayName}`} size="sm">
              <Ellipsis {...ICON} />
            </IconButton>
          }
        />
        <MenuContent align="end">
          <MenuItem tone="danger" onClick={() => setConfirming(true)}>
            <Trash2 {...ICON} />
            Delete…
          </MenuItem>
        </MenuContent>
      </MenuRoot>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`Delete ${model.displayName}?`}
        description={`The ${formatBytes(model.sizeBytes)} model file will be removed from this Mac. Your chats keep their messages.`}
        confirmLabel="Delete model"
        onConfirm={() => deleteModel(model)}
      />
    </div>
  );
}

function SearchModel() {
  const search = useStore(models, (state) => state.search);
  const installed = useStore(models, (state) => state.installed);
  const downloads = useStore(models, (state) => state.downloads);
  const [starting, setStarting] = useState(false);
  useEffect(() => {
    void loadSearchStatus();
  }, []);
  const present = installed.status === 'ready' && hasSearchModel(installed.value);
  const download =
    downloads.status === 'ready'
      ? downloads.value.find((d) => d.kind === 'embedding' && d.status !== 'cancelled' && d.status !== 'completed')
      : undefined;
  // Whether it is installed comes from the model list; whether it runs, from search, which may not answer.
  const running = search.status === 'ready' ? search.value.embeddingModel : null;

  const start = async () => {
    setStarting(true);
    try {
      const { repoId, revision, filePath } = DEFAULT_EMBEDDING_MODEL;
      upsertDownload(
        await call('downloads:start', { kind: 'embedding', repoId, revision, filePath, projectorPath: null }),
      );
    } catch (error) {
      toast('Couldn’t start the download.', { description: errorMessage(error), tone: 'danger' });
    } finally {
      setStarting(false);
    }
  };

  return (
    <Section title="Search and recall">
      <div className="rounded-card border border-border bg-surface px-4 py-3.5">
        <div className="flex items-center gap-4">
          <div className="min-w-0 flex-1">
            <p className="text-fg text-sm">Search model</p>
            <p className="mt-0.5 text-muted text-sm">
              Finds past messages by what they mean, not only their words, and lets replies recall earlier chats.
              {!present && ' Without it, search matches exact words only and nothing is recalled.'}{' '}
              <span className="whitespace-nowrap">{formatBytes(DEFAULT_EMBEDDING_MODEL.sizeBytes)}.</span>
            </p>
          </div>
          {present ? (
            running === 'loading' ? (
              <span className="text-muted text-sm">Starting…</span>
            ) : (
              <span className="flex items-center gap-1.5 text-sm text-success-fg">
                <Check {...ICON_SM} /> {running === 'ready' ? 'Ready' : 'Installed'}
              </span>
            )
          ) : download ? (
            <DownloadControls download={download} />
          ) : (
            <Button
              variant="secondary"
              size="sm"
              disabled={starting || installed.status !== 'ready'}
              onClick={() => void start()}
            >
              Download
            </Button>
          )}
        </div>
        {!present && download && <DownloadProgress download={download} />}
        {present && running === 'error' && (
          <p className="mt-2 text-danger-fg text-xs">
            The search model failed to start. Exact-word search still works.
          </p>
        )}
      </div>
    </Section>
  );
}

function ErrorLine({ text, onRetry }: { text: string; onRetry: () => void }) {
  return (
    <div className="flex items-center gap-3 rounded-card border border-border px-4 py-3">
      <p className="flex-1 text-muted text-sm">{text}</p>
      <Button variant="secondary" size="xs" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}
