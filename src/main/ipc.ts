import type { IpcMain, WebContents, WebFrameMain } from 'electron';
import {
  CHANNEL_STATES,
  channelAllowed,
  EVENT_CHANNELS,
  type EventChannel,
  type EventMap,
  type IpcResult,
  REQUEST_CHANNELS,
  type RequestChannel,
  type RequestOf,
  type ResponseOf,
} from '../shared/contract';
import type { VaultState } from '../shared/types';
import { AppError } from './errors';

export type Handler<C extends RequestChannel> = (request: RequestOf<C>) => ResponseOf<C> | Promise<ResponseOf<C>>;

export interface VaultGate {
  readonly state: VaultState;
  readonly session: number;
}

const requestChannels = new Set<string>(REQUEST_CHANNELS);
const eventChannels = new Set<string>(EVENT_CHANNELS);

/**
 * The only way requests reach main code. Every request passes the sender check and the locked
 * guard before its handler runs, so a handler cannot forget either.
 */
export class IpcRouter {
  readonly #handlers = new Map<RequestChannel, Handler<RequestChannel>>();

  constructor(
    private readonly vault: VaultGate,
    private readonly isTrustedSender: (frame: WebFrameMain | null) => boolean,
    private readonly targets: () => WebContents[],
  ) {}

  handle<C extends RequestChannel>(channel: C, handler: Handler<C>): void {
    if (this.#handlers.has(channel)) throw new Error(`Duplicate handler for ${channel}`);
    this.#handlers.set(channel, handler as unknown as Handler<RequestChannel>);
  }

  async dispatch(channel: string, frame: WebFrameMain | null, request: unknown): Promise<IpcResult<unknown>> {
    if (!requestChannels.has(channel)) return failure('invalid-request', 'Unknown channel');
    if (!this.isTrustedSender(frame)) return failure('invalid-request', 'Untrusted sender');
    const typed = channel as RequestChannel;
    if (!channelAllowed(typed, this.vault.state)) return failure('locked', 'The vault is locked');
    const handler = this.#handlers.get(typed);
    if (!handler) return failure('internal', `${channel} is not implemented`);
    const session = this.vault.session;
    try {
      const value = await handler(request as RequestOf<RequestChannel>);
      // A reply computed before a lock must not be delivered after it.
      if (this.vault.session !== session && !(typed in CHANNEL_STATES)) {
        return failure('locked', 'The vault is locked');
      }
      return { ok: true, value };
    } catch (error) {
      if (error instanceof AppError) return failure(error.code, error.message);
      console.error(`IPC ${channel} failed`, error);
      return failure('internal', 'Something went wrong');
    }
  }

  /** Events are dropped while the vault is not unlocked; nothing reaches a lock screen. */
  emit<E extends EventChannel>(event: E, payload: EventMap[E]): void {
    if (!eventChannels.has(event) || this.vault.state !== 'unlocked') return;
    for (const contents of this.targets()) {
      if (!contents.isDestroyed()) contents.send(event, payload);
    }
  }

  attach(ipcMain: IpcMain): void {
    for (const channel of REQUEST_CHANNELS) {
      ipcMain.handle(channel, (event, request: unknown) => this.dispatch(channel, event.senderFrame, request));
    }
  }
}

function failure(code: AppError['code'], message: string): IpcResult<never> {
  return { ok: false, error: { code, message } };
}
