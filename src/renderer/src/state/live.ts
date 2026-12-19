import type {
  GenerationDelta,
  GenerationFinished,
  GenerationMemorySaved,
  GenerationRecall,
  GenerationWebSearch,
  Id,
  Message,
  StartedGeneration,
} from '../../../shared/types';
import { replaceMessage } from '../lib/branches';
import { createStore, useStore } from '../lib/store';
import { applyDeltas, createFrameBatcher, endReply, type LiveReplies, startReply } from '../lib/stream';
import { conversations } from './conversations';

export const live = createStore<LiveReplies>({});

/**
 * How long each reply thought for, measured here from the first reasoning token to the first
 * answer token. Main does not store it, so replies finished before this session say "Thought process".
 */
export const thinkingTimes = new Map<Id, number>();

const batcher = createFrameBatcher<GenerationDelta>((deltas) => {
  live.set((replies) => applyDeltas(replies, deltas, performance.now()));
});

export const pushDelta = (delta: GenerationDelta) => batcher.push(delta);

export function trackStarted(started: StartedGeneration) {
  live.set((replies) =>
    startReply(replies, {
      generationId: started.generationId,
      chatId: started.chatId,
      messageId: started.assistantMessage.id,
    }),
  );
}

/** A reply already running when this page loaded: what main stored so far is where the stream picks up. */
export function resumeReply(generationId: Id, chatId: Id, messageId: Id, content = '', reasoning = '') {
  live.set((replies) => {
    const current = replies[messageId];
    const reply = current ?? { generationId, chatId, messageId, reasoningStartedAt: null, reasoningEndedAt: null };
    return { ...replies, [messageId]: { ...reply, content, reasoning } };
  });
}

function updateMessage(chatId: Id, messageId: Id, update: (message: Message) => Message) {
  conversations.set((state) => {
    const conversation = state[chatId];
    const message = conversation?.messages.find((candidate) => candidate.id === messageId);
    if (!conversation || !message) return state;
    return {
      ...state,
      [chatId]: { ...conversation, messages: replaceMessage(conversation.messages, update(message)) },
    };
  });
}

export function finishReply({ chatId, message }: GenerationFinished) {
  batcher.flushNow();
  const reply = live.get()[message.id];
  if (reply?.reasoningStartedAt != null) {
    thinkingTimes.set(message.id, (reply.reasoningEndedAt ?? performance.now()) - reply.reasoningStartedAt);
  }
  // A memory the model was asked to save again is confirmed by the live event only; main's finished
  // message lists just the memories this reply created, so the ones shown while streaming are kept.
  updateMessage(chatId, message.id, (current) => ({
    ...message,
    savedMemories: [
      ...message.savedMemories,
      ...current.savedMemories.filter((live) => !message.savedMemories.some((saved) => saved.id === live.id)),
    ],
  }));
  live.set((replies) => endReply(replies, message.id));
}

export function applyRecall({ chatId, messageId, sources }: GenerationRecall) {
  updateMessage(chatId, messageId, (message) => ({ ...message, recall: sources }));
}

export function applyMemorySaved({ chatId, messageId, memory }: GenerationMemorySaved) {
  updateMessage(chatId, messageId, (message) => ({
    ...message,
    savedMemories: [...message.savedMemories.filter((item) => item.id !== memory.id), memory],
  }));
}

export function applyWebSearch({ chatId, messageId, search }: GenerationWebSearch) {
  updateMessage(chatId, messageId, (message) => {
    const known = message.webSearches.some((item) => item.id === search.id);
    return {
      ...message,
      webSearches: known
        ? message.webSearches.map((item) => (item.id === search.id ? search : item))
        : [...message.webSearches, search],
    };
  });
}

export const useLiveReply = (messageId: Id) => useStore(live, (replies) => replies[messageId]);

export function generationFor(chatId: Id): Id | null {
  for (const reply of Object.values(live.get())) if (reply.chatId === chatId) return reply.generationId;
  return null;
}

export const useGenerating = (chatId: Id | null) =>
  useStore(live, (replies) => chatId !== null && Object.values(replies).some((reply) => reply.chatId === chatId));
