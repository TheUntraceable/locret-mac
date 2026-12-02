import type { Id, Message, MessagePathPage, StartedGeneration } from '../../../shared/types';

export interface LoadedPath {
  messages: Message[];
  olderCursor: Id | null;
}

/** The sibling one step left or right of this version, or null at either end. */
export function siblingStep(message: Pick<Message, 'siblings'>, step: -1 | 1): Id | null {
  const { ids, index } = message.siblings;
  return ids[index + step] ?? null;
}

/**
 * Switching versions changes everything below the switched message and nothing above it. The page
 * main returns is only the newest end of the new path, so the older messages already loaded are kept
 * and the page is joined on below them.
 */
export function mergeBranchPage(current: LoadedPath, page: MessagePathPage, switchedId: Id): LoadedPath {
  const start = page.messages.findIndex((message) => message.id === switchedId);
  const switched = page.messages[start];
  if (!switched) return { messages: page.messages, olderCursor: page.olderCursor };
  const parentIndex =
    switched.parentId === null ? -1 : current.messages.findIndex((message) => message.id === switched.parentId);
  if (switched.parentId !== null && parentIndex === -1) {
    return { messages: page.messages, olderCursor: page.olderCursor };
  }
  return {
    messages: [...current.messages.slice(0, parentIndex + 1), ...page.messages.slice(start)],
    olderCursor: parentIndex >= 0 ? current.olderCursor : page.olderCursor,
  };
}

/**
 * Puts a just-started reply into the loaded path. `replaces` is the message the new one is a
 * sibling of (the edited user message or the retried reply); everything from it down is dropped,
 * because that branch is no longer the one shown.
 */
export function applyStarted(messages: Message[], started: StartedGeneration, replaces: Id | null): Message[] {
  const added = started.userMessage ? [started.userMessage, started.assistantMessage] : [started.assistantMessage];
  const cut = replaces === null ? -1 : messages.findIndex((message) => message.id === replaces);
  return [...(cut === -1 ? messages : messages.slice(0, cut)), ...added];
}

export function replaceMessage(messages: Message[], next: Message): Message[] {
  const index = messages.findIndex((message) => message.id === next.id);
  if (index === -1) return messages;
  const copy = messages.slice();
  copy[index] = next;
  return copy;
}
