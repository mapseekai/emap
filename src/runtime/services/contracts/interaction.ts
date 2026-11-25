import type { Handler } from '../../../engine/core/handler';
import type { HandlerManager } from '../../../engine/core/handler-manager';

/** Handler class used to validate a typed interaction lookup at runtime. */
export type HandlerConstructor<T extends Handler = Handler> = abstract new (...args: never[]) => T;

export interface InteractionContract {
  /** @internal */
  _handlers: HandlerManager;
  initialize(): void;
  get(name: string): Handler | undefined;
  require(name: string): Handler;
  require<T extends Handler>(name: string, expected: HandlerConstructor<T>): T;
  register(
    handler: Handler,
    options?: import('../../../engine/core/handler-manager').HandlerRegistration & {
      mode?: string;
      roles?: readonly string[];
      blocks?: readonly string[];
    },
  ): () => void;
  syncMode(mode: string): void;
  dispose(): void;
}
