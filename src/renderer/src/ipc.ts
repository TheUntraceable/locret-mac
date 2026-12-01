import type { IpcErrorCode, RequestArgs, RequestChannel, ResponseOf } from '../../shared/contract';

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

export function errorCode(error: unknown): IpcErrorCode {
  return error instanceof IpcCallError ? error.code : 'internal';
}
