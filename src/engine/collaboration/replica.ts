import type {
  CollaborationEnvelope,
  CollaborationOptions,
  CollaborationService,
  DeliveryResult,
  ReplicaClock,
} from '../../domain/collaboration/protocol';
import type { Change, ChangeSet, CommitOutcome } from '../../domain/edit/changes';
import type { Catalog } from '../workspace/catalog';
import { encodeCollaborationValue, prepareChanges } from './prepare';

export interface ReplicaOptions extends CollaborationOptions {
  readonly catalog: Catalog;
  readonly apply: (
    request: ChangeSet,
    context: {
      author: string;
      origin: 'local' | 'remote';
      changeId: string;
      captureHistory: false;
      signal: AbortSignal;
    },
  ) => Promise<CommitOutcome>;
}

interface UndoEntry {
  changeId: string;
  changes: Change[];
  preconditions: string[];
}

function validName(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
function checkMessage(input: CollaborationEnvelope) {
  if (
    input.version !== 1 ||
    !validName(input.changeId) ||
    !validName(input.author) ||
    !validName(input.baselineId) ||
    !Number.isSafeInteger(input.sequence) ||
    input.sequence < 1
  )
    throw new TypeError('Malformed collaboration envelope');
  if (
    !Array.isArray(input.changes) ||
    !input.changes.length ||
    !Array.isArray(input.preconditions) ||
    input.preconditions.length !== input.changes.length ||
    !input.preconditions.every((item: unknown) => typeof item === 'string') ||
    !Array.isArray(input.parents)
  )
    throw new TypeError('Malformed collaboration prerequisites');
  const seen = new Set<string>();
  for (const parent of input.parents as readonly ReplicaClock[]) {
    if (
      !validName(parent.author) ||
      !Number.isSafeInteger(parent.sequence) ||
      parent.sequence <= 0 ||
      seen.has(parent.author) ||
      (parent.author === input.author && parent.sequence !== input.sequence - 1)
    )
      throw new RangeError('Invalid collaboration dependencies');
    seen.add(parent.author);
  }
}
function fieldKeys(changes: readonly Change[]): string[] {
  const keys: string[] = [];
  for (const change of changes) {
    if (change.type !== 'attribute.update') continue;
    for (const name of [...Object.keys(change.set), ...(change.unset ?? [])]) {
      const { sourceId, dataLayerId, featureId } = change.target;
      keys.push(JSON.stringify([sourceId, dataLayerId, featureId, name]));
    }
  }
  return keys;
}
function conflict(changeId: string, reason: string): DeliveryResult {
  return { status: 'conflict', changeId, reason };
}

function checkBaseline(message: CollaborationEnvelope, preconditions: readonly string[]) {
  if (
    message.preconditions.length !== preconditions.length ||
    message.preconditions.some((value, index) => value !== preconditions[index])
  )
    throw new Error('The feature, field or topology baseline has changed');
}

export function createCollaborationReplica(options: ReplicaOptions): CollaborationService {
  const { catalog, transport, author, baselineId } = options;
  const pendingLimit = options.pendingLimit ?? 4096;
  if (
    !validName(author) ||
    !validName(baselineId) ||
    !Number.isSafeInteger(pendingLimit) ||
    pendingLimit < 1
  )
    throw new TypeError('Invalid replica configuration');
  const generations = new Map(
    [...catalog.state.datasets].map(([id, slot]) => [id, slot.generation]),
  );
  const signal = new AbortController();
  let serial = Promise.resolve();
  const delivered = new Map<string, { payload: string; result: DeliveryResult }>();
  const clock = new Map<string, number>();
  const pending = new Map<string, CollaborationEnvelope>();
  const outbox: CollaborationEnvelope[] = [];
  const history: UndoEntry[] = [];
  const writers = new Map<string, ReplicaClock>();
  const enqueue = <T>(run: () => Promise<T>) => {
    const result = serial.then(() => {
      signal.signal.throwIfAborted();
      return run();
    });
    serial = result.then(
      () => {},
      () => {},
    );
    return result;
  };
  const stage = (changes: readonly Change[], remote: boolean) => {
    const prepared = prepareChanges(catalog.state, changes, remote);
    for (const ref of prepared.request.base) {
      if (generations.get(ref.datasetId) !== ref.generation)
        throw new Error('Snapshot replacement requires a new shared baseline');
    }
    return prepared;
  };
  const dependencies = (message: CollaborationEnvelope) => {
    const needed: ReplicaClock[] = [];
    const own = clock.get(message.author) ?? 0;
    if (message.sequence > own + 1) needed.push({ author: message.author, sequence: own + 1 });
    for (const parent of message.parents)
      if (parent.author !== message.author && (clock.get(parent.author) ?? 0) < parent.sequence)
        needed.push(parent);
    return needed;
  };
  const remember = (message: CollaborationEnvelope, result: DeliveryResult) => {
    pending.delete(message.changeId);
    delivered.set(message.changeId, {
      payload: encodeCollaborationValue(message),
      result: structuredClone(result),
    });
    if (result.status === 'applied') {
      clock.set(message.author, message.sequence);
      for (const key of fieldKeys(message.changes))
        writers.set(key, { author: message.author, sequence: message.sequence });
    }
    return result;
  };
  const applyRemote = async (message: CollaborationEnvelope): Promise<DeliveryResult> => {
    const id = message.changeId;
    const existing = delivered.get(id);
    if (existing)
      return existing.payload === encodeCollaborationValue(message)
        ? structuredClone(existing.result)
        : conflict(id, 'Change ID reused with different content');
    if (message.baselineId !== baselineId) return conflict(id, 'Snapshot baseline mismatch');
    if (message.author === author || message.sequence <= (clock.get(message.author) ?? 0))
      return conflict(id, 'Author sequence already consumed');
    const missing = dependencies(message);
    if (missing.length) {
      if (pending.size >= pendingLimit && !pending.has(id))
        return conflict(id, 'Receive queue full. Request a fresh snapshot');
      pending.set(id, message);
      return { status: 'waiting', changeId: id, missing };
    }
    try {
      const prepared = stage(message.changes, true);
      checkBaseline(message, prepared.preconditions);
      for (const key of fieldKeys(message.changes)) {
        const writer = writers.get(key);
        if (
          writer &&
          writer.author !== message.author &&
          !message.parents.some((p) => p.author === writer.author && p.sequence >= writer.sequence)
        )
          throw new Error('Concurrent writes to the same field');
      }
      const outcome = await options.apply(prepared.request, {
        author: message.author,
        origin: 'remote',
        changeId: id,
        captureHistory: false,
        signal: signal.signal,
      });
      return remember(message, { status: 'applied', changeId: id, outcome });
    } catch (error) {
      signal.signal.throwIfAborted();
      return remember(
        message,
        conflict(id, error instanceof Error ? error.message : 'Remote mutation failed'),
      );
    }
  };
  const drain = async () => {
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const message of pending.values()) {
        if (dependencies(message).length) continue;
        pending.delete(message.changeId);
        const result = await applyRemote(message);
        progressed = true;
        options.onDelivery?.(structuredClone(result));
      }
    }
  };
  const receive = async (input: CollaborationEnvelope) => {
    const message = structuredClone(input);
    checkMessage(message);
    const canonical = encodeCollaborationValue(message);
    return enqueue(async () => {
      const existing = pending.get(message.changeId);
      if (existing && canonical !== encodeCollaborationValue(existing))
        return conflict(message.changeId, 'Conflicting pending change');
      const result = await applyRemote(message);
      if (result.status === 'applied') await drain();
      return result;
    });
  };
  const commit = async (changes: readonly Change[], undo?: UndoEntry) => {
    const prepared = stage(changes, false);
    if (undo) {
      if (prepared.preconditions.some((expected, i) => expected !== undo.preconditions[i]))
        throw new Error('Local undo would overwrite a later edit');
      for (const key of fieldKeys(changes))
        if (writers.get(key)?.author !== author) throw new Error('Undo no longer owns this field');
    }
    const sequence = (clock.get(author) ?? 0) + 1;
    const changeId = crypto.randomUUID();
    const message: CollaborationEnvelope = {
      version: 1,
      author,
      baselineId,
      sequence,
      changeId,
      changes,
      parents: [...clock].map(([owner, n]) => ({ author: owner, sequence: n })),
      preconditions: prepared.preconditions,
      ...(undo ? { undoOf: undo.changeId } : {}),
    };
    encodeCollaborationValue(message);
    const outcome = await options.apply(prepared.request, {
      author,
      origin: 'local',
      changeId,
      captureHistory: false,
      signal: signal.signal,
    });
    if (!outcome.changed) return { outcome };
    remember(message, { status: 'applied', changeId, outcome });
    outbox.push(message);
    if (undo) history.pop();
    else if (prepared.compensation.length) {
      const inverse = prepared.compensation.map((change) => {
        if (change.type !== 'vertex.move' || !('feature' in change.target)) return change;
        const slot = catalog.state.datasets.get(change.target.snapshot.datasetId);
        if (!slot) throw new RangeError('Point owner unavailable');
        return {
          ...change,
          target: {
            ...change.target,
            geometryRevision: slot.geometryRevision,
            snapshot: {
              datasetId: slot.datasetId,
              generation: slot.generation,
              revision: slot.revision,
            },
          },
        };
      });
      const after = stage(inverse, true);
      history.push({
        changeId,
        changes: after.request.changes.slice(),
        preconditions: after.preconditions,
      });
    }
    await drain();
    return { outcome, message };
  };
  const broadcast = async (message: CollaborationEnvelope | undefined) => {
    if (!message) return;
    try {
      await transport.send(structuredClone(message));
    } catch (error) {
      options.onError?.(error);
    }
  };
  const unsubscribe = transport.subscribe(receive);
  return {
    receive,
    async apply(changes) {
      const copy = structuredClone(changes);
      const { outcome, message } = await enqueue(() => commit(copy));
      await broadcast(message);
      return outcome;
    },
    async undo() {
      const result = await enqueue(async () => {
        const entry = history.at(-1);
        if (!entry) return undefined;
        return commit(entry.changes, entry);
      });
      await broadcast(result?.message);
      return !!result?.outcome.changed;
    },
    async reconnect() {
      signal.signal.throwIfAborted();
      for (const message of outbox.slice()) {
        signal.signal.throwIfAborted();
        await transport.send(structuredClone(message));
      }
    },
    dispose() {
      if (signal.signal.aborted) return;
      signal.abort();
      unsubscribe();
      pending.clear();
      delivered.clear();
      history.length = 0;
      outbox.length = 0;
      writers.clear();
      clock.clear();
    },
  };
}
