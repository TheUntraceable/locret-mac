import { Dialog } from '@base-ui/react/dialog';
import { FileText, Pause, Play, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { AttachmentMeta, Id } from '../../../shared/types';
import { ICON_SM } from '../components/ui/icon';
import { call } from '../ipc';
import { formatBytes } from '../lib/format';
import { createStore, useStore } from '../lib/store';
import { formatDuration } from './wav';

// Object URLs for attachment images and recordings, made once per attachment for the life of this page.
// They point at memory only; a lock discards the page and every URL with it.
const urls = new Map<Id, Promise<string>>();

function objectUrl(attachment: AttachmentMeta): Promise<string> {
  let url = urls.get(attachment.id);
  if (!url) {
    url = call('attachments:get', { attachmentId: attachment.id }).then(({ bytes }) =>
      URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: attachment.mimeType })),
    );
    urls.set(attachment.id, url);
    url.catch(() => urls.delete(attachment.id));
  }
  return url;
}

function useImageUrl(attachment: AttachmentMeta): string | null | 'failed' {
  const [url, setUrl] = useState<string | null | 'failed'>(null);
  useEffect(() => {
    let live = true;
    objectUrl(attachment).then(
      (value) => live && setUrl(value),
      () => live && setUrl('failed'),
    );
    return () => {
      live = false;
    };
  }, [attachment]);
  return url;
}

// One recording plays at a time; starting another, or pressing the one playing, stops it.
const nowPlaying = createStore<Id | null>(null);
let player: HTMLAudioElement | null = null;

function stopPlayback(): void {
  player?.pause();
  player = null;
  nowPlaying.set(null);
}

async function togglePlayback(attachment: AttachmentMeta): Promise<void> {
  if (nowPlaying.get() === attachment.id) {
    stopPlayback();
    return;
  }
  stopPlayback();
  nowPlaying.set(attachment.id);
  try {
    const audio = new Audio(await objectUrl(attachment));
    // Stopped, or another started, while the recording was fetched from the vault.
    if (nowPlaying.get() !== attachment.id) return;
    player = audio;
    audio.addEventListener('ended', () => {
      if (player === audio) stopPlayback();
    });
    await audio.play();
  } catch {
    if (nowPlaying.get() === attachment.id) stopPlayback();
  }
}

function PlayButton({ attachment }: { attachment: AttachmentMeta }) {
  const playing = useStore(nowPlaying, (id) => id === attachment.id);
  useEffect(
    () => () => {
      if (nowPlaying.get() === attachment.id) stopPlayback();
    },
    [attachment.id],
  );
  return (
    <button
      type="button"
      aria-label={playing ? `Stop ${attachment.name}` : `Play ${attachment.name}`}
      aria-pressed={playing}
      onClick={() => void togglePlayback(attachment)}
      className="no-drag flex size-7 shrink-0 items-center justify-center rounded-[6px] bg-surface-3 text-fg-2 hover:text-fg"
    >
      {playing ? (
        <Pause size={12} strokeWidth={0} fill="currentColor" aria-hidden />
      ) : (
        <Play size={12} strokeWidth={0} fill="currentColor" aria-hidden className="translate-x-px" />
      )}
    </button>
  );
}

function describe(attachment: AttachmentMeta): string {
  const parts = [formatBytes(attachment.sizeBytes)];
  if (attachment.durationMs !== null) parts.unshift(formatDuration(attachment.durationMs));
  if (attachment.pageCount) parts.push(`${attachment.pageCount} ${attachment.pageCount === 1 ? 'page' : 'pages'}`);
  return parts.join(' · ');
}

function ImageThumb({ attachment, size }: { attachment: AttachmentMeta; size: 'chip' | 'message' }) {
  const url = useImageUrl(attachment);
  const box = size === 'chip' ? 'size-9 rounded-[6px]' : 'h-28 max-w-56 min-w-20 rounded-control';
  if (url === null || url === 'failed') {
    return (
      <div
        className={`${box} ${size === 'message' ? 'w-40' : ''} flex items-center justify-center border border-border bg-surface-2 text-faint text-xs`}
      >
        {url === 'failed' ? 'Can’t show' : ''}
      </div>
    );
  }
  return (
    <img src={url} alt={attachment.name} draggable={false} className={`${box} border border-border object-cover`} />
  );
}

/** An image opens larger in a lightbox; a recording plays; other files show their name and size. */
export function MessageAttachments({ attachments }: { attachments: AttachmentMeta[] }) {
  return (
    <div className="flex max-w-[72%] flex-wrap justify-end gap-2">
      {attachments.map((attachment) =>
        attachment.kind === 'image' ? (
          <ImageViewer key={attachment.id} attachment={attachment} />
        ) : (
          <FileChip key={attachment.id} attachment={attachment} />
        ),
      )}
    </div>
  );
}

function ImageViewer({ attachment }: { attachment: AttachmentMeta }) {
  const url = useImageUrl(attachment);
  return (
    <Dialog.Root>
      <Dialog.Trigger className="no-drag rounded-control" aria-label={`Open ${attachment.name}`}>
        <ImageThumb attachment={attachment} size="message" />
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-50 bg-bg/85 transition-opacity duration-(--duration-base) data-ending-style:opacity-0 data-starting-style:opacity-0" />
        <Dialog.Popup className="pop fixed inset-0 z-50 flex flex-col items-center justify-center gap-3 p-10 outline-none [--transform-origin:center]">
          <Dialog.Title className="sr-only">{attachment.name}</Dialog.Title>
          {typeof url === 'string' && url !== 'failed' && (
            <img
              src={url}
              alt={attachment.name}
              className="max-h-[calc(100%-48px)] max-w-full rounded-control border border-border object-contain"
            />
          )}
          <div className="flex items-center gap-3 text-muted text-sm">
            <span className="text-fg-2">{attachment.name}</span>
            <span>{formatBytes(attachment.sizeBytes)}</span>
            <Dialog.Close className="rounded-control px-2 py-1 text-fg hover:bg-surface-2">Close</Dialog.Close>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function FileChip({ attachment, onRemove }: { attachment: AttachmentMeta; onRemove?: () => void }) {
  return (
    <div className="flex h-11 max-w-64 items-center gap-2.5 rounded-control border border-border bg-surface pr-2 pl-2.5">
      {attachment.kind === 'image' ? (
        <ImageThumb attachment={attachment} size="chip" />
      ) : attachment.kind === 'audio' ? (
        <PlayButton attachment={attachment} />
      ) : (
        <div className="flex size-7 shrink-0 items-center justify-center rounded-[6px] bg-surface-3 text-muted">
          <FileText {...ICON_SM} />
        </div>
      )}
      <div className="min-w-0 flex-1 pr-1">
        <div className="truncate text-fg text-sm leading-4">{attachment.name}</div>
        <div className="mt-0.5 truncate text-faint text-xs">{describe(attachment)}</div>
      </div>
      {onRemove && (
        <button
          type="button"
          onClick={onRemove}
          aria-label={`Remove ${attachment.name}`}
          className="flex size-6 shrink-0 items-center justify-center rounded-[6px] text-faint hover:bg-surface-3 hover:text-fg"
        >
          <X {...ICON_SM} />
        </button>
      )}
    </div>
  );
}
