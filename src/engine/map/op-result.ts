/** Categories of failure surfaced by `MapshaperOps` methods. */
export type OpError =
  | { kind: 'not-found'; what: 'source' | 'layer' | 'mask' | 'divider' | 'field'; id: string }
  | { kind: 'validation'; field: string; reason: string }
  | { kind: 'expression-disabled'; operation: string }
  | {
      kind: 'duckdb';
      operation: string;
      duckDbKind: string;
      reason: string;
      field?: string;
      cause?: unknown;
    }
  | { kind: 'mapshaper'; cause: unknown; cmd?: string; operation?: string }
  | { kind: 'stale-operation'; sourceId: string; operation: string }
  | { kind: 'host-removed' };

/**
 * Sum type returned by every op. `ok: true` carries an optional `value`
 * (most ops have nothing to return; some — like `checkGeometry` — carry
 * a report); `ok: false` carries the structured `error`.
 */
export type OpResult<T = void> = { ok: true; value: T } | { ok: false; error: OpError };

/** Singleton "successful, no payload" result. Cheap to return. */
export const OK: OpResult<void> = Object.freeze({ ok: true, value: undefined });

/** Build a successful result with a payload value. */
export function okValue<T>(value: T): OpResult<T> {
  return { ok: true, value };
}

export const Err = Object.freeze({
  notFound(what: 'source' | 'layer' | 'mask' | 'divider' | 'field', id: string): OpResult<never> {
    return { ok: false, error: { kind: 'not-found', what, id } };
  },
  validation(field: string, reason: string): OpResult<never> {
    return { ok: false, error: { kind: 'validation', field, reason } };
  },
  expressionDisabled(operation: string): OpResult<never> {
    return { ok: false, error: { kind: 'expression-disabled', operation } };
  },
  duckdb(
    operation: string,
    duckDbKind: string,
    reason: string,
    opts?: { field?: string; cause?: unknown },
  ): OpResult<never> {
    return {
      ok: false,
      error: { kind: 'duckdb', operation, duckDbKind, reason, ...(opts ?? {}) },
    };
  },
  mapshaper(cause: unknown, opts?: { cmd?: string; operation?: string }): OpResult<never> {
    return { ok: false, error: { kind: 'mapshaper', cause, ...(opts ?? {}) } };
  },
  staleOperation(sourceId: string, operation: string): OpResult<never> {
    return { ok: false, error: { kind: 'stale-operation', sourceId, operation } };
  },
  hostRemoved(): OpResult<never> {
    return { ok: false, error: { kind: 'host-removed' } };
  },
});
