import type { GenerationDelta, Id } from '../../../shared/types';

/** What the renderer knows about a reply while it is being written. */
export interface LiveReply {
  generationId: Id;
  chatId: Id;
  messageId: Id;
  content: string;
  reasoning: string;
  reasoningStartedAt: number | null;
  reasoningEndedAt: number | null;
}

export type LiveReplies = Readonly<Record<Id, LiveReply>>;

export function startReply(
  replies: LiveReplies,
  reply: Pick<LiveReply, 'generationId' | 'chatId' | 'messageId'> & { content?: string; reasoning?: string },
): LiveReplies {
  if (replies[reply.messageId]) return replies;
  return {
    ...replies,
    [reply.messageId]: {
      content: '',
      reasoning: '',
      reasoningStartedAt: null,
      reasoningEndedAt: null,
      ...reply,
    },
  };
}

/**
 * Applies one frame's worth of deltas in a single pass, so a burst of tokens costs one state change.
 * A delta for a reply this renderer never saw start (it began before a reload) opens one from nothing.
 */
export function applyDeltas(replies: LiveReplies, deltas: readonly GenerationDelta[], now: number): LiveReplies {
  if (deltas.length === 0) return replies;
  const next: Record<Id, LiveReply> = { ...replies };
  for (const delta of deltas) {
    const current = next[delta.messageId] ?? {
      generationId: delta.generationId,
      chatId: delta.chatId,
      messageId: delta.messageId,
      content: '',
      reasoning: '',
      reasoningStartedAt: null,
      reasoningEndedAt: null,
    };
    const reasoningStartedAt = current.reasoningStartedAt ?? (delta.reasoning ? now : null);
    const reasoningEndedAt =
      current.reasoningEndedAt ?? (reasoningStartedAt !== null && delta.content && !delta.reasoning ? now : null);
    next[delta.messageId] = {
      ...current,
      content: current.content + delta.content,
      reasoning: current.reasoning + delta.reasoning,
      reasoningStartedAt,
      reasoningEndedAt,
    };
  }
  return next;
}

export function endReply(replies: LiveReplies, messageId: Id): LiveReplies {
  if (!replies[messageId]) return replies;
  const next = { ...replies };
  delete next[messageId];
  return next;
}

/**
 * Collects items and hands them over once per animation frame. Tokens arrive far faster than the
 * screen refreshes; rendering each one would re-typeset the reply dozens of times a frame.
 */
export function createFrameBatcher<T>(
  flush: (items: T[]) => void,
  schedule: (callback: () => void) => void = (callback) => requestAnimationFrame(callback),
): { push(item: T): void; flushNow(): void } {
  let pending: T[] = [];
  let scheduled = false;
  const run = () => {
    scheduled = false;
    if (pending.length === 0) return;
    const items = pending;
    pending = [];
    flush(items);
  };
  return {
    push(item) {
      pending.push(item);
      if (scheduled) return;
      scheduled = true;
      schedule(run);
    },
    flushNow: run,
  };
}
