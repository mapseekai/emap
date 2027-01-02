import type { Context } from 'cordis';
import type { RuntimeEvents, RuntimeServices, Services } from '../contracts';
import type { PluginEntry } from './presets';

/** Identifies a single installation, including independent configurations of the same component. */
export interface PluginHandle {
  readonly id: string;
  readonly ready: Promise<void>;
  dispose(): Promise<void>;
}

/** Trusted assembly surface. Restricted views expose only caller-bound services. */
export interface ScopeAPI<S, E> {
  readonly ctx: Context;
  readonly services: Services<S>;
  readonly ready: Promise<void>;
  use(entry: PluginEntry): PluginHandle;
  on<K extends keyof E & string>(name: K, listener: (payload: E[K]) => void): () => void;
  once<K extends keyof E & string>(name: K, listener: (payload: E[K]) => void): () => void;
  off<K extends keyof E & string>(name: K, listener: (payload: E[K]) => void): void;
  dispose(): Promise<void>;
}

/** Owns only explicitly requested infrastructure and its Cordis context. */
export type Runtime = ScopeAPI<RuntimeServices, RuntimeEvents>;

/** Initial plugins belong exclusively to this scope. */
export interface RuntimeOptions {
  readonly plugins?: readonly PluginEntry[];
}
