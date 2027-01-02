import { EmapError } from '@mapseekai/emap';
import { expect, it } from 'vitest';

type Support = 'required' | 'optional' | 'unsupported';

export type ContractFactory<T> = () => Promise<{
  readonly api: T;
  dispose(): Promise<void>;
}>;

export interface ContractCheck<T> {
  name: string;
  support: Support;
  run(api: T): void | Promise<void>;
}

/** Support is explicit in the reporter. A missing required implementation fails in its own test. */
export function serviceContract<T>(
  implementation: string,
  factory: ContractFactory<T>,
  checks: readonly ContractCheck<T>[],
) {
  for (const check of checks) {
    it(implementation + ' [' + check.support + '] ' + check.name, async () => {
      const host = await factory();
      try {
        await check.run(host.api);
      } finally {
        await host.dispose();
      }
    });
  }
}

export interface RowReader {
  read(signal?: { readonly aborted: boolean }): { coordinates: number[] };
  replace(): Promise<void>;
  readOriginal(): void;
  subscribe(next: () => void): () => void;
}

export function verifyDetachedRows(reader: RowReader) {
  const row = reader.read();
  row.coordinates[0] = 77;
  expect(reader.read().coordinates).toEqual([2, 3]);
}

export const readerChecks: readonly ContractCheck<RowReader>[] = [
  { name: 'detached geometry', support: 'required', run: verifyDetachedRows },
  {
    name: 'pre-cancelled reads',
    support: 'required',
    run(reader) {
      expect(() => reader.read({ aborted: true })).toThrowError(
        expect.objectContaining({ code: 'CANCELLED' }),
      );
    },
  },
  {
    name: 'snapshot revocation and one event per publication',
    support: 'required',
    async run(reader) {
      let events = 0;
      const off = reader.subscribe(() => events++);
      await reader.replace();
      expect(events).toBe(2);
      expect(() => reader.readOriginal()).toThrowError(
        expect.objectContaining({ code: 'STALE_REFERENCE' }),
      );
      off();
      off();
      await reader.replace();
      expect(events).toBe(2);
    },
  },
];

export async function inMemoryRows() {
  let revision = 0;
  const listeners = new Set<() => void>();
  const original = [2, 3];
  const api: RowReader = {
    read(signal) {
      if (signal?.aborted) throw new EmapError('CANCELLED', 'Read cancelled');
      return { coordinates: [...original] };
    },
    async replace() {
      revision++;
      for (const listener of listeners) listener();
      revision++;
      for (const listener of listeners) listener();
    },
    readOriginal() {
      if (revision) throw new EmapError('STALE_REFERENCE', 'Snapshot expired');
    },
    subscribe(next) {
      listeners.add(next);
      return () => listeners.delete(next);
    },
  };
  return {
    api,
    dispose: async () => {
      listeners.clear();
    },
  };
}
