export const DEFAULT_WORKER_THRESHOLD = 50_000;

const CHEAP_COMMANDS: ReadonlySet<string> = new Set([
  'rename-fields',
  'rename-layers',
  'sort',
  'sort-features',
  'filter-fields',
  'drop',
  'target',
  'uniq',
  'unique-features',
]);

const EXPENSIVE_COMMANDS: ReadonlySet<string> = new Set([
  'buffer',
  'clean',
  'dissolve',
  'dissolve2',
  'mosaic',
  'union',
  'snap',
  'check-geometry',
  'simplify',
]);

const EXPENSIVE_THRESHOLD_RATIO = 0.5;

export function shouldUseWorkerForHeads(
  heads: string[],
  vertexCount: number,
  mode: boolean | 'auto',
  threshold: number,
  recordCount = 0,
): boolean {
  if (mode === false) return false;
  if (mode === true) return true;
  if (heads.length === 0) return vertexCount >= threshold;

  const allCheap = heads.every((h) => CHEAP_COMMANDS.has(h));
  if (allCheap) return false;

  const anyExpensive = heads.some((h) => EXPENSIVE_COMMANDS.has(h));
  const effectiveThreshold = anyExpensive
    ? Math.floor(threshold * EXPENSIVE_THRESHOLD_RATIO)
    : threshold;
  if (heads.includes('classify')) {
    return recordCount >= effectiveThreshold;
  }
  return vertexCount >= effectiveThreshold;
}

/** Custom routing-decision callback users can supply via `MapOptions`. */
export type WorkerRoutingFn = (info: {
  cmd: string;
  heads: string[];
  vertexCount: number;
  /** Layer record total; primary key for record-scale commands (classify). */
  recordCount: number;
  mode: boolean | 'auto';
  threshold: number;
  /** Default decision the engine would have made; user may return it as-is. */
  defaultDecision: boolean;
}) => boolean;
