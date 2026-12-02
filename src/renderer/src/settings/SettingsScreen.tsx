import { Tabs } from '@base-ui/react/tabs';
import { Trash2 } from 'lucide-react';
import { type FormEvent, type ReactNode, useEffect, useId, useState } from 'react';
import { version } from '../../../../package.json';
import {
  AUTO_LOCK_OPTIONS,
  type AutoLockMinutes,
  MEMORY_LIMITS,
  type MemoryItem,
  type VaultInfo,
} from '../../../shared/types';
import { Button, IconButton } from '../components/ui/button';
import { Input, Select, Switch, Textarea } from '../components/ui/controls';
import { ICON_SM } from '../components/ui/icon';
import { toast } from '../components/ui/toast';
import { call, errorMessage } from '../ipc';
import { formatCount, formatDate, formatDateTime } from '../lib/format';
import { useStore } from '../lib/store';
import { lock } from '../shell/commands';
import { HeaderBar } from '../shell/HeaderBar';
import { chats } from '../state/chats';
import { focusMessage } from '../state/conversations';
import { loadSearchStatus, models, useChatModels } from '../state/models';
import { loadSettings, settings, updateSettings } from '../state/settings';
import { navigate, openChat, type SettingsSection, setVaultDialog } from '../state/ui';
import { memoryLength, placeMemory } from './memory-list';

const SECTIONS: { id: SettingsSection; label: string }[] = [
  { id: 'general', label: 'General' },
  { id: 'instructions', label: 'Instructions' },
  { id: 'memory', label: 'Memory' },
  { id: 'search', label: 'Search and recall' },
  { id: 'vault', label: 'Vault' },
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
            <Tabs.Panel value="search">
              <SearchAndRecall />
            </Tabs.Panel>
            <Tabs.Panel value="vault">
              <Vault />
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

function Heading({ title, body }: { title: string; body?: ReactNode }) {
  return (
    <div className="mb-5">
      <h2 className="font-semibold text-fg text-xl tracking-[-0.01em]">{title}</h2>
      {body && <p className="mt-1 text-muted text-sm">{body}</p>}
    </div>
  );
}

function Group({ children }: { children: ReactNode }) {
  return <div className="divide-y divide-border rounded-card border border-border bg-surface">{children}</div>;
}

function Row({ label, description, children }: { label: string; description?: ReactNode; children: ReactNode }) {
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

function General() {
  const state = useStore(settings, (s) => s);
  const installed = useChatModels();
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
  ['Network', 'Hugging Face downloads only'],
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
        body="Every chat, attachment and memory is kept in one encrypted file that only Touch ID opens."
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

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-6 py-2.5 text-sm">
      <span className="text-muted">{label}</span>
      <span className="text-right text-fg">{value}</span>
    </div>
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
        No accounts, no telemetry, no cloud. Models run on this Mac, and your chats never leave it.
      </p>
    </>
  );
}
