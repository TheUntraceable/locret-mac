import type { ChatSettings, Message } from '../../../shared/types';

export interface ReplyNote {
  tone: 'muted' | 'danger';
  text: string;
  /** Offer Retry beside the note; the reply's own Retry button then stays hidden. */
  retry: boolean;
  /** Offer to turn thinking off for this chat, when thinking is what used the reply up. */
  thinkingOff: boolean;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * What a finished reply should say about how it ended, beyond its text. `settings` are the chat's;
 * `canThink` is whether the model that would reply next can reason.
 */
export function replyNotes(message: Message, settings: ChatSettings, canThink: boolean): ReplyNote[] {
  if (message.role !== 'assistant' || message.status === 'streaming') return [];
  const notes: ReplyNote[] = [];
  const answered = message.content.trim() !== '';
  const thought = (message.reasoning ?? '').trim() !== '';
  const thinkingOn = settings.thinking !== false;
  const offerThinkingOff = thought && canThink && thinkingOn;

  if (message.status === 'stopped') {
    const text = answered ? 'Stopped.' : thought ? 'Stopped while thinking.' : 'Stopped before it began.';
    notes.push({ tone: 'muted', text, retry: true, thinkingOff: false });
  } else if (message.status === 'error') {
    const reason = message.error ?? 'The model stopped unexpectedly.';
    const text = `This reply failed. ${reason}${/[.!?]$/.test(reason) ? '' : '.'}`;
    notes.push({ tone: 'danger', text, retry: true, thinkingOff: false });
  } else if (message.stats?.stopReason === 'max-tokens') {
    const where = answered
      ? 'Stopped at the token limit.'
      : 'Stopped at the token limit while thinking, before it answered.';
    const raise = settings.maxTokens
      ? `Raise max tokens (now ${settings.maxTokens}) in chat settings for a longer reply.`
      : 'A longer context in chat settings leaves more room for the reply.';
    notes.push({ tone: 'muted', text: `${where} ${raise}`, retry: true, thinkingOff: offerThinkingOff && !answered });
  } else if (!answered) {
    const text = thought ? 'It thought it through but gave no answer.' : 'The model sent back an empty reply.';
    notes.push({ tone: 'muted', text, retry: true, thinkingOff: offerThinkingOff });
  }

  if (message.stats?.webSearchUnavailable) {
    notes.push({
      tone: 'muted',
      text: `Web search is on for this chat, but ${message.stats.modelName} can’t use tools, so it answered without searching.`,
      retry: false,
      thinkingOff: false,
    });
  }

  const omitted = message.stats?.omittedMessages ?? 0;
  if (omitted > 0) {
    notes.push({
      tone: 'muted',
      text:
        `The first ${plural(omitted, 'message', 'messages')} of this chat no longer fit in the model’s context, ` +
        'so it didn’t see them. A longer context in chat settings lets it see more.',
      retry: false,
      thinkingOff: false,
    });
  }
  return notes;
}

/** "Thought for N s" uses main's measure when it stored one, else the one taken while it streamed here. */
export function thoughtMs(message: Message, measuredHere: number | undefined): number | null {
  return message.stats?.reasoningMs ?? measuredHere ?? null;
}
