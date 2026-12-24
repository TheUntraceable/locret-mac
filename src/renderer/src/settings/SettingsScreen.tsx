import { Tabs } from '@base-ui/react/tabs';
import { Trash2 } from 'lucide-react';
import { type FormEvent, type ReactNode, useEffect, useId, useState } from 'react';
import { version } from '../../../../package.json';
import {
  type Appearance,
  AUTO_LOCK_OPTIONS,
  type AutoLockMinutes,
  type IslandStatus,
  MEMORY_LIMITS,
  type MemoryItem,
  type VaultInfo,
  type VaultVerifyResult,
} from '../../../shared/types';
import { Button, IconButton } from '../components/ui/button';
import { Input, Select, Switch, Textarea } from '../components/ui/controls';
import { ConfirmDialog, Dialog, DialogActions } from '../components/ui/dialog';
import { ICON_SM } from '../components/ui/icon';
import { toast } from '../components/ui/toast';
import { call, errorMessage } from '../ipc';
import { formatCount, formatDate, formatDateTime, formatSeconds } from '../lib/format';

import { useStore } from '../lib/store';
import { lock } from '../shell/commands';
import { HeaderBar } from '../shell/HeaderBar';
import { chats } from '../state/chats';
import { focusMessage } from '../state/conversations';
import { loadSearchStatus, models, useChatModels } from '../state/models';
import { loadSettings, settings, updateSettings } from '../state/settings';
import { navigate, openChat, type SettingsSection, setVaultDialog } from '../state/ui';
import { memoryLength, placeMemory } from './memory-list';
import { CheckSharesDialog, CreateSharesDialog } from './recovery-dialogs';
import { Voice } from './Voice';

const SECTIONS: { id: SettingsSection; label: string }[] = [
  { id: 'general', label: 'General' },
  { id: 'instructions', label: 'Instructions' },
  { id: 'memory', label: 'Memory' },
  { id: 'voice', label: 'Voice' },
  { id: 'search', label: 'Search and recall' },
  { id: 'vault', label: 'Vault' },
  { id: 'security', label: 'Security' },
  { id: 'about', label: 'About' },
];

export function SettingsScreen({ section }: { section: SettingsSection }) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <HeaderBar>
        <h1 className="px-1.5 font-medium text-fg text-sm">Settings</h1>
      </HeaderBar>
      <Tabs.Root
        value={section}
        onValueChange={(value) => navigate({ name: 'settings', section: value as SettingsSection })}
        orientation="vertical"
        className="flex min-h-0 flex-1 flex-col @2xl:flex-row"
      >
        <Tabs.List
          aria-label="Settings sections"
          className="flex shrink-0 flex-wrap gap-px px-4 pb-2 @2xl:w-52 @2xl:flex-col @2xl:flex-nowrap @2xl:pt-2 @2xl:pr-0 @2xl:pl-3"
        >
          {SECTIONS.map(({ id, label }) => (
            <Tabs.Tab
              key={id}
              value={id}
              className="h-8 shrink-0 whitespace-nowrap rounded-control px-2.5 text-left text-fg-2 text-sm outline-none hover:bg-raised hover:text-fg focus-visible:outline-2 focus-visible:outline-fg focus-visible:-outline-offset-2 data-active:bg-surface data-active:text-fg"
            >
              {label}
            </Tabs.Tab>
          ))}
        </Tabs.List>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-[640px] px-6 pt-2 pb-16 @2xl:mx-0 @2xl:pl-10">
            <Tabs.Panel value="general">
              <General />
            </Tabs.Panel>
            <Tabs.Panel value="instructions">
              <Instructions />
            </Tabs.Panel>
            <Tabs.Panel value="memory">
              <Memory />
            </Tabs.Panel>
            <Tabs.Panel value="voice">
              <Voice />
            </Tabs.Panel>
            <Tabs.Panel value="search">
              <SearchAndRecall />
            </Tabs.Panel>
            <Tabs.Panel value="vault">
              <Vault />
            </Tabs.Panel>
            <Tabs.Panel value="security">
              <Security />
            </Tabs.Panel>
            <Tabs.Panel value="about">
              <About />
            </Tabs.Panel>
          </div>
        </div>
      </Tabs.Root>
    </div>
  );
}

export function Heading({ title, body }: { title: string; body?: ReactNode }) {
  return (
    <div className="mb-5">
      <h2 className="font-semibold text-fg text-xl tracking-[-0.01em]">{title}</h2>
      {body && <p className="mt-1 text-muted text-sm">{body}</p>}
    </div>
  );
}

export function Group({ children }: { children: ReactNode }) {
  return <div className="divide-y divide-border rounded-card border border-border bg-surface">{children}</div>;
}

export function Row({ label, description, children }: { label: string; description?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-6 px-4 py-3.5">
      <div className="min-w-0">
        <div className="text-fg text-sm">{label}</div>
        {description && <div className="mt-0.5 text-muted text-sm">{description}</div>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

function SettingsError({ error }: { error: string }) {
  return (
    <div className="flex items-center gap-3 rounded-card border border-border px-4 py-3">
      <p className="flex-1 text-muted text-sm">Couldn’t load settings. {error}</p>
      <Button variant="secondary" size="xs" onClick={() => void loadSettings()}>
        Try again
      </Button>
    </div>
  );
}

const autoLockLabel = (minutes: AutoLockMinutes) =>
  minutes === null ? 'Never' : `After ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;

const AUTO_LOCK = AUTO_LOCK_OPTIONS.map((minutes) => ({
  value: String(minutes ?? 'never'),
  label: autoLockLabel(minutes),
}));

const APPEARANCE: { value: Appearance; label: string }[] = [
  { value: 'locret', label: 'Locret' },
  { value: 'macos', label: 'macOS' },
];

const ISLAND_UNAVAILABLE: Record<Extract<IslandStatus, { available: false }>['reason'], string> = {
  macos: 'Needs macOS 27.3 or later.',
  missing: 'This copy of Locret was built without it.',
  refused: 'It stopped working. Quit and reopen Locret to try again.',
};

function General() {
  const state = useStore(settings, (s) => s);
  const installed = useChatModels();
  const [island, setIsland] = useState<IslandStatus | null>(null);
  useEffect(() => {
    call('island:status').then(setIsland, () => setIsland(null));
  }, []);
  if (state.status === 'error') return <SettingsError error={state.error} />;
  const value = state.status === 'ready' ? state.value : null;
  return (
    <>
      <Heading title="General" />
      <Group>
        <Row label="Auto-lock" description="Lock the vault after this long without using your Mac.">
          <Select
            label="Auto-lock"
            value={value ? String(value.autoLockMinutes ?? 'never') : null}
            options={AUTO_LOCK}
            disabled={!value}
            onValueChange={(next) =>
              void updateSettings({ autoLockMinutes: next === 'never' ? null : (Number(next) as AutoLockMinutes) })
            }
          />
        </Row>
        <Row
          label="Show status in the Dynamic Island"
          description={
            island && !island.available
              ? ISLAND_UNAVAILABLE[island.reason]
              : 'Shows when a reply is being written and that the vault is unlocked. Only status, never chat names or text. macOS keeps this status outside your vault.'
          }
        >
          <Switch
            label="Show status in the Dynamic Island"
            checked={island?.available === true && value?.dynamicIsland === true}
            disabled={!value || island?.available !== true}
            onCheckedChange={(dynamicIsland) => void updateSettings({ dynamicIsland })}
          />
        </Row>
        <Row label="Default model" description="New chats start with this model.">
          <Select
            label="Default model"
            value={value?.defaultModelId ?? null}
            placeholder={installed.length === 0 ? 'No models yet' : 'Choose a model'}
            options={installed.map((model) => ({ value: model.id, label: model.displayName }))}
            disabled={!value || installed.length === 0}
            onValueChange={(defaultModelId) => void updateSettings({ defaultModelId })}
          />
        </Row>
        <Row label="Appearance" description="macOS uses the system’s colours, sidebar, typefaces and menus.">
          <Select
            label="Appearance"
            value={value ? (value.appearance ?? 'locret') : null}
            options={APPEARANCE}
            disabled={!value}
            onValueChange={(appearance) => void updateSettings({ appearance })}
          />
        </Row>
      </Group>
    </>
  );
}

function Instructions() {
  const [loaded, setLoaded] = useState<{ text: string } | { error: string } | null>(null);
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const id = useId();

  const load = () => {
    setLoaded(null);
    call('instructions:get').then(
      (value) => {
        setLoaded(value);
        setText(value.text);
      },
      (error) => setLoaded({ error: errorMessage(error) }),
    );
  };
  useEffect(load, []);

  const saved = loaded && 'text' in loaded ? loaded.text : '';
  const save = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try {
      const value = await call('instructions:set', { text: text.trim() });
      setLoaded(value);
      setText(value.text);
      toast('Instructions saved.');
    } catch (error) {
      toast('Couldn’t save your instructions.', { description: errorMessage(error), tone: 'danger' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Heading
        title="Instructions"
        body="Locret gives these to the model at the start of every chat. A project’s instructions, then a chat’s own system prompt, are added after them."
      />
      {loaded && 'error' in loaded ? (
        <div className="flex items-center gap-3 rounded-card border border-border px-4 py-3">
          <p className="flex-1 text-muted text-sm">Couldn’t load your instructions. {loaded.error}</p>
          <Button variant="secondary" size="xs" onClick={load}>
            Try again
          </Button>
        </div>
      ) : (
        <form onSubmit={save}>
          <label htmlFor={id} className="sr-only">
            Custom instructions
          </label>
          <Textarea
            id={id}
            value={text}
            disabled={!loaded}
            onChange={(event) => setText(event.target.value)}
            placeholder="For example: Answer briefly. Use metric units. I’m learning Spanish, so correct my mistakes."
            rows={9}
            className="text-sm leading-[21px]"
          />
          <div className="mt-3 flex items-center justify-between">
            <span className="text-faint text-xs tabular-nums">
              {formatCount(text.length)} {text.length === 1 ? 'character' : 'characters'}
            </span>
            <div className="flex gap-2">
              {text !== saved && (
                <Button variant="ghost" size="sm" onClick={() => setText(saved)}>
                  Discard changes
                </Button>
              )}
              <Button
                type="submit"
                size="sm"
                variant={text === saved ? 'secondary' : 'primary'}
                disabled={saving || text === saved}
              >
                {saving ? 'Saving…' : 'Save'}
              </Button>
            </div>
          </div>
        </form>
      )}
    </>
  );
}

function Memory() {
  const [items, setItems] = useState<MemoryItem[] | { error: string } | null>(null);
  const [draft, setDraft] = useState('');
  const { byId } = useStore(chats, (state) => state);
  const id = useId();

  const load = () => {
    setItems(null);
    call('memory:list').then(setItems, (error) => setItems({ error: errorMessage(error) }));
  };
  useEffect(load, []);

  const list = Array.isArray(items) ? items : [];
  const place = (item: MemoryItem) =>
    setItems((current) => (Array.isArray(current) ? placeMemory(current, item) : current));
  const length = memoryLength(draft);
  const tooLong = length > MEMORY_LIMITS.chars;

  const add = async (event: FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text || tooLong) return;
    try {
      const item = await call('memory:add', { text });
      // Main hands back the memory it already had rather than keep the same thing twice.
      if (list.some((existing) => existing.id === item.id)) toast('That’s already in your memory.');
      place(item);
      setDraft('');
    } catch (error) {
      toast('Couldn’t add that memory.', { description: errorMessage(error), tone: 'danger' });
    }
  };

  const remove = async (item: MemoryItem) => {
    setItems((current) => (Array.isArray(current) ? current.filter((m) => m.id !== item.id) : current));
    try {
      await call('memory:delete', { memoryId: item.id });
      toast('Memory deleted.', {
        action: {
          label: 'Undo',
          onClick: () =>
            void call('memory:add', { text: item.text }).then(place, (error) =>
              toast('Couldn’t restore it.', { description: errorMessage(error), tone: 'danger' }),
            ),
        },
      });
    } catch (error) {
      place(item);
      toast('Couldn’t delete that memory.', { description: errorMessage(error), tone: 'danger' });
    }
  };

  const update = async (item: MemoryItem, text: string) => {
    if (memoryLength(text) > MEMORY_LIMITS.chars) {
      toast('Couldn’t save that change.', {
        description: `A memory can be at most ${MEMORY_LIMITS.chars} characters.`,
        tone: 'danger',
      });
      return;
    }
    try {
      place(await call('memory:update', { memoryId: item.id, text }));
    } catch (error) {
      toast('Couldn’t save that change.', { description: errorMessage(error), tone: 'danger' });
    }
  };

  return (
    <>
      <Heading
        title="Memory"
        body="Locret gives the model everything here at the start of every chat. Add things yourself, or say “remember that…” in any chat. Memories stay when the chat they came from is deleted."
      />
      {items && 'error' in items ? (
        <div className="flex items-center gap-3 rounded-card border border-border px-4 py-3">
          <p className="flex-1 text-muted text-sm">Couldn’t load your memory. {items.error}</p>
          <Button variant="secondary" size="xs" onClick={load}>
            Try again
          </Button>
        </div>
      ) : (
        <>
          <form onSubmit={add} className="flex gap-2">
            <Input
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder="Add something to remember"
              aria-label="New memory"
              aria-invalid={tooLong || undefined}
              aria-describedby={`${id}-length`}
              disabled={!items}
            />
            <Button type="submit" variant="secondary" disabled={!draft.trim() || tooLong}>
              Add
            </Button>
          </form>
          <p
            id={`${id}-length`}
            className={`mt-1.5 flex justify-between gap-4 text-xs ${tooLong ? 'text-danger-fg' : 'text-faint'}`}
          >
            <span>
              {tooLong
                ? `A memory can be at most ${MEMORY_LIMITS.chars} characters. Shorten it or split it in two.`
                : items && `${formatCount(list.length)} of ${MEMORY_LIMITS.count} memories`}
            </span>
            {length > MEMORY_LIMITS.chars - 60 && (
              <span className="tabular-nums">
                {formatCount(length)} / {MEMORY_LIMITS.chars}
              </span>
            )}
          </p>
          {items && list.length === 0 ? (
            <p className="mt-4 rounded-card border border-border px-4 py-3.5 text-muted text-sm leading-5">
              Nothing saved yet. Add things like your name, where you live or how you like answers written.
            </p>
          ) : (
            <div className="mt-4 divide-y divide-border rounded-card border border-border bg-surface">
              {list.map((item) => (
                <MemoryRow
                  key={item.id}
                  item={item}
                  chatTitle={item.chatId ? byId[item.chatId]?.title : undefined}
                  onSave={(text) => void update(item, text)}
                  onDelete={() => void remove(item)}
                />
              ))}
            </div>
          )}
        </>
      )}
    </>
  );
}

function MemoryRow({
  item,
  chatTitle,
  onSave,
  onDelete,
}: {
  item: MemoryItem;
  chatTitle: string | undefined;
  onSave: (text: string) => void;
  onDelete: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const finish = (value: string | null) => {
    setEditing(false);
    const text = value?.trim();
    if (text && text !== item.text) onSave(text);
  };
  const openSource = () => {
    if (!item.chatId) return;
    openChat(item.chatId);
    if (item.messageId) void focusMessage(item.chatId, item.messageId);
  };
  return (
    <div className="group flex items-start gap-3 px-4 py-3">
      <div className="min-w-0 flex-1">
        {editing ? (
          <input
            // biome-ignore lint/a11y/noAutofocus: editing starts from a click on the text
            autoFocus
            defaultValue={item.text}
            aria-label="Memory"
            onBlur={(event) => finish(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) finish(event.currentTarget.value);
              if (event.key === 'Escape') {
                event.stopPropagation();
                finish(null);
              }
            }}
            className="selectable -mx-1.5 -my-1 w-[calc(100%+12px)] rounded-[6px] border border-border-strong bg-field px-1.5 py-1 text-fg text-sm outline-none"
          />
        ) : (
          <button
            type="button"
            onClick={() => setEditing(true)}
            title="Edit"
            className="-mx-1.5 -my-1 rounded-[6px] px-1.5 py-1 text-left text-fg text-sm hover:bg-surface-2"
          >
            {item.text}
          </button>
        )}
        <p className="mt-1 text-faint text-xs">
          {item.source === 'user' ? (
            'You added this'
          ) : chatTitle ? (
            <>
              Saved by the model in{' '}
              <button
                type="button"
                onClick={openSource}
                className="underline decoration-border-2 underline-offset-2 hover:text-fg-2 hover:decoration-fg-2"
              >
                {chatTitle}
              </button>
            </>
          ) : (
            'Saved by the model'
          )}{' '}
          · <span className="whitespace-nowrap">{formatDate(item.updatedAt)}</span>
        </p>
      </div>
      <IconButton
        label="Delete memory"
        size="sm"
        onClick={onDelete}
        className="opacity-0 focus-visible:opacity-100 group-hover:opacity-100"
      >
        <Trash2 {...ICON_SM} />
      </IconButton>
    </div>
  );
}

function SearchAndRecall() {
  const state = useStore(settings, (s) => s);
  const search = useStore(models, (s) => s.search);
  // The search model starts on first use, so its state may have moved on since the session loaded.
  useEffect(() => {
    void loadSearchStatus();
  }, []);
  if (state.status === 'error') return <SettingsError error={state.error} />;
  const value = state.status === 'ready' ? state.value : null;
  const index = search.status === 'ready' ? search.value : null;
  const statusText = (() => {
    if (search.status === 'error') return `Couldn’t read the search index. ${search.error}`;
    if (!index) return '…';
    switch (index.embeddingModel) {
      case 'missing':
        return 'The search model isn’t installed, so search matches exact words only and nothing is recalled.';
      case 'downloading':
        return 'The search model is downloading. Until it’s ready, search matches exact words only.';
      case 'loading':
        return 'The search model is starting.';
      case 'error':
        return 'The search model couldn’t start, so search matches exact words only and nothing is recalled.';
      default:
        return index.pendingChunks > 0
          ? `Indexing ${passages(index.pendingChunks)}; ${formatCount(index.indexedChunks)} done.`
          : `Up to date: ${passages(index.indexedChunks)} indexed.`;
    }
  })();
  return (
    <>
      <Heading title="Search and recall" />
      <Group>
        <Row
          label="Recall past chats"
          description="When a question relates to an earlier chat, give the model a few relevant snippets from it. Each chat can turn this off."
        >
          <Switch
            label="Recall past chats"
            checked={value?.recallEnabled ?? false}
            disabled={!value}
            onCheckedChange={(recallEnabled) => void updateSettings({ recallEnabled })}
          />
        </Row>
        <Row label="Search index" description={statusText}>
          {index && (index.embeddingModel === 'missing' || index.embeddingModel === 'error') ? (
            <Button variant="secondary" size="xs" onClick={() => navigate({ name: 'models' })}>
              {index.embeddingModel === 'missing' ? 'Get the search model' : 'Open models'}
            </Button>
          ) : search.status === 'error' ? (
            <Button variant="secondary" size="xs" onClick={() => void loadSearchStatus()}>
              Try again
            </Button>
          ) : null}
        </Row>
      </Group>
    </>
  );
}

const passages = (n: number) => `${formatCount(n)} ${n === 1 ? 'passage' : 'passages'}`;

const FACTS: [string, string][] = [
  ['Encryption', 'AES-256, whole database'],
  ['Key', 'Secure Enclave, Touch ID or Mac password'],
  ['Network', 'Hugging Face downloads, and web search only in chats where you turn it on'],
];

function Vault() {
  const [info, setInfo] = useState<VaultInfo | { error: string } | null>(null);
  useEffect(() => {
    call('vault:info').then(setInfo, (error) => setInfo({ error: errorMessage(error) }));
  }, []);
  return (
    <>
      <Heading
        title="Vault"
        body="Every chat, attachment and memory is kept in one encrypted file that Touch ID or your Mac password opens."
      />
      <div className="rounded-card border border-border bg-surface px-4 py-1">
        <Fact
          label="Created"
          value={info === null ? '…' : 'error' in info ? 'Unknown' : formatDateTime(info.createdAt)}
        />
        {FACTS.map(([label, value]) => (
          <Fact key={label} label={label} value={value} />
        ))}
      </div>
      <div className="mt-6">
        <Group>
          <Row label="Export vault" description="Save an encrypted copy, protected by a passphrase you choose.">
            <Button variant="secondary" size="xs" onClick={() => setVaultDialog('export')}>
              Export…
            </Button>
          </Row>
          <Row label="Import vault" description="Replace this vault with one you exported before.">
            <Button variant="secondary" size="xs" onClick={() => setVaultDialog('import')}>
              Import…
            </Button>
          </Row>
          <Row label="Lock now" description="Close the vault until you unlock it with Touch ID.">
            <Button variant="secondary" size="xs" onClick={lock}>
              Lock
            </Button>
          </Row>
        </Group>
      </div>
    </>
  );
}

function Fact({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-6 py-2.5 text-sm">
      <span className="shrink-0 text-muted">{label}</span>
      <span className={`text-right text-fg ${mono ? 'font-mono text-xs tracking-wide' : ''}`}>{value}</span>
    </div>
  );
}

function Security() {
  const [info, setInfo] = useState<VaultInfo | { error: string } | null>(null);
  const [rotating, setRotating] = useState(false);
  const load = () => {
    setInfo(null);
    call('vault:info').then(setInfo, (error) => setInfo({ error: errorMessage(error) }));
  };
  useEffect(load, []);
  const refresh = () => {
    call('vault:info').then(setInfo, () => {});
  };
  return (
    <>
      <Heading title="Security" body="How this vault is protected, read from its key file and database just now." />
      {info && 'error' in info ? (
        <div className="flex items-center gap-3 rounded-card border border-border px-4 py-3">
          <p className="flex-1 text-muted text-sm">Couldn’t read the vault. {info.error}</p>
          <Button variant="secondary" size="xs" onClick={load}>
            Try again
          </Button>
        </div>
      ) : (
        <>
          <div className="rounded-card border border-border bg-surface px-5 py-5">
            {info ? <KeyHierarchy info={info} /> : <div className="h-72" />}
          </div>
          {info?.key.version === 1 && (
            <p className="mt-3 text-muted text-sm leading-5">
              This vault’s key is protected by P-256 alone. Rotating it moves the vault to P-256 together with
              ML-KEM-1024, which also holds against a future quantum computer.
            </p>
          )}
          <div className="mt-6 rounded-card border border-border bg-surface px-4 py-1">
            <Fact label="Key file" value={info ? `Version ${info.key.version}` : '…'} />
            <Fact label="Key agreement" value={info ? info.key.agreement.join(' + ') : '…'} />
            <Fact label="Wrapping" value={info ? `${info.key.derivation}, ${info.key.wrap}` : '…'} />
            <Fact label="Key fingerprint" value={info?.key.fingerprint ?? '…'} mono />
            <Fact
              label="Database"
              value={info ? `${info.database.format}: ${info.database.pageCipher}, ${info.database.pageMac}` : '…'}
            />
            <Fact label="Page key" value={info?.database.keyDerivation ?? '…'} />
            <Fact label="Page MAC key" value={info?.database.macKeyDerivation ?? '…'} />
            <Fact
              label="Size"
              value={
                info ? `${formatCount(info.database.pageCount)} pages of ${info.database.pageSize / 1024} KB` : '…'
              }
            />
            <Fact label="Vault created" value={info ? formatDateTime(info.createdAt) : '…'} />
            <Fact
              label="Key last rotated"
              value={info ? (info.keyRotatedAt ? formatDateTime(info.keyRotatedAt) : 'Never') : '…'}
            />
            <Fact label="Library" value={info?.database.library ?? '…'} />
          </div>
          {info && <SealedLayer info={info} />}
          {info && <RecoveryLayer info={info} onChanged={refresh} />}
          <div className="mt-6">
            <Group>
              <VerifyRow />
              <Row
                label="Rotate vault key"
                description="Re-encrypt the vault under a new master key, with new keys on this Mac."
              >
                <Button variant="secondary" size="xs" disabled={!info} onClick={() => setRotating(true)}>
                  Rotate…
                </Button>
              </Row>
            </Group>
          </div>
          {info && <RotateDialog open={rotating} onOpenChange={setRotating} info={info} />}
        </>
      )}
    </>
  );
}

/** The second layer, as the wrapped seal secret in the database describes it. */
function SealedLayer({ info }: { info: VaultInfo }) {
  const { key, count } = info.sealed;
  const enclave = key?.provider === 'secure-enclave';
  return (
    <section className="mt-8" aria-label="Sealed chats">
      <h3 className="font-medium text-fg text-sm">Sealed chats</h3>
      <p className="mt-1 text-muted text-sm leading-5">
        {key
          ? `Each sealed chat is encrypted again, under a key of its own, derived from a seal secret that ${enclave ? 'this Mac’s Secure Enclave' : 'the development software key'} wraps apart from the vault’s key. Opening one asks for Touch ID every time; closed, it can’t be read even with the vault open.`
          : 'No chat has been sealed yet. The first one makes a seal secret, wrapped by keys of its own on this Mac, apart from the vault’s key.'}
      </p>
      <div className="mt-3 rounded-card border border-border bg-surface px-4 py-1">
        <Fact label="Sealed chats" value={formatCount(count)} />
        {key && (
          <>
            <Fact
              label="Seal key"
              value={`Version ${key.version}, ${enclave ? 'Secure Enclave' : 'software (development)'}`}
            />
            <Fact label="Key agreement" value={key.agreement.join(' + ')} />
            <Fact label="Wrapping" value={`${key.derivation}, ${key.wrap}, kept inside the vault`} />
            <Fact label="Seal key fingerprint" value={key.fingerprint} mono />
          </>
        )}
        <Fact label="Each chat’s key" value={info.sealed.chatKey} />
        <Fact label="Each chat" value={info.sealed.chatCipher} />
      </div>
    </section>
  );
}

const SEAL_COVER = {
  covered: 'Covered',
  pending: 'Once Touch ID next opens a sealed chat',
  none: 'None sealed yet; each is covered as it’s sealed',
};

/** The recovery slot, as vault.recovery describes it; its contents are public keys and wrapped keys. */
function RecoveryLayer({ info, onChanged }: { info: VaultInfo; onChanged: () => void }) {
  const [dialog, setDialog] = useState<'create' | 'check' | 'remove' | null>(null);
  const recovery = info.recovery;
  const ready = recovery?.state === 'ready' ? recovery : null;
  const sealedKey = info.sealed.key !== null;
  const remove = async () => {
    try {
      await call('recovery:remove');
      toast('Recovery shares removed.');
      onChanged();
    } catch (error) {
      toast('Couldn’t remove the shares.', { description: errorMessage(error) });
    }
  };
  return (
    <section className="mt-8" aria-label="Recovery shares">
      <h3 className="font-medium text-fg text-sm">Recovery shares</h3>
      <p className="mt-1 text-muted text-sm leading-5">
        {ready
          ? `Any ${ready.threshold} of your ${ready.shares} shares rebuild a recovery key. Locret keeps only its public half, in vault.recovery beside the vault, with the master key${ready.sealed === 'covered' ? ' and the seal secret' : ''} wrapped to it: the shares and a copy of the vault folder open everything without Touch ID. Rotating the vault key keeps them working; replacing or removing them stops them.`
          : recovery
            ? 'There’s a vault.recovery file beside the vault, but it’s damaged or wasn’t made for this vault as it is now, so Locret won’t use it. Replace it with new shares, or remove it.'
            : 'This vault opens only with this Mac’s Secure Enclave, so a backup of it can’t be opened on another Mac. Recovery shares split a recovery key into word lists you keep in different places; enough of them, with a copy of the vault folder, open it anywhere.'}
      </p>
      {ready && (
        <div className="mt-3 rounded-card border border-border bg-surface px-4 py-1">
          <Fact label="Shares" value={`${ready.threshold} of ${ready.shares}, made ${formatDate(ready.createdAt)}`} />
          <Fact label="Set" value={ready.kitId} mono />
          <Fact label="Sealed chats" value={sealedKey ? SEAL_COVER[ready.sealed] : SEAL_COVER.none} />
          <Fact label="Recovery key" value={ready.key.agreement.join(' + ')} />
          <Fact label="Wrapping" value={`${ready.key.derivation}, ${ready.key.wrap}, in vault.recovery`} />
          <Fact label="Recovery key fingerprint" value={ready.key.fingerprint} mono />
        </div>
      )}
      <div className="mt-3">
        <Group>
          {ready ? (
            <>
              <Row label="Check shares" description="See whether shares you hold still open this vault.">
                <Button variant="secondary" size="xs" onClick={() => setDialog('check')}>
                  Check…
                </Button>
              </Row>
              <Row
                label="Replace shares"
                description="Make a new set and change the vault key, so the shares you have stop opening this vault."
              >
                <Button variant="secondary" size="xs" onClick={() => setDialog('create')}>
                  Replace…
                </Button>
              </Row>
              <Row
                label="Remove shares"
                description="Change the vault key, so only Touch ID or your password on this Mac opens it."
              >
                <Button variant="secondary" size="xs" onClick={() => setDialog('remove')}>
                  Remove…
                </Button>
              </Row>
            </>
          ) : (
            <>
              <Row
                label={recovery ? 'Replace shares' : 'Create shares'}
                description={`Any 2 of 3, or 3 of 5, open the vault${sealedKey ? ', sealed chats included' : ''}.`}
              >
                <Button variant="secondary" size="xs" onClick={() => setDialog('create')}>
                  {recovery ? 'Replace…' : 'Create…'}
                </Button>
              </Row>
              {recovery && (
                <Row label="Remove the file" description="Delete vault.recovery.">
                  <Button variant="secondary" size="xs" onClick={() => setDialog('remove')}>
                    Remove…
                  </Button>
                </Row>
              )}
            </>
          )}
        </Group>
      </div>
      <CreateSharesDialog
        open={dialog === 'create'}
        onOpenChange={(open) => setDialog(open ? 'create' : null)}
        replacing={ready !== null}
        sealedKey={sealedKey}
        onCreated={onChanged}
      />
      {ready && (
        <CheckSharesDialog
          key={ready.kitId}
          open={dialog === 'check'}
          onOpenChange={(open) => setDialog(open ? 'check' : null)}
          threshold={ready.threshold}
        />
      )}
      <ConfirmDialog
        open={dialog === 'remove'}
        onOpenChange={(open) => setDialog(open ? 'remove' : null)}
        title="Remove recovery shares?"
        description={
          ready
            ? 'Locret changes the vault key, so your shares no longer open this vault. It asks for Touch ID, then locks and reopens. A copy of the vault folder made while they worked, in a backup for instance, still opens with them as it was then.'
            : 'Locret deletes vault.recovery. If shares were ever made for this vault, it changes the vault key too: it asks for Touch ID, then locks and reopens.'
        }
        confirmLabel="Remove shares"
        onConfirm={remove}
      />
    </section>
  );
}

/** The chain from the person to the pages, as this vault's key file and database say it is. */
function KeyHierarchy({ info }: { info: VaultInfo }) {
  const enclave = info.key.provider === 'secure-enclave';
  const hybrid = info.key.version === 2;
  const algorithms = info.key.agreement.map((name) => name.replace(/^ECDH /, '')).join(' + ');
  const steps: { title: string; detail: string; edge?: string; warn?: boolean }[] = [
    enclave
      ? {
          title: 'Touch ID or your Mac password',
          detail: 'asked by macOS each time the vault opens',
          edge: 'lets this Mac use',
        }
      : {
          title: 'No one is asked',
          detail: 'development software key: its private keys sit in vault.key',
          edge: 'which holds',
          warn: true,
        },
    {
      title: enclave ? 'Secure Enclave keys' : 'Software keys',
      detail: `${algorithms} · ${info.key.fingerprint}`,
      edge: hybrid ? 'ECDH and ML-KEM decapsulation, joined by HKDF-SHA256, make' : 'ECDH, through HKDF-SHA256, makes',
    },
    { title: 'Wrapping key', detail: `${info.key.wrap} around the master key, in vault.key`, edge: 'unwraps' },
    {
      title: 'Master key',
      detail: '256 random bits, held in memory only while the vault is open',
      edge: 'is the page key for',
    },
    {
      title: 'Database',
      detail: `${info.database.format} · ${info.database.pageCipher} + ${info.database.pageMac} on each of ${formatCount(info.database.pageCount)} pages`,
    },
  ];
  return (
    <ol aria-label="Key hierarchy" className="relative">
      {steps.map((step, index) => (
        <li key={step.title} className="relative grid grid-cols-[14px_1fr] gap-x-3">
          <span
            aria-hidden
            className={`mt-[7px] size-[9px] justify-self-center rounded-full border ${step.warn ? 'border-warning' : 'border-fg-2'} ${index === steps.length - 1 ? 'bg-fg-2' : 'bg-surface'}`}
          />
          <div className="min-w-0">
            <div className={`font-serif text-[15px] leading-6 ${step.warn ? 'text-warning' : 'text-fg'}`}>
              {step.title}
            </div>
            <div className="text-faint text-xs leading-4">{step.detail}</div>
          </div>
          {step.edge && (
            <>
              <span aria-hidden className="mx-auto my-1 w-px bg-border-strong" />
              <div className="py-2.5 font-serif text-muted text-sm italic leading-5">{step.edge}</div>
            </>
          )}
        </li>
      ))}
    </ol>
  );
}

// A verify is usually well under a second, which formatSeconds would round up to one.
const elapsed = (ms: number) => (ms < 1_000 ? `${(Math.max(ms, 10) / 1_000).toFixed(2)} s` : formatSeconds(ms));

function VerifyRow() {
  const [state, setState] = useState<'idle' | 'busy' | VaultVerifyResult | { error: string }>('idle');
  const verify = async () => {
    setState('busy');
    try {
      setState(await call('vault:verify'));
    } catch (error) {
      setState({ error: errorMessage(error) });
    }
  };
  const result = typeof state === 'object' ? state : null;
  return (
    <div className="px-4 py-3.5">
      <div className="flex items-center justify-between gap-6">
        <div className="min-w-0">
          <div className="text-fg text-sm">Verify vault</div>
          <div className="mt-0.5 text-muted text-sm">
            Read every page, check its authentication code, then check the database’s structure.
          </div>
        </div>
        <Button variant="secondary" size="xs" disabled={state === 'busy'} onClick={() => void verify()}>
          {state === 'busy' ? 'Verifying…' : 'Verify'}
        </Button>
      </div>
      {result && (
        <div aria-live="polite" className="mt-3 border-border border-t pt-3 text-sm leading-5">
          {'error' in result ? (
            <p className="text-danger-fg">Couldn’t verify the vault. {result.error}</p>
          ) : result.ok ? (
            <p className="text-success-fg">
              All {formatCount(result.pages)} pages verified in {elapsed(result.elapsedMs)}: each is authentic under
              this vault’s key, and the database’s structure is sound.
            </p>
          ) : (
            <>
              <p className="text-danger-fg">
                {formatCount(result.pages)} pages read in {elapsed(result.elapsedMs)}, and something is wrong:
              </p>
              <ul className="mt-1.5 list-disc pl-5 text-fg-2">
                {result.problems.slice(0, 8).map((problem) => (
                  <li key={problem}>{problem}</li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function RotateDialog({
  open,
  onOpenChange,
  info,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  info: VaultInfo;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const enclave = info.key.provider === 'secure-enclave';
  const rotate = async () => {
    setBusy(true);
    setFailure(null);
    try {
      // Main locks on the way, which reloads this page; the reloaded page says it worked.
      await call('vault:rotate');
    } catch (error) {
      setFailure(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
        if (!next) setFailure(null);
      }}
      title="Rotate vault key?"
      description={`Locret makes a new master key and re-encrypts the whole database under it, then makes new ${enclave ? 'keys in this Mac’s Secure Enclave' : 'development software keys'} to protect it.`}
    >
      <ul className="mt-3 list-disc space-y-1.5 pl-5 text-fg-2 text-sm leading-5">
        <li>
          {enclave
            ? 'Touch ID asks once or twice while the new keys are made and checked.'
            : 'The development software key asks for nothing.'}
        </li>
        <li>Locret locks and reopens on its own, so a reply being written stops where it is.</li>
        <li>Copies of the old key file, in a backup for instance, won’t open this vault again.</li>
        <li>Exports you made before still open with their passphrase.</li>
        {info.recovery?.state === 'ready' && (
          <li>
            Your recovery shares keep working: the new key is wrapped to them as Locret reopens. To stop them, replace
            or remove them.
          </li>
        )}
      </ul>
      <p className="mt-4 rounded-control border border-border-2 px-3 py-2.5 text-muted text-sm leading-5">
        It’s worth{' '}
        <button
          type="button"
          onClick={() => {
            onOpenChange(false);
            setVaultDialog('export');
          }}
          className="text-fg underline decoration-border-strong underline-offset-2 hover:decoration-fg"
        >
          exporting the vault
        </button>{' '}
        first.
      </p>
      {failure && <p className="mt-3 text-danger-fg text-sm">Couldn’t rotate the key. {failure}</p>}
      <DialogActions>
        <Button variant="secondary" size="sm" disabled={busy} onClick={() => onOpenChange(false)}>
          Cancel
        </Button>
        <Button size="sm" disabled={busy} onClick={() => void rotate()}>
          {busy ? 'Rotating…' : 'Rotate key'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function About() {
  return (
    <>
      <Heading title="About" />
      <div className="rounded-card border border-border bg-surface px-4 py-1">
        <Fact label="Locret" value={`Version ${version}`} />
      </div>
      <p className="mt-4 text-muted text-sm leading-5">
        No accounts, no telemetry, no cloud. Models run on this Mac, and your chats are stored only here. In a chat
        where you turn on web search, the searches the model writes go to Exa, and can repeat words from it.
      </p>
    </>
  );
}
