import { call } from '../ipc';
import { drafts } from '../lib/drafts';
import { createReplyQueue } from '../lib/queue';
import { sendMessage, stopGeneration } from './conversations';
import { generationFor } from './live';

export const replyQueue = createReplyQueue({
  drafts,
  streaming: (chatId) => generationFor(chatId) !== null,
  send: (chatId, message) =>
    sendMessage(
      chatId,
      message.text.trim(),
      message.attachments.map((attachment) => attachment.id),
      true,
    ),
  stop: (chatId) => stopGeneration(chatId),
  discard: (attachments) => {
    for (const attachment of attachments) {
      // One main could not remove is pruned at the next unlock, or goes with an incognito chat.
      call('attachments:remove', { attachmentId: attachment.id }).catch(() => {});
    }
  },
});
