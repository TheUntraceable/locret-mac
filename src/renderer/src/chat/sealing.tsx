import { Ellipsis, Lock, Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { ChatSummary, Id } from '../../../shared/types';
import { Button, IconButton } from '../components/ui/button';
import { ConfirmDialog } from '../components/ui/dialog';
import { ICON, ICON_SM } from '../components/ui/icon';
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from '../components/ui/menu';
import { formatDateTime } from '../lib/format';
import { useStore } from '../lib/store';
import { HeaderBar } from '../shell/HeaderBar';
import { deleteSealed, openSealed, sealChat, sealed, unsealChat } from '../state/sealed';

export const SEALED_NOTE = 'Encrypted under its own key even while the vault is open, opened only with Touch ID.';

export function SealedPill() {
  return (
    <span className="flex h-6 shrink-0 items-center gap-1.5 rounded-full border border-border-2 px-2.5 font-medium text-fg-2 text-xs">
      <Lock {...ICON_SM} />
      Sealed
    </span>
  );
}

export function SealDialog({
  chat,
  open,
  onOpenChange,
}: {
  chat: ChatSummary;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const leaves = [chat.starred && 'Starred', chat.projectId && 'its project'].filter(Boolean).join(' and ');
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      tone="primary"
      title="Seal this chat?"
      description={
        <>
          “{chat.title}” will be encrypted under a key of its own, which only Touch ID or your Mac password unlocks,
          each time it is opened. It leaves search and recall, and is listed as “Sealed chat”, without its title.
          {leaves && ` It also leaves ${leaves}.`} Memories already saved from it stay in your memory list.
        </>
      }
      confirmLabel="Seal chat"
      onConfirm={async () => {
        await sealChat(chat.id);
      }}
    />
  );
}

export function UnsealDialog({
  chatId,
  open,
  onOpenChange,
}: {
  chatId: Id;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      tone="primary"
      title="Unseal this chat?"
      description="It goes back among your other chats: listed with its title, found by search and recalled from, and open whenever the vault is."
      confirmLabel="Unseal"
      onConfirm={() => unsealChat(chatId)}
    />
  );
}

export function DeleteSealedDialog({
  chatId,
  open,
  onOpenChange,
}: {
  chatId: Id;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Delete this sealed chat?"
      description="It and all its messages will be removed from this Mac without being opened. This can’t be undone."
      confirmLabel="Delete chat"
      onConfirm={() => deleteSealed(chatId)}
    />
  );
}

/** A sealed chat that is not open: nothing of it is on this page but its id and dates. */
export function SealedChatClosed({ chatId }: { chatId: Id }) {
  const item = useStore(sealed, (state) => state.items.find((candidate) => candidate.id === chatId));
  const asking = useStore(sealed, (state) => state.asking === chatId);
  const notOpened = useStore(sealed, (state) => (state.notOpened?.chatId === chatId ? state.notOpened.message : null));
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <HeaderBar>
        <SealedPill />
        <div className="flex-1" />
        <MenuRoot>
          <MenuTrigger
            render={
              <IconButton label="More">
                <Ellipsis {...ICON} />
              </IconButton>
            }
          />
          <MenuContent align="end">
            <MenuItem tone="danger" onClick={() => setConfirmingDelete(true)}>
              <Trash2 {...ICON} />
              Delete…
            </MenuItem>
          </MenuContent>
        </MenuRoot>
        <DeleteSealedDialog chatId={chatId} open={confirmingDelete} onOpenChange={setConfirmingDelete} />
      </HeaderBar>
      <div className="flex flex-1 items-center justify-center overflow-y-auto px-6 pb-[12vh]">
        <div className="flex max-w-sm flex-col items-center text-center">
          <span className="flex size-11 items-center justify-center rounded-full border border-border-2 text-fg-2">
            <Lock size={18} strokeWidth={1.75} aria-hidden />
          </span>
          <h1 className="mt-4 font-serif text-[22px] text-fg leading-8">Sealed chat</h1>
          {item && <p className="mt-1 text-faint text-sm">Last changed {formatDateTime(item.updatedAt)}</p>}
          <Button className="mt-6" size="sm" disabled={asking} onClick={() => void openSealed(chatId)}>
            {asking ? 'Waiting for Touch ID…' : 'Open with Touch ID'}
          </Button>
          <p className="mt-3 min-h-5 text-muted text-sm" role="status">
            {notOpened}
          </p>
          <p className="mt-6 text-balance text-faint text-xs leading-5">{SEALED_NOTE}</p>
        </div>
      </div>
    </div>
  );
}
