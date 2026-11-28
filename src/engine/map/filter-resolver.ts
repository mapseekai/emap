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

interface CacheEntry {
  fingerprint: string;
  dataset: MapshaperDataset;
  attributeVersion: number;
  editVersion: number;
  mask: Uint8Array | null;
}

export class FilterResolver {
  private _cache = new Map<string, CacheEntry>();

  constructor(private readonly _opts: { onError?: (e: FilterError) => void } = {}) {}

  mask(args: {
    layerId: string;
    filter: StyleExpression | undefined;
    dataset: MapshaperDataset;
    layer: MapshaperLayer;
  }): Uint8Array | null {
    if (!args.filter) return null;
    const fingerprint = JSON.stringify(args.filter);
    const attributeVersion = args.dataset.attributeVersion ?? 0;
    const editVersion = args.dataset.editVersion ?? 0;
    const hit = this._cache.get(args.layerId);
    if (
      hit &&
      hit.dataset === args.dataset &&
      hit.fingerprint === fingerprint &&
      hit.attributeVersion === attributeVersion &&
      hit.editVersion === editVersion
    ) {
      return hit.mask;
    }
    let mask: Uint8Array | null;
    try {
      mask = this._evaluate(args.filter, args.layer);
    } catch (error) {
      this._opts.onError?.({
        layerId: args.layerId,
        error: error as Error,
        expression: args.filter,
      });
      mask = null;
    }
    this._cache.set(args.layerId, {
      fingerprint,
      dataset: args.dataset,
      attributeVersion,
      editVersion,
      mask,
    });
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
