import { AppError } from '../errors';
import type { ChatMessage, ImagePart, TextPart } from '../runtime/types';
import type { AttachmentContent, PathTurn } from './store';

const INSTRUCTIONS_PREAMBLE = 'The user has set these instructions for all of their conversations:';

export interface PromptInput {
  /** Global custom instructions; empty when unset. */
  instructions: string;
  systemPrompt: string | null;
  /** The active path from the root to the user message being answered, oldest first. */
  turns: PathTurn[];
}

export interface PromptBudget {
  contextLength: number;
  /** Tokens kept free for the reply. */
  reserve: number;
}

export interface Prompt {
  messages: ChatMessage[];
  tokens: number;
  /** Messages at the start of the path left out so the rest fits. */
  omitted: number;
}

/**
 * Everything the model is given for one reply is decided here: system text, then the path, with the
 * oldest turns left out (never the system text or the newest user message) when it would not fit.
 * Earlier replies go without their reasoning: chat templates drop it from past turns anyway.
 */
export async function buildPrompt(
  input: PromptInput,
  countTokens: (messages: ChatMessage[]) => Promise<number>,
  budget: PromptBudget,
): Promise<Prompt> {
  const system = systemText(input.instructions, input.systemPrompt);
  const head: ChatMessage[] = system ? [{ role: 'system', content: system }] : [];
  const turns = input.turns.map(toChatMessage);
  const limit = budget.contextLength - budget.reserve;

  // Cuts that leave the history starting on a user turn, as strict templates require; the last one
  // keeps only the newest message.
  const cuts = turns.flatMap((message, index) => (index > 0 && message.role === 'user' ? [index] : []));
  const attempt = async (cut: number) => {
    const messages = [...head, ...turns.slice(cut)];
    return { messages, tokens: await countTokens(messages), omitted: cut };
  };

  const whole = await attempt(0);
  if (whole.tokens <= limit || cuts.length === 0) {
    if (whole.tokens > limit) throw tooLarge(input, whole.tokens, budget);
    return whole;
  }
  const smallest = await attempt(cuts.at(-1) ?? 0);
  if (smallest.tokens > limit) throw tooLarge(input, smallest.tokens, budget);

  // The fewest omitted turns that fit; fitting only gets easier as more are left out.
  let fits = smallest;
  let low = 0;
  let high = cuts.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = await attempt(cuts[middle] ?? 0);
    if (candidate.tokens <= limit) {
      fits = candidate;
      high = middle;
    } else {
      low = middle + 1;
    }
  }
  return fits;
}

export function systemText(instructions: string, systemPrompt: string | null): string | null {
  const parts = [
    ...(instructions.trim() ? [`${INSTRUCTIONS_PREAMBLE}\n\n${instructions.trim()}`] : []),
    ...(systemPrompt?.trim() ? [systemPrompt.trim()] : []),
  ];
  return parts.length > 0 ? parts.join('\n\n') : null;
}

function toChatMessage(turn: PathTurn): ChatMessage {
  if (turn.role === 'assistant') return { role: 'assistant', content: turn.content };
  const files = turn.attachments.filter((attachment) => attachment.kind !== 'image').map(fenced);
  const text = [...files, turn.content].filter(Boolean).join('\n\n');
  const images = turn.attachments.flatMap((attachment): ImagePart[] =>
    attachment.kind === 'image' && attachment.bytes
      ? [{ type: 'image', bytes: attachment.bytes, mimeType: attachment.mimeType }]
      : [],
  );
  if (images.length === 0) return { role: 'user', content: text };
  const parts: (ImagePart | TextPart)[] = [...images, ...(text ? [{ type: 'text' as const, text }] : [])];
  return { role: 'user', content: parts };
}

/** A fence longer than any backtick run in the file, so the file cannot close it early. */
function fenced(attachment: AttachmentContent): string {
  const text = attachment.text ?? '';
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  const pages =
    attachment.pageCount === null ? '' : `, ${attachment.pageCount} page${attachment.pageCount === 1 ? '' : 's'}`;
  const label =
    attachment.kind === 'pdf' ? `Attached PDF "${attachment.name}"${pages}` : `Attached file "${attachment.name}"`;
  return `${label}:\n${fence}\n${text}\n${fence}`;
}

function tooLarge(input: PromptInput, tokens: number, budget: PromptBudget): AppError {
  const newest = input.turns.at(-1);
  const files = newest?.attachments.map((attachment) => `"${attachment.name}"`) ?? [];
  const what = files.length > 0 ? `This message with ${files.join(', ')}` : 'This message';
  const system = systemText(input.instructions, input.systemPrompt) ? ', with your instructions,' : '';
  return new AppError(
    'invalid-request',
    `${what}${system} is too long for the model: it takes ${tokens.toLocaleString('en-US')} tokens, and the ` +
      `${budget.contextLength.toLocaleString('en-US')}-token context has room for ` +
      `${(budget.contextLength - budget.reserve).toLocaleString('en-US')} after keeping ` +
      `${budget.reserve.toLocaleString('en-US')} for the reply. Shorten it, remove an attachment, or raise the ` +
      `context length in the chat settings.`,
  );
}
