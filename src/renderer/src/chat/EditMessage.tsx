import { useEffect, useRef, useState } from 'react';
import type { Message } from '../../../shared/types';
import { Button } from '../components/ui/button';
import { editMessage } from '../state/conversations';
import { useGenerating } from '../state/live';
import { FileChip } from './attachments';

/** Editing adds a new version of the message beside the old one and writes a new reply to it. */
export function EditMessage({ message, onDone }: { message: Message; onDone: () => void }) {
  const [text, setText] = useState(message.content);
  const [attachments, setAttachments] = useState(message.attachments);
  const [saving, setSaving] = useState(false);
  const generating = useGenerating(message.chatId);
  const field = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const element = field.current;
    if (!element) return;
    element.focus();
    element.setSelectionRange(element.value.length, element.value.length);
  }, []);

  useEffect(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${Math.min(element.scrollHeight, 320)}px`;
  });

  const unchanged = text.trim() === message.content.trim() && attachments.length === message.attachments.length;
  const empty = text.trim() === '' && attachments.length === 0;

  const save = async () => {
    if (unchanged || empty || saving || generating) return;
    setSaving(true);
    const ok = await editMessage(
      message.chatId,
      message.id,
      text.trim(),
      attachments.map((attachment) => attachment.id),
    );
    setSaving(false);
    if (ok) onDone();
  };

  return (
    <div className="ml-auto w-full max-w-[min(100%,560px)] rounded-card border border-border-strong bg-surface p-2">
      {attachments.length > 0 && (
        <div className="flex flex-wrap gap-2 p-1 pb-2">
          {attachments.map((attachment) => (
            <FileChip
              key={attachment.id}
              attachment={attachment}
              onRemove={() => setAttachments((list) => list.filter((item) => item.id !== attachment.id))}
            />
          ))}
        </div>
      )}
      <textarea
        ref={field}
        value={text}
        aria-label="Edit message"
        rows={1}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            onDone();
          }
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void save();
          }
        }}
        className="selectable block max-h-80 w-full resize-none bg-transparent px-2 py-1.5 text-[15px] text-fg leading-[23px] outline-none"
      />
      <div className="flex items-center justify-end gap-2 px-1 pt-2">
        <span className="mr-auto pl-1 text-faint text-xs">
          {generating ? 'Wait for the current reply to finish.' : 'Saving keeps the original as an earlier version.'}
        </span>
        <Button variant="ghost" size="xs" onClick={onDone}>
          Cancel
        </Button>
        <Button
          variant="secondary"
          size="xs"
          disabled={unchanged || empty || saving || generating}
          onClick={() => void save()}
        >
          Save and send
        </Button>
      </div>
    </div>
  );
}
