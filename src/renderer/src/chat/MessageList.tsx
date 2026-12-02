import { ArrowDown } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ICON_SM } from '../components/ui/icon';
import { anchoredScrollTop, createScrollFollow, type ScrollMetrics } from '../lib/scroll-follow';
import { type Conversation, loadOlder } from '../state/conversations';
import { MessageView } from './Message';
import { SEALED_NOTE } from './sealing';

const LOAD_OLDER_WITHIN = 600;

export const INCOGNITO_NOTE = 'Not saved, not searchable, and gone when you leave or lock.';

const metricsOf = (element: HTMLElement): ScrollMetrics => ({
  scrollTop: element.scrollTop,
  scrollHeight: element.scrollHeight,
  clientHeight: element.clientHeight,
});

export function MessageList({ conversation }: { conversation: Conversation }) {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const follow = useRef(createScrollFollow()).current;
  const [behind, setBehind] = useState(false);
  // Set just before older messages are added above, to keep what is on screen in place.
  const beforePrepend = useRef<ScrollMetrics | null>(null);
  // Messages already there when the chat opened arrive without the entrance rise.
  const [openedAt] = useState(() => Date.now());
  const { messages, chatId } = conversation;
  const firstId = messages[0]?.id;
  const lastAssistant = messages.findLast((message) => message.role === 'assistant')?.id;

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when a page of older messages lands on top
  useLayoutEffect(() => {
    const element = scroller.current;
    const before = beforePrepend.current;
    if (!element || !before) return;
    beforePrepend.current = null;
    element.scrollTop = anchoredScrollTop(before, element.scrollHeight);
  }, [firstId]);

  useEffect(() => {
    const element = scroller.current;
    const inner = content.current;
    if (!element || !inner) return;
    const observer = new ResizeObserver(() => {
      const target = follow.onGrow(metricsOf(element));
      if (target !== null) element.scrollTop = target;
    });
    observer.observe(inner);
    return () => observer.disconnect();
  }, [follow]);

  useEffect(() => {
    const focus = conversation.focus;
    const element = scroller.current;
    if (!focus || !element) return;
    const target = element.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(focus.messageId)}"]`);
    if (!target) return;
    follow.stopFollowing();
    target.scrollIntoView({ block: 'center' });
    target.dataset.focused = '';
    const timer = setTimeout(() => delete target.dataset.focused, 1_600);
    return () => clearTimeout(timer);
  }, [conversation.focus, follow]);

  const onScroll = () => {
    const element = scroller.current;
    if (!element) return;
    const metrics = metricsOf(element);
    setBehind(!follow.onScroll(metrics));
    if (metrics.scrollTop < LOAD_OLDER_WITHIN && conversation.olderCursor && !conversation.loadingOlder) {
      beforePrepend.current = metrics;
      void loadOlder(chatId).then((added) => {
        if (!added) beforePrepend.current = null;
      });
    }
  };

  const jump = () => {
    const element = scroller.current;
    if (!element) return;
    element.scrollTo({ top: follow.jumpToLatest(metricsOf(element)), behavior: 'smooth' });
    setBehind(false);
  };

  return (
    <div className="relative min-h-0 flex-1">
      <div ref={scroller} onScroll={onScroll} className="relative h-full overflow-y-auto [overflow-anchor:none]">
        <div ref={content} className="mx-auto flex w-full max-w-[768px] flex-col gap-8 px-6 pt-4 pb-10">
          {conversation.chat?.incognito && (
            <p className="text-center text-faint text-xs">Incognito. {INCOGNITO_NOTE}</p>
          )}
          {conversation.chat?.sealed && <p className="text-center text-faint text-xs">Sealed. {SEALED_NOTE}</p>}
          {conversation.loadingOlder && (
            <p className="text-center text-faint text-xs" aria-live="polite">
              Loading earlier messages…
            </p>
          )}
          {messages.map((message) => (
            <div
              key={message.id}
              data-message-id={message.id}
              className={`message-frame ${message.createdAt > openedAt ? 'animate-enter' : ''}`}
            >
              <MessageView message={message} latest={message.id === lastAssistant} />
            </div>
          ))}
        </div>
      </div>
      {behind && (
        <button
          type="button"
          onClick={jump}
          className="no-drag absolute bottom-3 left-1/2 flex h-8 -translate-x-1/2 animate-enter items-center gap-1.5 rounded-full border border-border-2 bg-surface-2 px-3 font-medium text-fg-2 text-xs hover:bg-surface-3 hover:text-fg"
        >
          <ArrowDown {...ICON_SM} />
          Jump to latest
        </button>
      )}
    </div>
  );
}
