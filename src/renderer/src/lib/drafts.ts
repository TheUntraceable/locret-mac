import type { AttachmentMeta, Id } from '../../../shared/types';

export interface Draft {
  text: string;
  attachments: AttachmentMeta[];
}

/** The draft of a chat that does not exist yet. */
export const NEW_CHAT_DRAFT = 'new';

// Frozen because every chat without a draft shares it.
const EMPTY: Draft = Object.freeze({ text: '', attachments: Object.freeze([]) as unknown as AttachmentMeta[] });

/**
 * Unsent text per chat. Held in memory only: a lock discards the renderer, and with it every
 * draft, which is the point; nothing typed is ever written to disk from here.
 */
export function createDrafts() {
  const drafts = new Map<string, Draft>();
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };

  const put = (key: string, draft: Draft) => {
    if (draft.text === '' && draft.attachments.length === 0) drafts.delete(key);
    else drafts.set(key, draft);
    changed();
  };

  return {
    /** The same object until that draft changes, so it can be read straight from React. */
    get: (key: string): Draft => drafts.get(key) ?? EMPTY,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setText(key: string, text: string) {
      put(key, { ...(drafts.get(key) ?? EMPTY), text });
    },
    addAttachments(key: string, attachments: AttachmentMeta[]) {
      const draft = drafts.get(key) ?? EMPTY;
      put(key, { ...draft, attachments: [...draft.attachments, ...attachments] });
    },
    removeAttachment(key: string, attachmentId: Id) {
      const draft = drafts.get(key) ?? EMPTY;
      put(key, { ...draft, attachments: draft.attachments.filter((attachment) => attachment.id !== attachmentId) });
    },
    clear(key: string) {
      if (drafts.delete(key)) changed();
    },
    /** A new chat's draft becomes that chat's once the chat has been created. */
    move(from: string, to: string) {
      const draft = drafts.get(from);
      if (!draft) return;
      drafts.delete(from);
      put(to, draft);
    },
  };
}

export type Drafts = ReturnType<typeof createDrafts>;

export const drafts = createDrafts();
