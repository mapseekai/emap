import type { CRS } from '../../domain/geo/crs/crs';
import type { FeatureRef } from '../../domain/data/references';
import { inverseBytes } from './history-bytes';
import type { HistoryService, HistorySummary } from '../../domain/edit/changes';
import { EmapError } from '../../shared/emap-error';
import { type Caller, copyFeatureRef } from '../workspace/access';
import {
  type Catalog,
  type CatalogCommit,
  conflict,
  type DatasetWrite,
  type SourceRecord,
} from '../workspace/catalog';
import { requireEditable } from './mutation';

interface Direction {
  readonly crs?: CRS | null;
  readonly datasets: Map<string, DatasetWrite | undefined>;
  readonly sources?: Map<string, SourceRecord | undefined>;
}
interface Entry {
  readonly summary: HistorySummary;
  readonly before: Direction;
  readonly after: Direction;
  readonly sourceIds: readonly string[];
  readonly dirtySourceIds: readonly string[];
  readonly release: () => void;
  readonly features?: readonly FeatureRef[];
  bytes: number;
}

function direction(commit: CatalogCommit, side: 'before' | 'after'): Direction {
  const { publication } = commit;
  const state = commit[side];
  const datasets = new Map<string, DatasetWrite | undefined>();
  for (const [id, write] of publication.datasets) {
    const slot = state.datasets.get(id);
    datasets.set(
      id,
      slot
        ? {
            ...write,
            dataset: slot.dataset,
            isDefault: slot.isDefault,
            changed: write?.changed ?? ['rows', 'attributes', 'schema', 'geometry', 'topology'],
          }
        : undefined,
    );
  }
  const sources = publication.sources
    ? new Map([...publication.sources.keys()].map((id) => [id, state.sources.get(id)]))
    : undefined;
  const crs = commit.before.crs !== commit.after.crs ? (state.crs ?? null) : undefined;
  return { datasets, sources, crs };
}

function inverse(event: CatalogCommit) {
  const before = direction(event, 'before');
  const after = direction(event, 'after');
  const bytes = inverseBytes(before.datasets, after.datasets);
  const features = event.publication.features?.map(copyFeatureRef);
  return { before, after, bytes, features };
}

export interface HistoryOptions {
  /** Maximum exclusive payload. Typed buffers are measured, JS values are estimated. */
  readonly maxBytes?: number;
  readonly maxEntries?: number;
  /** Reject a change that cannot be undone, or deliberately start a new history boundary. */
  readonly overflow?: 'reject' | 'clear';
}

export class WorkspaceHistory {
  readonly #previews = new WeakMap<CatalogCommit, ReturnType<typeof inverse>>();
  readonly #undo: Entry[] = [];
  readonly #redo: Entry[] = [];
  readonly #maxEntries: number;
  readonly #maxBytes: number;
  readonly #clearOnOverflow: boolean;
  readonly #unregister: () => void;
  #bytes = 0;
  #version = 0;
  #disposed = false;
  constructor(
    private readonly catalog: Catalog,
    options: HistoryOptions = {},
  ) {
    this.#maxEntries = options.maxEntries ?? 100;
    this.#maxBytes = options.maxBytes ?? 128 * 1024 ** 2;
    if (![this.#maxEntries, this.#maxBytes].every((n) => Number.isSafeInteger(n) && n >= 0))
      throw new EmapError('INVALID_INPUT', 'History budgets must be nonnegative integers');
    this.#clearOnOverflow = options.overflow === 'clear';
    this.#unregister = catalog.registerJournal(this.prepare, this.previewVertex);
  }

  bind(caller: Caller): HistoryService {
    return {
      peek: async (direction) => {
        const stack = direction === 'undo' ? this.#undo : this.#redo;
        const entry = stack.at(-1);
        if (!entry || !this.visible(caller, entry)) return;
        const revision = this.#version;
        const { sourceIds } = entry;
        const operation = 'history.' + direction;
        if (!(await caller.allows('edit', sourceIds, operation))) return;
        if (entry.before.sources && !(await caller.allows('manage', sourceIds, operation))) return;
        if (revision !== this.#version || !this.visible(caller, entry)) return;
        return structuredClone(entry.summary);
      },
      canUndo: () => this.visible(caller, this.#undo.at(-1)),
      canRedo: () => this.visible(caller, this.#redo.at(-1)),
      undoAsync: () => this.step(caller, 'undo'),
      redoAsync: () => this.step(caller, 'redo'),
      clear: async () => {
        const signal = caller.signal;
        const version = this.#version;
        const ids = new Set([...this.#undo, ...this.#redo].flatMap((entry) => entry.sourceIds));
        await caller.require('manage', [...ids], 'history.clear');
        caller.checkpoint(signal);
        if (version !== this.#version || this.#disposed) conflict();
        this.reset();
        this.catalog.fire('history-reset');
      },
    };
  }
  stats() {
    return { undo: this.#undo.length, redo: this.#redo.length, retainedBytes: this.#bytes };
  }
  private visible(caller: Caller, entry?: Entry) {
    return (
      !!entry &&
      !this.#disposed &&
      caller.editing &&
      entry.sourceIds.every((id) => caller.readable(id))
    );
  }
  private discard(entries: Entry[]) {
    for (const entry of entries) {
      this.#bytes -= entry.bytes;
      entry.release();
    }
  }
  private reset() {
    this.#version++;
    this.discard(this.#undo.splice(0));
    this.discard(this.#redo.splice(0));
  }
  private overflow() {
    if (!this.#clearOnOverflow)
      throw new EmapError('RESOURCE_LIMIT', 'History cannot retain the inverse within maxBytes');
    return () => this.reset();
  }
  private trim(primary: Entry[], secondary: Entry[]) {
    while (
      this.#undo.length + this.#redo.length > this.#maxEntries ||
      this.#bytes > this.#maxBytes
    ) {
      this.discard((primary.length ? primary : secondary).splice(0, 1));
    }
  }
  private invalidate(datasets: ReadonlyMap<string, unknown>, bound: readonly string[] = []) {
    for (const stack of [this.#undo, this.#redo]) {
      const blocked = new Set(datasets.keys());
      for (let i = stack.length - 1; i >= 0; i--) {
        const ids = [...stack[i].before.datasets.keys()];
        const introduced = stack[i].after.sources;
        if (!ids.some((id) => blocked.has(id)) && !bound.some((id) => introduced?.has(id)))
          continue;
        for (const id of ids) blocked.add(id);
        this.discard(stack.splice(i, 1));
        this.#version++;
      }
    }
  }
  private readonly previewVertex = (event: CatalogCommit) => {
    const { publication } = event;
    if (
      !this.#maxEntries ||
      !this.#maxBytes ||
      publication.origin !== 'local' ||
      publication.captureHistory === false ||
      publication.sources ||
      publication.datasets.size !== 1 ||
      !publication.features?.length ||
      publication.features.length > 32
    )
      return;
    for (const [id, write] of publication.datasets) {
      if (
        !write?.spatial?.completeOwners ||
        write.replace ||
        write.dataset.layers !== event.before.datasets.get(id)?.dataset.layers
      )
        return;
    }
    this.#previews.set(event, inverse(event));
  };
  private readonly prepare = (event: CatalogCommit) => {
    const { publication } = event;
    const { origin, sourceIds } = publication;
    if (origin === 'remote' || origin === 'restore' || publication.captureHistory === false)
      return () => this.reset();
    if (!this.#maxEntries || !this.#maxBytes) return;
    if (!publication.datasets.size) {
      // A pre-save creation record cannot restore a live connection lease. Keep later edits.
      const bound = sourceIds.filter(
        (id) => publication.sources?.get(id)?.resources && !event.before.sources.get(id)?.resources,
      );
      if (bound.length) return () => this.invalidate(publication.datasets, bound);
      return;
    }
    if (origin === 'undo' || origin === 'redo') {
      const undo = origin === 'undo';
      const from = undo ? this.#undo : this.#redo;
      const to = undo ? this.#redo : this.#undo;
      const entry = from.at(-1);
      if (!entry) conflict();
      const target = undo ? entry.before : entry.after;
      const inverse = undo ? entry.after : entry.before;
      const bytes = inverseBytes(inverse.datasets, target.datasets);
      if (bytes > this.#maxBytes) return this.overflow();
      return () => {
        if (target.sources)
          for (const [id, record] of publication.sources ?? []) target.sources.set(id, record);
        this.#bytes += bytes - entry.bytes;
        entry.bytes = bytes;
        from.pop();
        to.push(entry);
        this.#version++;
        this.trim(from, to);
      };
    }
    if (
      publication.sources &&
      [...publication.sources.values()].some(
        (source) => !source || source.resources || source.raster,
      )
    ) {
      return () => this.invalidate(publication.datasets);
    }
    const { before, after, bytes, features } = this.#previews.get(event) ?? inverse(event);
    if (bytes > this.#maxBytes) return this.overflow();
    const dirtySourceIds = publication.dirtySourceIds ?? (origin === 'system' ? [] : sourceIds);
    return () => {
      this.#version++;
      this.discard(this.#redo.splice(0));
      const unpin = this.catalog.retainHistory(sourceIds, event.receipt.commitId);
      const releaseColumns = this.catalog.memory.pinDatasets(
        'history',
        [...before.datasets.values(), ...after.datasets.values()].flatMap((write) =>
          write ? [write.dataset] : [],
        ),
      );
      const release = () => {
        unpin();
        releaseColumns();
      };
      const summary = {
        commitId: event.receipt.commitId,
        sourceIds,
        changed: event.receipt.impact.changed,
      };
      this.#undo.push({
        summary,
        before,
        after,
        sourceIds,
        dirtySourceIds,
        features,
        bytes,
        release,
      });
      this.#bytes += bytes;
      this.trim(this.#undo, this.#redo);
    };
  };

  private removable(id: string, caller: Caller) {
    this.catalog.assertUnused(id, {
      ignoreHistory: true,
      includeDisplays: true,
      instanceId: caller.options.instanceId,
    });
  }
  private async step(caller: Caller, origin: 'undo' | 'redo') {
    const undo = origin === 'undo';
    const from = undo ? this.#undo : this.#redo;
    const entry = from.at(-1);
    if (!entry || !this.visible(caller, entry)) return false;
    const signal = caller.signal;
    const version = this.#version;
    const base = this.catalog.state;
    const target = undo ? entry.before : entry.after;
    const expected = undo ? entry.after : entry.before;
    const { datasets, sources } = target;
    const { sourceIds } = entry;
    for (const [id, item] of expected.datasets) {
      if (base.datasets.get(id)?.dataset !== item?.dataset) conflict();
    }
    if (sources) {
      for (const id of sources.keys()) {
        const value = expected.sources?.get(id);
        if (base.sources.get(id)?.generation !== value?.generation) conflict();
        if (!sources.get(id)) this.removable(id, caller);
      }
      await caller.require('manage', sourceIds, 'history.' + origin);
      const added = [...sources.keys()].filter((id) => !base.sources.has(id));
      if (added.length) await caller.require('read', added, 'history.' + origin);
    } else requireEditable(base, caller, sourceIds);
    await caller.require('edit', sourceIds, 'history.' + origin);
    caller.checkpoint(signal);
    if (version !== this.#version || this.#disposed || from.at(-1) !== entry) conflict();
    if (sources) for (const [id, record] of sources) if (!record) this.removable(id, caller);
    const restore = sources && new Map(sources);
    for (const [id, record] of restore ?? []) {
      if (record && !base.sources.has(id))
        restore?.set(id, { ...record, generation: crypto.randomUUID() });
    }
    this.catalog.publish({
      origin,
      initiator: caller.initiator,
      base,
      datasets,
      crs: target.crs,
      sources: restore,
      sourceIds,
      dirtySourceIds: entry.dirtySourceIds,
      features: entry.features?.map(copyFeatureRef),
    });
    return true;
  }
  dispose() {
    this.#disposed = true;
    this.#unregister();
    this.reset();
    this.catalog.fire('history-reset');
  }
}
