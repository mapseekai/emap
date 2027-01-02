import { RecordBatchReader, Table } from 'apache-arrow';
export interface DuckDbPendingQueryBindings {
  startPendingQuery(
    id: number,
    sql: string,
    allowStreamResult: boolean,
  ): Promise<Uint8Array | null>;
  pollPendingQuery(id: number): Promise<Uint8Array | null>;
  fetchQueryResults(id: number): Promise<Uint8Array | null>;
  cancelPendingQuery(id: number): Promise<boolean>;
  runQuery(id: number, sql: string): Promise<unknown>;
}

export interface DuckDbPendingQueryConnection {
  useUnsafe(
    callback: (bindings: DuckDbPendingQueryBindings, id: number) => Promise<Table>,
  ): Promise<Table>;
}

export async function runPendingQuery(
  connection: DuckDbPendingQueryConnection,
  sql: string,
  signal: AbortSignal,
): Promise<Table> {
  signal.throwIfAborted();
  const result = await connection.useUnsafe(async (db, id) => {
    let cancellation: Promise<boolean> | undefined;
    const cancel = () => {
      cancellation ??= db.cancelPendingQuery(id);
      void cancellation.catch(() => {});
    };
    const started = db.startPendingQuery(id, sql, true);
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    let completed = false;
    let primaryError: unknown;
    let reader: Awaited<ReturnType<typeof RecordBatchReader.from>> | undefined;
    try {
      let header = await started;
      signal.throwIfAborted();
      while (header === null) {
        header = await db.pollPendingQuery(id);
        signal.throwIfAborted();
      }
      async function* chunks() {
        yield header!;
        while (true) {
          signal.throwIfAborted();
          const bytes = await db.fetchQueryResults(id);
          signal.throwIfAborted();
          if (bytes === null) continue;
          if (bytes.length === 0) return;
          yield bytes;
        }
      }
      reader = await RecordBatchReader.from(chunks());
      const batches = await reader.readAll();
      signal.throwIfAborted();
      const table = new Table(reader.schema, batches);
      completed = true;
      return table;
    } catch (error) {
      primaryError = signal.aborted ? signal.reason : error;
      throw primaryError;
    } finally {
      signal.removeEventListener('abort', cancel);
      if (!completed) cancel();
      const cleanupErrors: unknown[] = [];
      try {
        await cancellation;
      } catch (error) {
        cleanupErrors.push(error);
      }
      try {
        await reader?.cancel();
      } catch (error) {
        cleanupErrors.push(error);
      }
      if (!completed) {
        try {
          // Empty SQL releases an unread remote stream without changing transaction state.
          await db.runQuery(id, '');
        } catch (error) {
          cleanupErrors.push(error);
        }
        try {
          await db.cancelPendingQuery(id);
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      if (cleanupErrors.length) {
        throw new AggregateError(
          [primaryError, ...cleanupErrors],
          'DuckDB pending query cleanup failed',
        );
      }
    }
  });
  signal.throwIfAborted();
  return result;
}
