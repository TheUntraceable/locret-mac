import { PhoneOff, Square } from 'lucide-react';
import { useEffect, useRef } from 'react';
import type { Id } from '../../../shared/types';
import { Button, IconButton } from '../components/ui/button';
import { ICON_SM } from '../components/ui/icon';
import { useStore } from '../lib/store';
import { type CallPhase, currentCall, endCall } from '../state/call';
import { stopGeneration } from '../state/conversations';
import { LevelMeter } from './LevelMeter';

const PHASES: Record<CallPhase, string> = {
  starting: 'Starting',
  listening: 'Listening',
  hearing: 'Go on',
  thinking: 'Thinking',
  speaking: 'Speaking',
};

/** The composer while its chat is on a call: the same shape, so the conversation above it does not move. */
export function CallBar({ chatId }: { chatId: Id }) {
  const phase = useStore(currentCall, (state) => state?.phase ?? 'starting');
  const level = useStore(currentCall, (state) => state?.level ?? 0);
  const bar = useRef<HTMLDivElement>(null);
  const answering = phase === 'thinking' || phase === 'speaking';
  // Focus was in the field, or on the button, that this took the place of.
  useEffect(() => bar.current?.focus(), []);
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset is for a form's fields, and there are none
    <div
      ref={bar}
      role="group"
      aria-label="Call"
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !answering) return;
        event.preventDefault();
        void stopGeneration(chatId);
      }}
      className="rounded-card border border-border bg-surface outline-none"
    >
      <p
        role="status"
        className={`px-4 pt-3.5 pb-1 text-[15px] leading-[23px] transition-colors duration-(--duration-base) ${phase === 'hearing' ? 'text-fg' : 'text-muted'}`}
      >
        {PHASES[phase]}
      </p>
      <div className="flex items-center gap-1 px-2 pt-1 pb-2">
        <span className="flex h-8 flex-1 items-center pl-2">
          <LevelMeter level={level} />
        </span>
        {answering && (
          <IconButton label="Stop the reply" shortcut="Esc" size="sm" onClick={() => void stopGeneration(chatId)}>
            <Square size={11} strokeWidth={0} fill="currentColor" aria-hidden />
          </IconButton>
        )}
        <Button variant="danger" size="sm" className="ml-1" onClick={endCall}>
          <PhoneOff {...ICON_SM} />
          End call
        </Button>
      </div>
    </div>
  );
}
