import {
  AUDIO_BYTES_PER_SECOND,
  CALL_ACTIVITIES,
  CALL_FEED_SECONDS,
  type CallActivity,
  type Id,
} from '../../shared/types';
import { AppError } from '../errors';
import type { IpcRouter } from '../ipc';
import type { Calls } from './calls';

const MAX_BYTES = CALL_FEED_SECONDS * AUDIO_BYTES_PER_SECOND;

export function registerCallHandlers(router: IpcRouter, calls: Calls): void {
  router.handle('call:start', (request) => calls.start(id(request, 'chatId')));
  router.handle('call:feed', (request) => {
    const { samples, activity } = (request ?? {}) as { samples?: unknown; activity?: unknown };
    if (!(samples instanceof Uint8Array) || samples.byteLength > MAX_BYTES || samples.byteLength % 2 !== 0) {
      throw new AppError('invalid-request', `samples must be at most ${CALL_FEED_SECONDS} seconds of 16-bit sound`);
    }
    if (!(CALL_ACTIVITIES as readonly unknown[]).includes(activity)) {
      throw new AppError('invalid-request', `activity must be one of ${CALL_ACTIVITIES.join(', ')}`);
    }
    return calls.feed(id(request, 'callId'), samples, activity as CallActivity);
  });
  router.handle('call:end', (request) => {
    calls.end(id(request, 'callId'));
    return undefined;
  });
}

function id(request: unknown, key: string): Id {
  const value = (request as Record<string, unknown> | undefined)?.[key];
  if (typeof value !== 'string' || value.length === 0 || value.length > 100) {
    throw new AppError('invalid-request', `${key} must be a non-empty string`);
  }
  return value;
}
