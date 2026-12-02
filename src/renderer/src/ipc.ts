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

/** Main writes its error messages for people, so they are shown as they are. */
export function errorMessage(error: unknown): string {
  return error instanceof IpcCallError ? error.message : 'Something went wrong.';
}
