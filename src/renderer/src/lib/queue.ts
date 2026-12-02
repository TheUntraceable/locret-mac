import type { AttachmentMeta, Id, MessageStatus } from '../../../shared/types';
import type { Draft, Drafts } from './drafts';

export interface QueuedMessage extends Draft {
  id: string;
}

export interface ReplyQueueDeps {
  drafts: Drafts;
  /** Whether a reply is being written in the chat at this moment. */
  streaming: (chatId: Id) => boolean;
  /** Sends a message in the chat; false when main refused it (and the person was told). */
  send: (chatId: Id, message: Draft) => Promise<boolean>;
  stop: (chatId: Id) => Promise<void>;
  /** Files of a message removed from the queue: added to main but never to be sent. */
  discard: (attachments: AttachmentMeta[]) => void;
}

const EMPTY: readonly QueuedMessage[] = Object.freeze([]);

/**
 * Messages written while a reply streams, per chat, each sent when the reply before it finishes normally.
 * A reply that ends in an error, or is stopped, sends nothing more: the queue waits for the person. Held in
 * memory only, like drafts, so a lock discards it.
 */
export function createReplyQueue(deps: ReplyQueueDeps) {
  const queues = new Map<Id, readonly QueuedMessage[]>();
  /** A message to send once the reply stopped to make way for it has ended. */
  const sendingNow = new Map<Id, Draft>();
  /** Chats whose queue stopped moving: the reply before it did not finish, or main refused the next one. */
  const held = new Set<Id>();
  const listeners = new Set<() => void>();
  let lastId = 0;

  const changed = () => {
    for (const listener of listeners) listener();
  };
  const get = (chatId: Id): readonly QueuedMessage[] => queues.get(chatId) ?? EMPTY;
  const put = (chatId: Id, messages: readonly QueuedMessage[]) => {
    if (messages.length === 0 && !queues.has(chatId)) return;
    if (messages.length === 0) queues.delete(chatId);
    else queues.set(chatId, messages);
    changed();
  };
  const hold = (chatId: Id, on: boolean) => {
    if (held.has(chatId) === on) return;
    if (on) held.add(chatId);
    else held.delete(chatId);
    changed();
  };

  /** Back into the composer, oldest first, ahead of whatever is being written there now. */
  const restore = (chatId: Id, messages: Draft[]) => {
    const current = deps.drafts.get(chatId);
    const all = [...messages, current];
    deps.drafts.clear(chatId);
    deps.drafts.setText(
      chatId,
      all
        .map((message) => message.text.trim())
        .filter(Boolean)
        .join('\n\n'),
    );
    deps.drafts.addAttachments(
      chatId,
      all.flatMap((message) => message.attachments),
    );
  };

  const sendNext = (chatId: Id) => {
    hold(chatId, false);
    const [next, ...rest] = get(chatId);
    if (!next) return;
    put(chatId, rest);
    void deps.send(chatId, next).then((sent) => {
      if (sent) return;
      put(chatId, [next, ...get(chatId)]);
      hold(chatId, true);
    });
  };

  return {
    /** The same array until that chat's queue changes, so it can be read straight from React. */
    get,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Whether the queue is waiting for the person rather than for a reply. */
    waiting: (chatId: Id): boolean => held.has(chatId) && get(chatId).length > 0,
    /** For while a reply is being written: it goes when that reply, and any queued before it, are answered. */
    add(chatId: Id, message: Draft) {
      hold(chatId, false);
      put(chatId, [...get(chatId), { ...message, id: `queued-${++lastId}` }]);
    },
    remove(chatId: Id, messageId: string) {
      const removed = get(chatId).find((message) => message.id === messageId);
      if (!removed) return;
      put(
        chatId,
        get(chatId).filter((message) => message !== removed),
      );
      deps.discard(removed.attachments);
    },
    /** Sends the first queued message; for a queue left waiting after a reply that did not finish. */
    sendNext,
    /** Stop: the reply ends as stopped and the whole queue goes back to the composer to edit. */
    stop(chatId: Id): Promise<void> {
      const queued = get(chatId);
      put(chatId, EMPTY);
      if (queued.length > 0) restore(chatId, [...queued]);
      return deps.stop(chatId);
    },
    /** Send now: the reply ends as stopped and this message goes out ahead of the queue. */
    async sendNow(chatId: Id, message: Draft): Promise<void> {
      if (!deps.streaming(chatId)) {
        if (!(await deps.send(chatId, message))) restore(chatId, [message]);
        return;
      }
      sendingNow.set(chatId, message);
      await deps.stop(chatId);
    },
    /** A reply in this chat has ended, however it ended. */
    finished(chatId: Id, status: MessageStatus) {
      const now = sendingNow.get(chatId);
      if (now) {
        sendingNow.delete(chatId);
        void deps.send(chatId, now).then((sent) => {
          if (!sent) restore(chatId, [now]);
        });
        return;
      }
      if (status === 'complete') sendNext(chatId);
      else hold(chatId, true);
    },
    /** The chat is gone (deleted, or left while incognito). */
    clear(chatId: Id) {
      sendingNow.delete(chatId);
      hold(chatId, false);
      put(chatId, EMPTY);
    },
  };
}

export type ReplyQueue = ReturnType<typeof createReplyQueue>;
