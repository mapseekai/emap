import type { ArcCollection, DataLayer } from '../../../domain/data/dataset';
import type { DatasetSpatialIndex } from '../../query/spatial/dataset-index';
import { EmapError } from '../../../shared/emap-error';
import type { DatasetView } from './dataset-painter';

import type { GeometryStats } from '../../../domain/style/view';

interface DisplaySelection {
  readonly display: GeometryStats;
  readonly geometryGeneration: number;
  readonly omitted?: Uint8Array;
}

function weights(
  { xx, yy, nn, ii }: ArcCollection,
  result: Float64Array = new Float64Array(xx.length),
  changed?: readonly number[],
) {
  const stack: number[] = [];
  for (let k = 0; k < (changed?.length ?? nn.length); k++) {
    const arc = changed ? changed[k] : k;
    if (changed) result.fill(0, ii[arc], ii[arc] + nn[arc]);
    if (nn[arc] < 3) continue;
    stack.push(ii[arc], ii[arc] + nn[arc] - 1, Infinity);
    while (stack.length) {
      const maximum = stack.pop()!,
        last = stack.pop()!,
        first = stack.pop()!;
      const ax = xx[first],
        ay = yy[first],
        dx = xx[last] - ax,
        dy = yy[last] - ay;
      const length = dx * dx + dy * dy;
      let selected = first,
        max = 0;
      for (let i = first + 1; i < last; i++) {
        const x = xx[i] - ax,
          y = yy[i] - ay;
        const u = length ? Math.max(0, Math.min(1, (x * dx + y * dy) / length)) : 0;
        const ex = x - u * dx,
          ey = y - u * dy;
        const distance = ex * ex + ey * ey;
        if (distance > max) {
          max = distance;
          selected = i;
        }
      }
      if (selected === first) continue;
      const error = Math.min(maximum, Math.sqrt(max));
      result[selected] = error;
      if (selected - first > 1) stack.push(first, selected, error);
      if (last - selected > 1) stack.push(selected, last, error);
    }
  }
  return result;
}

interface Edit {
  serial: number;
  revision: number;
  arcs?: readonly number[];
}

// Index.clear() also invalidates layouts without advancing the dataset revision.
const latest = new WeakMap<DatasetSpatialIndex, Edit>();

function latestEdit(index: DatasetSpatialIndex): Edit {
  const previous = latest.get(index);
  if (previous) return previous;
  const edit: Edit = { serial: 0, revision: index.revision };
  latest.set(index, edit);
  index.subscribe((changes) => {
    edit.serial++;
    edit.revision = index.revision;
    edit.arcs = changes?.arcs?.slice();
  });
  return edit;
}

function paths(layer: DataLayer) {
  if (layer.geometry_type === 'polyline' || layer.geometry_type === 'polygon') {
    const { featureOffsets, partOffsets, arcIds } = layer.shapes;
    return { featureOffsets, partOffsets, arcIds };
  }
}

interface Prepared {
  revision: number;
  serial: number;
  layers: DataLayer[];
  paths: ReturnType<typeof paths>[];
  ii?: Uint32Array;
  nn?: Uint32Array;
  zz?: Float64Array;
  weights?: Float64Array;
  pixelSize: number;
  result: DisplaySelection;
}

function sameTopology(state: Prepared, layers: DataLayer[], arcs?: ArcCollection): boolean {
  if (
    state.layers !== layers ||
    state.paths.length !== layers.length ||
    state.ii !== arcs?.ii ||
    state.nn !== arcs?.nn
  )
    return false;
  return state.paths.every((path, i) => {
    const next = paths(layers[i]);
    return (
      path?.featureOffsets === next?.featureOffsets &&
      path?.partOffsets === next?.partOffsets &&
      path?.arcIds === next?.arcIds
    );
  });
}

export class DisplayGeometry {
  private readonly cache = new WeakMap<DatasetSpatialIndex, Prepared>();
  private generation = 0;
  private tolerance = 0;
  private screen = false;
  setLod(options: { readonly pixelTolerance: number } | false) {
    const value = options === false ? 0 : options.pixelTolerance;
    if (!Number.isFinite(value) || value < 0)
      throw new EmapError('INVALID_INPUT', 'Expected non-negative geometry pixel tolerance');
    this.tolerance = value;
  }
  setScreenFiltering(enabled: boolean) {
    this.screen = enabled;
  }
  get active() {
    return this.tolerance > 0 || this.screen;
  }
  resolve(index: DatasetSpatialIndex, view: DatasetView): DisplaySelection {
    const pixelSize = this.active ? (view.box[2] - view.box[0]) / view.width : 0;
    const threshold = pixelSize * this.tolerance;
    const edit = latestEdit(index);
    const state = this.cache.get(index);
    const sameView =
      state &&
      state.result.display.threshold === threshold &&
      state.pixelSize === (this.screen ? pixelSize : 0);
    const current = state && state.revision === index.revision && state.serial === edit.serial;
    if (sameView && current) return state.result;
    const { arcs, layers } = index.dataset;
    const changed =
      sameView &&
      state.serial + 1 === edit.serial &&
      edit.revision === index.revision &&
      state.revision + 1 === index.revision &&
      state.zz === arcs?.zz &&
      sameTopology(state, layers, arcs)
        ? edit.arcs
        : undefined;
    let local = Boolean(changed?.length);
    let generated = current ? state.weights : undefined;
    const original = arcs?.xx.length ?? 0;
    let displayed = original;
    let omitted: Uint8Array | undefined;
    if (arcs && this.active) {
      omitted = new Uint8Array(original);
      if (threshold > 0 && !arcs.zz && !generated)
        generated = local && state?.weights ? weights(arcs, state.weights, changed) : weights(arcs);
      const zz = threshold > 0 ? (arcs.zz ?? generated) : undefined;
      const supplied = local && arcs.zz && threshold > 0 ? new Set(changed) : undefined;
      const { ii, nn, xx, yy } = arcs;
      for (let arc = 0; arc < nn.length; arc++) {
        const first = ii[arc],
          last = first + nn[arc] - 1;
        let previous = first,
          count = 2;
        for (let i = first + 1; i < last; i++) {
          if (zz && zz[i] < threshold) {
            omitted[i] = 1;
            displayed--;
            continue;
          }
          count++;
          if (
            this.screen &&
            Math.round(xx[i] / pixelSize) === Math.round(xx[previous] / pixelSize) &&
            Math.round(yy[i] / pixelSize) === Math.round(yy[previous] / pixelSize)
          ) {
            omitted[i] = 1;
          } else previous = i;
        }
        if (nn[arc] >= 4 && xx[first] === xx[last] && yy[first] === yy[last]) {
          let retained = 2;
          for (let i = first + 1; i < last && retained < 4; i++) retained += 1 - omitted[i];
          if (retained < 4) {
            omitted.fill(0, first, last + 1);
            displayed += nn[arc] - count;
          }
        }
        // Supplied weights can change in place beyond the reported coordinate edit.
        if (local && supplied && !supplied.has(arc)) {
          for (let i = first + 1; i < last; i++)
            if (omitted[i] !== state?.result.omitted?.[i]) local = false;
        }
      }
    }
    const result = {
      display: { original, displayed, threshold, generation: ++this.generation },
      geometryGeneration: local && state ? state.result.geometryGeneration : this.generation,
      omitted,
    };
    this.cache.set(index, {
      revision: index.revision,
      serial: edit.serial,
      layers,
      paths: current ? state.paths : layers.map(paths),
      ii: arcs?.ii,
      nn: arcs?.nn,
      zz: arcs?.zz,
      weights: generated,
      pixelSize: this.screen ? pixelSize : 0,
      result,
    });
    return result;
  }
}
