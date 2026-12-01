import type { IpcErrorCode } from '../shared/contract';

/** An expected failure whose message is safe to show the user; anything else reaches the renderer as 'internal'. */
export class AppError extends Error {
  constructor(
    readonly code: IpcErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AppError';
  }
}
