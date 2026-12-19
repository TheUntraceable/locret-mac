import { describe, expect, test } from 'vitest';
import type { ChatSettings, Message, MessageStats } from '../../../shared/types';
import { replyNotes, thoughtMs } from './outcome';

const settings: ChatSettings = {
  modelId: null,
  systemPrompt: null,
  temperature: null,
  maxTokens: null,
  contextLength: null,
  recallEnabled: true,
};

const stats = (extra: Partial<MessageStats> = {}): MessageStats => ({
  modelId: 'm',
  modelName: 'Model',
  promptTokens: 10,
  completionTokens: 10,
  reasoningTokens: null,
  tokensPerSecond: 10,
  timeToFirstTokenMs: 100,
  durationMs: 1000,
  stopReason: 'end',
  ...extra,
});

const reply = (extra: Partial<Message> = {}): Message => ({
  id: 'r',
  chatId: 'c',
  parentId: 'u',
  role: 'assistant',
  content: 'An answer.',
  reasoning: null,
  status: 'complete',
  error: null,
  createdAt: 0,
  siblings: { ids: ['r'], index: 0 },
  attachments: [],
  stats: stats(),
  recall: [],
  savedMemories: [],
  webSearches: [],
  ...extra,
});

const texts = (message: Message, chat = settings, canThink = true) =>
  replyNotes(message, chat, canThink).map((note) => note.text);

describe('replyNotes', () => {
  test('a reply that ended normally says nothing', () => {
    expect(replyNotes(reply(), settings, true)).toEqual([]);
  });

  test('a stop during thinking says so, rather than that it never began', () => {
    expect(texts(reply({ status: 'stopped', content: '', reasoning: 'Hmm' }))).toEqual(['Stopped while thinking.']);
    expect(texts(reply({ status: 'stopped', content: '' }))).toEqual(['Stopped before it began.']);
  });

  test('the token limit hit while thinking offers Retry, turning thinking off and the setting to raise', () => {
    const message = reply({ content: '', reasoning: 'Thinking…', stats: stats({ stopReason: 'max-tokens' }) });
    const [note] = replyNotes(message, { ...settings, maxTokens: 512 }, true);
    expect(note?.text).toBe(
      'Stopped at the token limit while thinking, before it answered. Raise max tokens (now 512) in chat settings for a longer reply.',
    );
    expect(note?.retry).toBe(true);
    expect(note?.thinkingOff).toBe(true);
  });

  test('turning thinking off is not offered when it is already off or the model cannot think', () => {
    const message = reply({ content: '', reasoning: 'Thinking…', stats: stats({ stopReason: 'max-tokens' }) });
    expect(replyNotes(message, { ...settings, thinking: false }, true)[0]?.thinkingOff).toBe(false);
    expect(replyNotes(message, settings, false)[0]?.thinkingOff).toBe(false);
  });

  test('an answer cut at the token limit says where it stopped', () => {
    const message = reply({ stats: stats({ stopReason: 'max-tokens' }) });
    expect(texts(message)[0]).toMatch(/^Stopped at the token limit\. A longer context/);
  });

  test('a finished reply with thinking and no answer is not left as a blank gap', () => {
    expect(texts(reply({ content: '  ', reasoning: 'Thinking…' }))).toEqual([
      'It thought it through but gave no answer.',
    ]);
    expect(texts(reply({ content: '' }))).toEqual(['The model sent back an empty reply.']);
  });

  test('messages left out of the context are mentioned quietly, without a Retry', () => {
    const notes = replyNotes(reply({ stats: stats({ omittedMessages: 6 }) }), settings, true);
    expect(notes).toEqual([
      {
        tone: 'muted',
        text: 'The first 6 messages of this chat no longer fit in the model’s context, so it didn’t see them. A longer context in chat settings lets it see more.',
        retry: false,
        thinkingOff: false,
      },
    ]);
    expect(replyNotes(reply({ stats: stats({ omittedMessages: 0 }) }), settings, true)).toEqual([]);
  });

  test('a reply written without the web search the chat asked for says why', () => {
    expect(texts(reply({ stats: stats({ webSearchUnavailable: true }) }))).toEqual([
      'Web search is on for this chat, but Model can’t use tools, so it answered without searching.',
    ]);
  });

  test('a failure gives main’s reason as a sentence', () => {
    expect(texts(reply({ status: 'error', content: '', error: 'The model could not be loaded' }))).toEqual([
      'This reply failed. The model could not be loaded.',
    ]);
  });

  test('a reply still being written has no notes', () => {
    expect(replyNotes(reply({ status: 'streaming', content: '' }), settings, true)).toEqual([]);
  });
});

describe('thoughtMs', () => {
  test('main’s stored measure comes first, then the one taken here, then none', () => {
    expect(thoughtMs(reply({ stats: stats({ reasoningMs: 4_000 }) }), 9_000)).toBe(4_000);
    expect(thoughtMs(reply({ stats: stats({ reasoningMs: null }) }), 9_000)).toBe(9_000);
    expect(thoughtMs(reply({ stats: null }), undefined)).toBeNull();
  });
});
