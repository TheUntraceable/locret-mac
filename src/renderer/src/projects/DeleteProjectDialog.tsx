import { Radio } from '@base-ui/react/radio';
import { RadioGroup } from '@base-ui/react/radio-group';
import { useEffect, useState } from 'react';
import type { Project } from '../../../shared/types';
import { Button } from '../components/ui/button';
import { Dialog, DialogActions } from '../components/ui/dialog';
import { formatCount } from '../lib/format';
import { deleteProject, refreshProjects } from '../state/projects';

type Choice = 'keep' | 'delete';

/** Asks what becomes of the project's chats, keeping them unless the person chooses otherwise. */
export function DeleteProjectDialog({
  project,
  open,
  onOpenChange,
}: {
  project: Project;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [choice, setChoice] = useState<Choice>('keep');
  const [busy, setBusy] = useState(false);
  const count = project.chatCount;
  const chatsLabel = `${formatCount(count)} ${count === 1 ? 'chat' : 'chats'}`;

  // The count is stated in the question, so it is read again rather than trusted from the last load.
  useEffect(() => {
    if (!open) return;
    setChoice('keep');
    void refreshProjects();
  }, [open]);

  const confirm = async () => {
    setBusy(true);
    try {
      await deleteProject(project.id, count > 0 && choice === 'delete');
      onOpenChange(false);
    } catch {
      // The toast has said why; the dialog stays so the person can try again or cancel.
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Delete “${project.name}”?`}
      description={`It has ${count === 0 ? 'no chats' : chatsLabel}.${project.instructions ? ' Its instructions will be removed from this Mac.' : ''}`}
    >
      {count > 0 && (
        <RadioGroup
          value={choice}
          onValueChange={(value) => setChoice(value as Choice)}
          aria-label="What happens to its chats"
          className="mt-4 flex flex-col gap-1.5"
        >
          <Option value="keep" title="Keep the chats" body="They move back to Recents." />
          <Option
            value="delete"
            title={count === 1 ? 'Delete the chat too' : `Delete all ${chatsLabel} too`}
            body="With all their messages and files. This can’t be undone."
          />
        </RadioGroup>
      )}
      <DialogActions>
        <Button variant="secondary" size="sm" onClick={() => onOpenChange(false)}>
          Cancel
        </Button>
        <Button variant="danger" size="sm" disabled={busy} onClick={() => void confirm()}>
          {count > 0 && choice === 'delete' ? `Delete project and ${chatsLabel}` : 'Delete project'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function Option({ value, title, body }: { value: Choice; title: string; body: string }) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: the radio inside is the control
    <label className="flex cursor-default gap-3 rounded-control border border-border px-3 py-2.5 transition-colors duration-(--duration-fast) has-data-checked:border-border-strong has-data-checked:bg-surface-2">
      <Radio.Root
        value={value}
        className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border border-border-strong outline-none focus-visible:outline-2 focus-visible:outline-fg focus-visible:outline-offset-2 data-checked:border-fg"
      >
        <Radio.Indicator className="size-2 rounded-full bg-fg data-unchecked:hidden" />
      </Radio.Root>
      <span className="min-w-0">
        <span className="block text-fg text-sm">{title}</span>
        <span className="mt-0.5 block text-muted text-xs">{body}</span>
      </span>
    </label>
  );
}
