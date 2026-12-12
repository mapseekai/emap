import { compileStyleExpression, type StyleExpression } from './style-expression';
import {
  readDataTableRows,
  type MapshaperDataset,
  type MapshaperLayer,
} from '../../shared/types/mapshaper-types';

export class FilterEvaluationError extends Error {
  override readonly name = 'FilterEvaluationError';
  constructor(
    message: string,
    readonly valueType: string,
  ) {
    super(message);
  }
}

export interface FilterError {
  layerId: string;
  error: Error;
  expression: StyleExpression;
}

type DeferFilterError = (notify: () => void, onCancel: () => void) => void;

interface CacheEntry {
  fingerprint: string;
  dataset: MapshaperDataset;
  attributeVersion: number;
  editVersion: number;
  mask: Uint8Array | null;
}

export class FilterResolver {
  private _cache = new Map<string, CacheEntry>();
  private _deferError?: DeferFilterError;

  constructor(private readonly _opts: { onError?: (e: FilterError) => void } = {}) {}

  withDeferredErrors(deferError: DeferFilterError, draw: () => void): void {
    const previous = this._deferError;
    this._deferError = deferError;
    try {
      draw();
    } finally {
      this._deferError = previous;
    }
  }

  mask(args: {
    layerId: string;
    filter: StyleExpression | undefined;
    dataset: MapshaperDataset;
    layer: MapshaperLayer;
  }): Uint8Array | null {
    const { layerId, filter, dataset, layer } = args;
    if (!filter) return null;
    const fingerprint = JSON.stringify(filter);
    const attributeVersion = dataset.attributeVersion ?? 0;
    const editVersion = dataset.editVersion ?? 0;
    const hit = this._cache.get(layerId);
    if (
      hit &&
      hit.dataset === dataset &&
      hit.fingerprint === fingerprint &&
      hit.attributeVersion === attributeVersion &&
      hit.editVersion === editVersion
    ) {
      return hit.mask;
    }
    let mask: Uint8Array | null = null;
    let failure: FilterError | undefined;
    try {
      mask = this._evaluate(filter, layer);
    } catch (error) {
      failure = { layerId, error: error as Error, expression: filter };
    }
    const entry = { fingerprint, dataset, attributeVersion, editVersion, mask };
    this._cache.set(layerId, entry);

    const { onError } = this._opts;
    if (failure && onError) {
      if (this._deferError) {
        this._deferError(
          () => onError(failure),
          () => {
            if (this._cache.get(layerId) === entry) this._cache.delete(layerId);
          },
        );
      } else onError(failure);
    }
    return mask;
  }

  private _evaluate(filter: StyleExpression, layer: MapshaperLayer): Uint8Array {
    const compiled = compileStyleExpression(filter);
    const shapeCount = layer.shapes?.length;
    const records = layer.data ? readDataTableRows(layer.data, shapeCount ?? 0) : [];
    const n = shapeCount ?? records.length;
    const mask = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const value = compiled(records[i]);
      if (typeof value !== 'boolean') {
        const valueType = value === null ? 'null' : typeof value;
        throw new FilterEvaluationError(
          `feature ${i}: filter must evaluate to a boolean, got ${valueType}`,
          valueType,
        );
      }
      mask[i] = value ? 1 : 0;
    }
    return mask;
  }

  clear(layerId?: string): void {
    if (layerId === undefined) this._cache.clear();
    else this._cache.delete(layerId);
  }
}

export function applyMaskToCandidates(
  candidates: Uint32Array | null,
  mask: Uint8Array,
): Uint32Array {
  if (candidates) return candidates.filter((id) => mask[id] === 1);
  const out: number[] = [];
  for (let i = 0; i < mask.length; i++) if (mask[i] === 1) out.push(i);
  return Uint32Array.from(out);
}
