import { call, on } from '../ipc';
import { applyChatChanged, chats, loadChatList } from './chats';
import { activeGenerations, conversations } from './conversations';
import { applyMemorySaved, applyRecall, applyWebSearch, finishReply, live, pushDelta, resumeReply } from './live';
import {
  applyDownloadChanged,
  applyDownloadProgress,
  applySignIn,
  loadDownloads,
  loadHfAccount,
  loadInstalled,
  loadRuntime,
  loadSearchStatus,
  loadSystem,
  setInstalled,
  setRuntime,
  setSearchStatus,
} from './models';
import { applyProjectChanged, loadProjects } from './projects';
import { replyQueue } from './queue';
import { applySealedChanged, loadSealed } from './sealed';
import { loadSettings, setSettings } from './settings';
import { loadVoice, stopSpeechElsewhere } from './speech';
import { openChat, ui } from './ui';

export function subscribeToMain(): () => void {
  const unsubscribe = [
    on('settings:changed', setSettings),
    on('models:changed', setInstalled),
    on('models:runtime', setRuntime),
    on('downloads:progress', applyDownloadProgress),
    on('downloads:changed', applyDownloadChanged),
    on('hf:sign-in', applySignIn),
    on('chats:changed', applyChatChanged),
    on('projects:changed', applyProjectChanged),
    on('sealed:changed', applySealedChanged),
    on('generation:delta', pushDelta),
    on('generation:recall', applyRecall),
    on('generation:memory-saved', applyMemorySaved),
    on('generation:web-search', applyWebSearch),
    on('generation:finished', finishReply),
    // After finishReply, so the reply no longer counts as being written when the next message goes.
    on('generation:finished', ({ chatId, message }) => replyQueue.finished(chatId, message.status)),
    on('search:status', setSearchStatus),
    ui.subscribe(stopSpeechElsewhere),
  ];
  return () => {
    for (const off of unsubscribe) off();
  };
}

async function loadActiveGenerations() {
  try {
    for (const generation of await call('generation:active')) {
      activeGenerations.set(generation.messageId, generation.generationId);
      resumeReply(generation.generationId, generation.chatId, generation.messageId);
    }
  } catch {
    // Without it, replies already running show once their chat is opened or they finish.
  }
}

/**
 * Everything the shell shows, read fresh from main. Events were dropped while the vault was locked,
 * so nothing from before can be trusted; a lock also discarded this whole page, so this runs once
 * per unlock (and again after an import replaced the vault).
 */
export async function loadSession({ land = true } = {}) {
  conversations.set({});
  live.set({});
  activeGenerations.clear();
  await Promise.all([
    loadActiveGenerations(),
    loadSettings(),
    loadChatList('starred'),
    loadChatList('recents'),
    loadProjects(),
    loadSealed(),
    loadInstalled(),
    loadRuntime(),
    loadDownloads(),
    loadHfAccount(),
    loadSearchStatus(),
    loadSystem(),
    loadVoice(),
  ]);
  if (land) landInContext();
}

// A returning person lands where they were most likely working: a reply still being written, or
// else the chat they touched last.
function landInContext() {
  const route = ui.get().route;
  if (route.name !== 'chat' || route.chatId !== null) return;
  const running = Object.values(live.get())[0];
  if (running) {
    openChat(running.chatId);
    return;
  }
  const { byId, lists, projects } = chats.get();
  const latest = [...lists.starred.ids, ...lists.recents.ids, ...Object.values(projects).flatMap((list) => list.ids)]
    .map((id) => byId[id])
    .filter((chat) => chat !== undefined)
    .sort((a, b) => b.updatedAt - a.updatedAt)[0];
  if (latest) openChat(latest.id);
}
