import { ATTACHMENT_LIMITS, type Id } from '../../../shared/types';
import { call, errorMessage } from '../ipc';
import { drafts } from '../lib/drafts';
import { createStore } from '../lib/store';
import { ensureChat } from './chat-settings';
import { finishRecording, RecordingError, recording, startRecording } from './recorder';

export interface AttachProblem {
  title: string;
  details: string[];
}

/** What went wrong with the last attempt to attach files, per chat, shown under its composer until dismissed. */
export const attachProblems = createStore<Record<Id, AttachProblem>>({});

// Checked here too so a dropped video is refused before the renderer reads it all into memory to send
// it. The kind is only known once main sniffs the bytes, so this is the largest any kind may be.
export const MAX_FILE_BYTES = Math.max(
  ATTACHMENT_LIMITS.imageBytes,
  ATTACHMENT_LIMITS.textBytes,
  ATTACHMENT_LIMITS.pdfBytes,
  ATTACHMENT_LIMITS.audioBytes,
);
const MAX_PER_MESSAGE = ATTACHMENT_LIMITS.perMessage;

export function setAttachProblem(chatId: Id, problem: AttachProblem | null) {
  attachProblems.set((state) => {
    if (!problem && !state[chatId]) return state;
    const next = { ...state };
    if (problem) next[chatId] = problem;
    else delete next[chatId];
    return next;
  });
}

function tooMany(already: number): AttachProblem {
  return {
    title: 'Nothing was attached.',
    details: [
      `A message can have at most ${MAX_PER_MESSAGE} files${already > 0 ? `, and this one has ${already}` : ''}.`,
    ],
  };
}

/** For drag and drop and paste: each file is added on its own, so one main refuses does not stop the rest. */
export async function attachFiles(chatId: Id | null, files: File[]) {
  if (files.length === 0) return;
  const already = chatId ? drafts.get(chatId).attachments.length : 0;
  const id = await ensureChat(chatId);
  if (!id) return;
  setAttachProblem(id, null);
  if (already + files.length > MAX_PER_MESSAGE) {
    setAttachProblem(id, tooMany(already));
    return;
  }
  const failed: string[] = [];
  for (const file of files) {
    const name = file.name || 'Pasted image';
    if (file.size > MAX_FILE_BYTES) {
      failed.push(`“${name}” is ${megabytes(file.size)}; files can be at most ${megabytes(MAX_FILE_BYTES)}.`);
      continue;
    }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const meta = await call('attachments:add', {
        chatId: id,
        name,
        mimeType: file.type || 'application/octet-stream',
        bytes,
      });
      drafts.addAttachments(id, [meta]);
    } catch (error) {
      failed.push(sentence(errorMessage(error)));
    }
  }
  if (failed.length > 0) {
    const title =
      failed.length === files.length
        ? files.length === 1
          ? 'Couldn’t attach that file.'
          : 'None of those files were attached.'
        : failed.length === 1
          ? 'One of those files wasn’t attached.'
          : `${failed.length} of those files weren’t attached.`;
    setAttachProblem(id, { title, details: failed });
  }
}

/** The open panel: main adds all the chosen files or, if one cannot be attached, none of them. */
export async function pickFiles(chatId: Id | null) {
  const id = await ensureChat(chatId);
  if (!id) return;
  setAttachProblem(id, null);
  const already = drafts.get(id).attachments.length;
  if (already >= MAX_PER_MESSAGE) {
    setAttachProblem(id, tooMany(already));
    return;
  }
  try {
    const picked = await call('attachments:pick', { chatId: id });
    if (already + picked.length > MAX_PER_MESSAGE) {
      // Whatever cannot be removed now is never sent, and main prunes unsent files on the next unlock.
      for (const meta of picked) void call('attachments:remove', { attachmentId: meta.id }).catch(() => {});
      setAttachProblem(id, tooMany(already));
      return;
    }
    drafts.addAttachments(id, picked);
  } catch (error) {
    setAttachProblem(id, { title: 'Nothing was attached.', details: [sentence(errorMessage(error))] });
  }
}

/**
 * Starts recording a message for this chat (made now if it is a new one, as attaching a file makes it).
 * Stopping, or reaching the longest a recording may be, attaches it to the draft like any other file.
 */
export async function recordAudio(chatId: Id | null) {
  if (recording.get()) return;
  const id = await ensureChat(chatId);
  if (!id) return;
  setAttachProblem(id, null);
  const already = drafts.get(id).attachments.length;
  if (already >= MAX_PER_MESSAGE) {
    setAttachProblem(id, tooMany(already));
    return;
  }
  try {
    await startRecording(id, () => void attachRecording());
  } catch (error) {
    const detail = error instanceof RecordingError ? error.message : 'The microphone couldn’t be started.';
    setAttachProblem(id, { title: 'Couldn’t record.', details: [detail] });
  }
}

/** Stops the recording in progress and attaches it to its chat's draft. */
export async function attachRecording() {
  const chatId = recording.get()?.chatId;
  if (!chatId) return;
  const bytes = await finishRecording();
  if (!bytes) return;
  const time = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  await attachFiles(chatId, [new File([bytes], `Recording ${time.replaceAll(':', '.')}.wav`, { type: 'audio/wav' })]);
}

// As main words it, so a file refused here reads the same as one main refuses.
const megabytes = (bytes: number) => `${(bytes / 2 ** 20).toFixed(bytes < 10 * 2 ** 20 ? 1 : 0)} MB`;

/** Main's messages are sentences, some without their full stop. */
const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);
