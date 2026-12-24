import { RotateCcw } from 'lucide-react';
import { type ReactElement, type ReactNode, useId, useState } from 'react';
import type { Chat, ChatSettings } from '../../../shared/types';
import { Input, Switch, Textarea } from '../components/ui/controls';
import { PopoverContent, PopoverRoot, PopoverTitle, PopoverTrigger } from '../components/ui/popover';
import { Tip } from '../components/ui/tooltip';
import { formatCount } from '../lib/format';
import { useStore } from '../lib/store';
import { incognito } from '../state/incognito';
import { settings as appSettings } from '../state/settings';
import { navigate } from '../state/ui';
import { changeChatSettings, effectiveSettings, newChatSettings, useChosenModel, webSearchOn } from './chat-settings';

export function ChatSettingsPopover({
  chat,
  trigger,
  side = 'bottom',
  align = 'end',
}: {
  chat: Chat | null;
  trigger: ReactElement;
  side?: 'top' | 'bottom';
  align?: 'start' | 'end';
}) {
  return (
    <PopoverRoot>
      <PopoverTrigger render={trigger} />
      <PopoverContent side={side} align={align} className="w-[340px]">
        <ChatSettingsForm chat={chat} />
      </PopoverContent>
    </PopoverRoot>
  );
}

function ChatSettingsForm({ chat }: { chat: Chat | null }) {
  const pending = useStore(newChatSettings, (state) => state);
  const current = effectiveSettings(chat, pending);
  const { model } = useChosenModel(current);
  const recallEverywhere = useStore(appSettings, (state) => state.status !== 'ready' || state.value.recallEnabled);
  const pendingIncognito = useStore(incognito, (state) => state.pending);
  const ghost = chat ? Boolean(chat.incognito) : pendingIncognito;
  const set = (patch: Partial<ChatSettings>) => changeChatSettings(chat, patch);

  return (
    <div className="flex flex-col">
      <div className="border-border border-b px-4 pt-3.5 pb-3">
        <PopoverTitle className="font-semibold text-sm">Chat settings</PopoverTitle>
        <p className="mt-0.5 text-faint text-xs">Only for this chat. Empty fields use the model’s defaults.</p>
      </div>
      <div className="flex flex-col gap-4 px-4 py-3.5">
        <Field
          label="System prompt"
          changed={current.systemPrompt !== null}
          onReset={() => set({ systemPrompt: null })}
          render={(id) => (
            <Textarea
              id={id}
              key={current.systemPrompt ?? ''}
              defaultValue={current.systemPrompt ?? ''}
              placeholder="Your custom instructions apply"
              rows={3}
              className="max-h-40 text-sm"
              onBlur={(event) => {
                const value = event.currentTarget.value.trim();
                if (value !== (current.systemPrompt ?? '')) set({ systemPrompt: value || null });
              }}
            />
          )}
        />
        <div className="grid grid-cols-2 gap-3">
          <NumberField
            label="Temperature"
            value={current.temperature}
            placeholder="Default"
            min={0}
            max={2}
            step={0.1}
            onChange={(temperature) => set({ temperature })}
          />
          <NumberField
            label="Max tokens"
            value={current.maxTokens}
            placeholder="No limit"
            min={1}
            step={1}
            integer
            onChange={(maxTokens) => set({ maxTokens })}
          />
        </div>
        <NumberField
          label="Context length"
          value={current.contextLength}
          placeholder={model?.maxContextLength ? `Up to ${formatCount(model.maxContextLength)}` : 'Model default'}
          min={512}
          max={model?.maxContextLength ?? undefined}
          step={1}
          integer
          hint="A change reloads the model on your next message."
          onChange={(contextLength) => set({ contextLength })}
        />
        {ghost ? (
          <p className="text-faint text-xs">
            An incognito chat recalls nothing from other chats, sees no memories and never searches the web.
          </p>
        ) : chat?.sealed ? (
          <p className="text-faint text-xs">
            A sealed chat recalls nothing from other chats and can’t save memories, but it sees the ones you have. It
            never searches the web.
          </p>
        ) : (
          <>
            <div className="flex items-center justify-between gap-4">
              <div>
                <div className="text-fg text-sm">Recall past chats</div>
                <div className="mt-0.5 text-faint text-xs">
                  {recallEverywhere ? (
                    'Give the model relevant snippets from other chats.'
                  ) : (
                    <>
                      Off for every chat.{' '}
                      <button
                        type="button"
                        onClick={() => navigate({ name: 'settings', section: 'search' })}
                        className="text-fg-2 underline decoration-border-strong underline-offset-2 hover:text-fg"
                      >
                        Turn it on in Settings
                      </button>
                    </>
                  )}
                </div>
              </div>
              <Switch
                label="Recall past chats"
                checked={recallEverywhere && current.recallEnabled}
                disabled={!recallEverywhere}
                onCheckedChange={(recallEnabled) => set({ recallEnabled })}
              />
            </div>
            <div className="flex items-center justify-between gap-4">
              <div>
                <div className="text-fg text-sm">Web search</div>
                <div className="mt-0.5 text-faint text-xs">
                  Let the model search the web. The searches it writes go to Exa (exa.ai), which sees them and your IP
                  address. They can repeat words from this chat.
                </div>
              </div>
              <Switch
                label="Web search"
                checked={webSearchOn(current)}
                onCheckedChange={(webSearch) => set({ webSearch })}
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function Field({
  label,
  changed,
  onReset,
  render,
}: {
  label: string;
  changed: boolean;
  onReset: () => void;
  render: (id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div>
      <div className="mb-1.5 flex h-5 items-center justify-between">
        <label htmlFor={id} className="text-fg-2 text-xs">
          {label}
        </label>
        {changed && (
          <Tip label="Reset to default">
            <button
              type="button"
              onClick={onReset}
              aria-label={`Reset ${label.toLowerCase()} to default`}
              className="flex size-5 items-center justify-center rounded-[5px] text-faint hover:bg-surface-3 hover:text-fg"
            >
              <RotateCcw size={12} strokeWidth={1.75} aria-hidden />
            </button>
          </Tip>
        )}
      </div>
      {render(id)}
    </div>
  );
}

function NumberField({
  label,
  value,
  placeholder,
  min,
  max,
  step,
  integer = false,
  hint,
  onChange,
}: {
  label: string;
  value: number | null;
  placeholder: string;
  min: number;
  max?: number;
  step: number;
  integer?: boolean;
  hint?: string;
  onChange: (value: number | null) => void;
}) {
  const [invalid, setInvalid] = useState(false);
  const commit = (raw: string) => {
    if (raw.trim() === '') {
      setInvalid(false);
      if (value !== null) onChange(null);
      return;
    }
    const parsed = Number(raw);
    const ok =
      Number.isFinite(parsed) &&
      parsed >= min &&
      (max === undefined || parsed <= max) &&
      (!integer || Number.isInteger(parsed));
    setInvalid(!ok);
    if (ok && parsed !== value) onChange(parsed);
  };
  return (
    <Field
      label={label}
      changed={value !== null}
      onReset={() => {
        setInvalid(false);
        onChange(null);
      }}
      render={(id) => (
        <>
          <Input
            id={id}
            key={value ?? 'default'}
            type="number"
            inputMode="decimal"
            defaultValue={value ?? ''}
            placeholder={placeholder}
            min={min}
            max={max}
            step={step}
            aria-invalid={invalid || undefined}
            className="h-8 text-sm tabular-nums"
            onBlur={(event) => commit(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commit(event.currentTarget.value);
            }}
          />
          {invalid ? (
            <p className="mt-1 text-danger-fg text-xs">
              {integer ? 'Use a whole number' : 'Use a number'} from {min}
              {max !== undefined ? ` to ${formatCount(max)}` : ' up'}.
            </p>
          ) : (
            hint && <p className="mt-1 text-faint text-xs">{hint}</p>
          )}
        </>
      )}
    />
  );
}
