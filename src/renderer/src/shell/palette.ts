import type { ChatSummary, MessageSearchHit, Project } from '../../../shared/types';
import type { Action } from '../lib/actions';

const MAX_CHATS = 6;
const MAX_PROJECTS = 4;

/** Projects whose names hold every word typed, the ones whose name starts with the first word first. */
export function matchingProjects(projects: Project[], query: string): Project[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const first = words[0] ?? '';
  return projects
    .filter((project) => words.every((word) => project.name.toLowerCase().includes(word)))
    .sort(
      (a, b) =>
        Number(!a.name.toLowerCase().startsWith(first)) - Number(!b.name.toLowerCase().startsWith(first)) ||
        b.updatedAt - a.updatedAt,
    )
    .slice(0, MAX_PROJECTS);
}

/**
 * Chats whose titles hold every word typed. The ones already listed here come first, newest first, so
 * the top row is there the moment a key is pressed and does not move when main's answer lands; main's
 * finds (chats not loaded here) follow.
 */
export function matchingChats(known: ChatSummary[], query: string, found: ChatSummary[]): ChatSummary[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const local = known
    .filter((chat) => !chat.archived && words.every((word) => chat.title.toLowerCase().includes(word)))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const seen = new Set<string>();
  const out: ChatSummary[] = [];
  for (const chat of [...local, ...found]) {
    if (seen.has(chat.id) || out.length >= MAX_CHATS) continue;
    seen.add(chat.id);
    out.push(chat);
  }
  return out;
}

/**
 * The highlighted row follows the item the person moved to, not its position, so results arriving
 * while they choose cannot slide another row under Enter. Until they move, it is the first row.
 */
export function activeIndex(keys: string[], activeKey: string | null): number {
  if (keys.length === 0) return -1;
  const index = activeKey === null ? -1 : keys.indexOf(activeKey);
  return index === -1 ? 0 : index;
}

/**
 * A chat's title is its first message until renamed, so that message matches whenever the title does.
 * With the chat already listed above, the row would only repeat it.
 */
export function withoutTitleEchoes(messages: MessageSearchHit[], chats: ChatSummary[]): MessageSearchHit[] {
  const titles = new Map(chats.map((chat) => [chat.id, chat.title.replace(/…$/, '').trim()]));
  return messages.filter((hit) => {
    const title = titles.get(hit.chatId);
    return !(hit.role === 'user' && title && hit.snippet.trim().startsWith(title));
  });
}

/**
 * Typing a command's own name ("settings", "lock", "export") means the command, so it goes above
 * chats and messages that only mention the word; matched by a keyword alone, it waits below them.
 */
export function namesAction(actions: Action[], query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return false;
  return actions.some((action) => {
    const title = action.title.toLowerCase().split(/[\s,.…]+/);
    return words.every((word) => title.some((part) => part.startsWith(word)));
  });
}
