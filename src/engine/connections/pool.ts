import type {
  Connection,
  ConnectionConfig,
  ConnectionStatus,
  ConnectionSession,
  ConnectionService,
} from '../../domain/connections/connection';
import type { ResourceLocator } from '../../domain/source/config';
import { EmapError } from '../../shared/emap-error';
import { EventDispatcher } from '../../shared/events';

export type { ConnectionSession } from '../../domain/connections/connection';

type Open = (config: ConnectionConfig) => Promise<ConnectionSession>;

export interface ResourceLease {
  readonly values: readonly unknown[];
  readonly locators: readonly ResourceLocator[];
  readonly available: boolean;
  availableAt?(index: number): boolean;
  readonly complete: boolean;
  confirmRevision?(revision: string): void;
  release(): Promise<void>;
}

class Entry {
  status: ConnectionStatus = 'idle';
  generation = 0;
  // Returning an idle session to the pool must not invalidate other queued destinations.
  writeGeneration = 0;
  users = 0;
  session?: ConnectionSession;
  readonly linked = new Set<ResourceLocator>();
  readonly refreshed = new Map<ResourceLocator, number>();
  opening?: Promise<ConnectionSession>;
  closing?: Promise<void>;

  constructor(
    readonly config: ConnectionConfig,
    readonly open: Open,
  ) {}

  async connect() {
    if (this.closing) await this.closing;
    if (this.session) return this.session;
    if (this.opening) return this.opening;
    const generation = this.generation;
    this.status = 'opening';
    const pending = this.open(this.config).then(async (session) => {
      if (generation !== this.generation) {
        await session.close();
        throw new EmapError('CONNECTION_CLOSED', 'Connection closed while opening');
      }
      this.session = session;
      this.status = 'ready';
      return session;
    });
    this.opening = pending;
    try {
      return await pending;
    } catch (error) {
      if (generation === this.generation) this.status = 'error';
      throw error;
    } finally {
      if (this.opening === pending) this.opening = undefined;
    }
  }

  stop(status: 'disconnected' | 'closed', idle = false) {
    if (!idle) this.writeGeneration++;
    if (this.closing) return this.closing;
    const { session, opening } = this;
    this.status = status;
    this.generation++;
    this.session = undefined;
    this.closing = (async () => {
      if (session) await session.close();
      if (opening) {
        try {
          await opening;
        } catch (error) {
          if (!(error instanceof EmapError && error.code === 'CONNECTION_CLOSED')) throw error;
        }
      }
    })().finally(() => {
      this.closing = undefined;
    });
    return this.closing;
  }
}

async function releaseEntries(entries: readonly Entry[]) {
  const closing: Promise<void>[] = [];
  for (const entry of entries) {
    entry.users--;
    if (!entry.users) closing.push(entry.stop('closed', true));
  }
  const outcomes = await Promise.allSettled(closing);
  const failures = outcomes.filter((item) => item.status === 'rejected');
  if (failures.length)
    throw new AggregateError(
      failures.map((item) => {
        const reason: unknown = item.reason;
        return reason;
      }),
      'Connection close failed',
    );
}

export class ConnectionPool extends EventDispatcher implements ConnectionService {
  private readonly entries = new Map<string, Entry>();
  private closed = false;
  private readonly writing = new Set<string>();

  async withWriter<T>(
    connectionId: string,
    resourceId: string,
    apply: (session: ConnectionSession, current: () => boolean) => Promise<T>,
  ): Promise<T> {
    const entry = this.entry(connectionId);
    const key = JSON.stringify([connectionId, resourceId]);
    if (this.writing.has(key))
      throw new EmapError('RESOURCE_IN_USE', 'A write is already in progress');
    this.writing.add(key);
    entry.users++;
    try {
      const session = await entry.connect();
      return await apply(session, () => entry.session === session);
    } finally {
      this.writing.delete(key);
      // Closing the idle session cannot change a durable receipt or its reconciliation key.
      try {
        await releaseEntries([entry]);
      } catch (error) {
        this.fire('error', { error });
      }
    }
  }

  register(config: ConnectionConfig, open: Open): Connection {
    if (this.closed) throw new EmapError('CONNECTION_CLOSED', 'Connection pool disposed');
    if (!config.id || !config.name || this.entries.has(config.id)) {
      throw new EmapError('INVALID_INPUT', `Invalid or duplicate connection ${config.id}`);
    }
    const entry = new Entry(structuredClone(config), open);
    this.entries.set(config.id, entry);
    return Object.freeze({
      get config() {
        return structuredClone(entry.config);
      },
      get status() {
        return entry.status;
      },
      list: () => this.list(entry.config.id),
      close: () => this.close(entry.config.id),
    });
  }

  writeGeneration(id: string): string {
    const entry = this.entry(id);
    if (entry.session && !this.supportsWrite(id))
      throw new EmapError(
        'CAPABILITY_UNAVAILABLE',
        'The destination does not support staged writes',
      );
    return String(entry.writeGeneration);
  }

  supportsWrite(connectionId: string): boolean {
    const session = this.entries.get(connectionId)?.session;
    return !this.closed && !!session?.prepare && !!session.inspect;
  }

  configurations(): readonly ConnectionConfig[] {
    return [...this.entries.values()].map((entry) => structuredClone(entry.config));
  }

  private entry(id: string) {
    const entry = this.entries.get(id);
    if (this.closed) throw new EmapError('CONNECTION_CLOSED', 'Connection pool disposed');
    if (!entry) throw new EmapError('NOT_FOUND', `Unknown connection ${id}`);
    return entry;
  }

  async list(id: string) {
    const entry = this.entry(id);
    const session = await entry.connect();
    const catalog = await session.list();
    if (entry.session !== session)
      throw new EmapError('CONNECTION_CLOSED', `Stale directory ${id}`);
    return catalog;
  }

  async acquire(
    resources: readonly ResourceLocator[],
    signal?: AbortSignal,
  ): Promise<ResourceLease> {
    if (!resources.length) throw new EmapError('INVALID_INPUT', 'Expected at least one resource');
    const locators = structuredClone([...resources]);
    const entries = locators.map((locator) => this.entry(locator.connectionId));
    const unique = [...new Set(entries)];
    const values: unknown[] = [];
    const bindings = new Map<
      number,
      { entry: Entry; locator: ResourceLocator; generation: number }
    >();
    let complete = true;
    for (const entry of unique) entry.users++;
    try {
      for (const [i, locator] of locators.entries()) {
        signal?.throwIfAborted();
        const entry = entries[i];
        const session = await entry.connect();
        signal?.throwIfAborted();
        const result = await session.read(
          locator.resourceId,
          signal && {
            get aborted() {
              return signal.aborted;
            },
            onAbort(listener) {
              if (signal.aborted) listener();
              else signal.addEventListener('abort', listener, { once: true });
              return () => signal.removeEventListener('abort', listener);
            },
          },
        );
        signal?.throwIfAborted();
        if (entry.session !== session)
          throw new EmapError('CONNECTION_CLOSED', 'Resource connection changed');
        if (
          locator.externalRevision !== undefined &&
          locator.externalRevision !== result.externalRevision
        ) {
          throw new EmapError(
            'VERSION_CONFLICT',
            `External revision changed for ${locator.resourceId}`,
          );
        }
        if (result.externalRevision !== undefined)
          locators[i] = { ...locator, externalRevision: result.externalRevision };
        if (locator.mode === 'linked' || !result.complete)
          bindings.set(i, { entry, locator: locators[i], generation: entry.generation });
        if (!result.complete) complete = false;
        values.push(result.value);
      }
      for (const { entry, generation } of bindings.values())
        if (entry.generation !== generation || entry.status !== 'ready')
          throw new EmapError('CONNECTION_CLOSED', 'Resource connection changed during batch read');
    } catch (error) {
      await releaseEntries(unique);
      throw error;
    }
    for (const { entry, locator, generation } of bindings.values()) {
      entry.linked.add(locator);
      entry.refreshed.set(locator, generation);
    }
    let released: Promise<void> | undefined;
    function availableAt(index: number) {
      if (released || !locators[index]) return false;
      const binding = bindings.get(index);
      if (!binding) return true;
      const { entry, locator } = binding;
      return entry.status === 'ready' && entry.refreshed.get(locator) === entry.generation;
    }
    return {
      values: Object.freeze(values),
      locators: Object.freeze(locators),
      complete,
      availableAt,
      confirmRevision(revision) {
        const binding = bindings.get(0);
        if (released || locators.length !== 1 || !binding) return;
        const previous = binding.locator;
        const { entry } = binding;
        entry.linked.delete(previous);
        entry.refreshed.delete(previous);
        binding.locator = { ...previous, externalRevision: revision };
        entry.linked.add(binding.locator);
        entry.refreshed.set(binding.locator, entry.generation);
      },
      get available() {
        return !released && locators.every((_, index) => availableAt(index));
      },
      release() {
        if (released) return released;
        for (const { entry, locator } of bindings.values()) {
          entry.linked.delete(locator);
          entry.refreshed.delete(locator);
        }
        return (released = releaseEntries(unique));
      },
    };
  }

  async close(id: string) {
    const entry = this.entry(id);
    if (entry.users) throw new EmapError('RESOURCE_IN_USE', `Connection ${id} is leased`);
    await entry.stop('closed');
  }

  private async suspend(id: string) {
    const entry = this.entry(id);
    const pending = entry.stop('disconnected');
    if (entry.linked.size) this.fire('availability', { id });
    await pending;
    return entry;
  }

  async disconnect(id: string) {
    await this.suspend(id);
  }

  async reconnect(id: string) {
    const entry = await this.suspend(id);
    const session = await entry.connect();
    const checked = new Map<string, Promise<Awaited<ReturnType<ConnectionSession['read']>>>>();
    const conflicts = [];
    try {
      for (const locator of entry.linked) {
        let task = checked.get(locator.resourceId);
        if (!task) {
          task = session.read(locator.resourceId);
          checked.set(locator.resourceId, task);
        }
        const latest = await task;
        if (entry.session !== session)
          throw new EmapError('CONNECTION_CLOSED', 'Reopen interrupted');
        if (!entry.linked.has(locator)) continue;
        if (
          locator.externalRevision !== undefined &&
          latest.externalRevision === locator.externalRevision
        ) {
          entry.refreshed.set(locator, entry.generation);
        } else {
          conflicts.push(locator.resourceId);
        }
      }
      if (conflicts.length)
        throw new EmapError('VERSION_CONFLICT', 'Refresh changed external resources first', {
          conflicts,
        });
    } finally {
      if (entry.linked.size && entry.session === session) this.fire('availability', { id });
    }
  }

  assertIdle() {
    for (const entry of this.entries.values())
      if (entry.users) throw new EmapError('RESOURCE_IN_USE', 'Connection pool has active leases');
  }

  async dispose() {
    if (this.closed) return;
    this.assertIdle();
    this.closed = true;
    await Promise.all([...this.entries.values()].map((entry) => entry.stop('closed')));
    this.entries.clear();
  }
}
