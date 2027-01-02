import { type CRS, equalsCRS, preferDefinition } from '../../../domain/geo/crs/crs';
import type { SourceAddOptions, SourceType } from '../../../domain/source/config';
import { EmapError } from '../../../shared/emap-error';

export interface InputTarget extends SourceAddOptions {
  readonly id: string;
  readonly type: SourceType;
  readonly crs?: CRS;
  readonly paths: boolean;
  readonly empty?: boolean;
}

export interface TargetDirectory {
  readonly crs?: CRS;
  readonly reserved: ReadonlySet<string>;
  readonly datasets: readonly {
    readonly id: string;
    readonly sourceIds: readonly string[];
    readonly crs?: CRS;
    readonly isDefault: boolean;
  }[];
}

export interface TargetGroup {
  readonly datasetId?: string;
  readonly crs?: CRS;
  readonly isDefault: boolean;
  readonly sourceIds: readonly string[];
}

function same(a?: CRS, b?: CRS): boolean {
  return a && b ? equalsCRS(a, b) : a === b;
}

function reject(message: string): never {
  throw new EmapError('INVALID_INPUT', message);
}

export function checkId(id: string): void {
  if (
    typeof id !== 'string' ||
    !id.trim() ||
    id !== id.trim() ||
    id.length > 512 ||
    /[\u0000-\u001F]/u.test(id)
  )
    reject('A nonempty, stable identifier is required');
}

function declaredCrs(entry: InputTarget, options: SourceAddOptions): CRS | undefined {
  const supplied = entry.sourceCrs ?? options.sourceCrs;
  if (supplied && entry.crs && entry.crs.type !== 'unknown' && !equalsCRS(supplied, entry.crs)) {
    throw new EmapError('CRS_CONFLICT', 'The source CRS conflicts with its metadata');
  }
  const value =
    supplied && entry.crs && entry.crs.type !== 'unknown'
      ? preferDefinition(entry.crs, supplied)
      : (supplied ?? entry.crs);
  return value?.type === 'unknown' ? undefined : value;
}

export function resolveTargets(
  directory: TargetDirectory,
  entries: readonly InputTarget[],
  options: SourceAddOptions = {},
) {
  if (!entries.length) reject('At least one source is required');
  const inputs = new Map<string, InputTarget>();
  const declared = new Map<InputTarget, CRS | undefined>();
  let crs = directory.crs;
  for (const entry of entries) {
    checkId(entry.id);
    if (directory.reserved.has(entry.id) || inputs.has(entry.id))
      reject('A source identifier is already in use');
    inputs.set(entry.id, entry);
    if (entry.type !== 'vector' && entry.type !== 'table') {
      if (
        (entry.target ?? options.target) !== undefined ||
        (entry.preserveCrs ?? options.preserveCrs) !== undefined ||
        (entry.sourceCrs ?? options.sourceCrs) !== undefined
      )
        reject('Only vectors and tables accept grouping options');
      continue;
    }
    const definition = declaredCrs(entry, options);
    declared.set(entry, definition);
    if (entry.type === 'vector' && definition && !directory.crs) {
      if (!crs) crs = definition;
      else if (equalsCRS(crs, definition)) crs = preferDefinition(crs, definition);
    }
  }

  // Refine a planned group before publication. Existing storage keeps its own definition.
  type PlannedGroup = Omit<TargetGroup, 'crs'> & { crs?: CRS };
  const resolved = new Map<string, PlannedGroup>();
  const defaults: PlannedGroup[] = [];
  for (const dataset of directory.datasets) {
    const group = {
      datasetId: dataset.id,
      crs: dataset.crs,
      isDefault: dataset.isDefault,
      sourceIds: dataset.sourceIds,
    };
    for (const sourceId of dataset.sourceIds) resolved.set(sourceId, group);
    if (dataset.isDefault) defaults.push(group);
  }
  let batch: PlannedGroup | undefined;
  function create(entry: InputTarget, independent: boolean): PlannedGroup {
    const input = declared.get(entry);
    const preserve = entry.preserveCrs ?? options.preserveCrs;
    const target = preserve ? input : (crs ?? input);
    const final =
      target && input && equalsCRS(target, input) ? preferDefinition(target, input) : target;
    const group = { crs: final, isDefault: !independent && !!final, sourceIds: [] };
    if (independent) {
      if (entry.target === 'new') return group;
      if (batch && !same(batch.crs, final))
        throw new EmapError('CRS_CONFLICT', 'A new batch must share one final CRS');
      return (batch ??= group);
    }
    if (final) {
      const found = defaults.find((candidate) => same(candidate.crs, final));
      if (found) return found;
      defaults.push(group);
    }
    return group;
  }
  function resolve(start: InputTarget): PlannedGroup {
    const pending = new Set<InputTarget>();
    let current = start;
    let group = resolved.get(start.id);
    while (!group) {
      if (!declared.has(current) || pending.has(current))
        reject('Non-vector or cyclic source target');
      pending.add(current);
      const target = current.target ?? options.target ?? 'auto';
      if (target === 'auto' || target === 'new') {
        group = create(current, target === 'new');
      } else {
        if (!target || typeof target !== 'object') reject('Invalid source target');
        checkId(target.source);
        group = resolved.get(target.source);
        if (!group) {
          const next = inputs.get(target.source);
          if (!next) throw new EmapError('NOT_FOUND', 'Target is not available');
          current = next;
        }
      }
    }
    for (const entry of pending) resolved.set(entry.id, group);
    return group;
  }
  const builds = new Set<TargetGroup>();
  const items = entries.map((entry) => {
    const group = declared.has(entry) ? resolve(entry) : undefined;
    const original = declared.get(entry);
    if (entry.type === 'vector' && (!group?.crs || (!original && !entry.empty))) {
      throw new EmapError('CRS_REQUIRED', 'Declare the source CRS before adding spatial data');
    }
    const transform = !!original && !!group?.crs && !equalsCRS(original, group.crs);
    if (transform && (entry.preserveCrs ?? options.preserveCrs))
      throw new EmapError('CRS_CONFLICT', 'Target cannot preserve the source CRS');
    if (group?.crs && !group.datasetId && original && !transform)
      group.crs = preferDefinition(group.crs, original);
    if (group && entry.paths) builds.add(group);
    return { id: entry.id, group, transform, original };
  });
  return { crs, items, buildCount: builds.size };
}
