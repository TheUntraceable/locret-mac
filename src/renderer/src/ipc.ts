import type {
  EventChannel,
  EventMap,
  IpcErrorCode,
  RequestArgs,
  RequestChannel,
  ResponseOf,
} from '../../shared/contract';

export class IpcCallError extends Error {
  constructor(
    readonly code: IpcErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'IpcCallError';
  }
}

export async function call<C extends RequestChannel>(channel: C, ...args: RequestArgs<C>): Promise<ResponseOf<C>> {
  const result = await window.locret.invoke(channel, ...args);
  if (!result.ok) throw new IpcCallError(result.error.code, result.error.message);
  return result.value;
}

export function on<E extends EventChannel>(event: E, listener: (payload: EventMap[E]) => void): () => void {
  return window.locret.on(event, listener);
}

export function errorCode(error: unknown): IpcErrorCode {
  return error instanceof IpcCallError ? error.code : 'internal';
}

/**
 * Main writes its error messages for people, so they are shown as they are; the one exception is a
 * channel main has no handler for yet, which it names in a message meant for developers.
 */
export function errorMessage(error: unknown): string {
  if (!(error instanceof IpcCallError)) return 'Something went wrong.';
  if (error.code === 'internal' && / is not implemented$/.test(error.message)) {
    return 'This isn’t available in this version of Locret yet.';
  }
  return error.message;
}
