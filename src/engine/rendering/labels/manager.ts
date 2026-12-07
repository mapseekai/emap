import { yieldTimerTurn } from '../../../shared/yield-to-host';
import Flatbush from 'flatbush';
import { normalizePointShape } from '../../../domain/source/layer-utils';
import { cameraUniforms, groundBounds } from '../../../domain/geo/perspective-transform';
import type { AffineTransform } from '../../../domain/geo/transform';
import type { MapshaperDataset, MapshaperLayer } from '../../../shared/types/mapshaper-types';
import { compileStyleExpression } from '../../map/style-expression';
import { labelText, type LabelOptions } from '../../map/label';
import type { LabelAtlasProvider, LabelTextRequest, SdfTextRaster } from './text-types';
import {
  featureBounds,
  featurePaths,
  polygonAnchor,
  linePose,
  LabelCollisionGrid,
  poseBounds,
  type LabelPose,
  type Box,
  type XY,
} from './geometry';

export interface LabelBinding {
  id: string;
  dataset: MapshaperDataset;
  layer: MapshaperLayer;
  options: LabelOptions;
  mask?: Uint8Array | null;
  pointRadius?: number;
}
export interface PlacedLabel extends LabelPose {
  ownerId: string;
  featureId: number;
  text: string;
  raster: SdfTextRaster;
  bounds: Box;
  scale?: number;
  minSizeScale?: number;
  pointRadius?: number;
  anchor?: XY;
  screenOffset?: XY;
  priority?: number;
  allowOverlap?: boolean;
  padding?: number;
}
export interface LabelFrame {
  key: string;
  labels: readonly PlacedLabel[];
}
interface IndexedLayer {
  dataset: MapshaperDataset;
  layer: MapshaperLayer;
  shapes: MapshaperLayer['shapes'];
  arcs: MapshaperDataset['arcs'];
  revision: number;
  trees: InstanceType<typeof Flatbush>[];
  anchors: Map<number, XY | null>;
}
interface LabelCandidate {
  binding: LabelBinding;
  anchors: IndexedLayer['anchors'];
  id: number;
  text: string;
  priority: number;
  order: number;
}
interface LayoutRequest {
  key: string;
  content: string;
  generation: number;
  controller: AbortController;
  rangeController: AbortController;
  bindings: readonly LabelBinding[];
  view: AffineTransform;
  width: number;
  height: number;
  dpr: number;
  scale: number;
  candidates?: readonly LabelCandidate[];
  ranges: Set<Promise<void>>;
  rangeRetryTimer?: ReturnType<typeof setTimeout>;
  revision: number;
  scheduled: boolean;
}

const INDEX_CHUNK_SIZE = 8192;
const MAX_CANDIDATES = 20000,
  MAX_LABELS = 2000;
const EMPTY: LabelFrame = { key: '', labels: [] };

class LabelLayerError extends Error {
  constructor(
    readonly ownerId: string,
    cause: unknown,
  ) {
    super(
      `Labels for layer "${ownerId}": ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
}
function forLabelLayer<T>(ownerId: string, operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    throw new LabelLayerError(ownerId, error);
  }
}
export class BoundLabelManager {
  private indices = new Map<MapshaperLayer, IndexedLayer>();
  private ids = new WeakMap<object, number>();
  private serial = 0;
  private requested: LayoutRequest | null = null;
  private retainedRanges: AbortController | null = null;
  private frame: LabelFrame = EMPTY;
  private frameRequest = '';
  private frameGeneration = 0;
  private priorityLabels: readonly PlacedLabel[] = [];
  private frameView: AffineTransform | null = null;
  private frameScale = 1;
  private requestedContent = '';
  private frameContent = '';
  private task: Promise<void> = Promise.resolve();
  private disposed = false;
  private paused = false;
  readonly stats = {
    pending: false,
    candidates: 0,
    placed: 0,
    collisionSkipped: 0,
    capacitySkipped: 0,
    layouts: 0,
    layoutMs: 0,
    atlasBytes: 0,
    atlasPages: 0,
    glyphCount: 0,
    frameGlyphs: 0,
    missingLabels: 0,
    unsupportedLabels: 0,
    pendingLabels: 0,
  };
  constructor(
    private readonly invalidate: () => void,
    private readonly report: (error: Error) => void,
    private readonly atlas: LabelAtlasProvider,
  ) {}
  private identity(value: object | null | undefined): number {
    if (!value) return 0;
    let id = this.ids.get(value);
    if (!id) {
      id = ++this.serial;
      this.ids.set(value, id);
    }
    return id;
  }
  pause(value: boolean): void {
    if (this.paused === value) return;
    this.paused = value;
    if (value) this.cancelRequest();
  }
  request(
    bindings: readonly LabelBinding[],
    view: AffineTransform,
    width: number,
    height: number,
    dpr: number,
    navigating = false,
    scale = 1,
  ): LabelFrame {
    if (this.disposed) return EMPTY;
    const active = bindings.filter(
      (b) =>
        b.options.enabled !== false &&
        Math.abs(view.mx) >= (b.options.minScale ?? 0) &&
        Math.abs(view.mx) <= (b.options.maxScale ?? Infinity),
    );
    if (!active.length) {
      if (this.requested || this.indices.size) this.clear();
      return EMPTY;
    }
    const generation = this.atlas.generation;
    const content = JSON.stringify([
      dpr,
      generation,
      active.map((b) => [
        b.id,
        b.options,
        this.identity(b.dataset),
        this.identity(b.layer),
        this.identity(b.layer.shapes),
        this.identity(b.dataset.arcs),
        b.dataset.editVersion ?? 0,
        b.dataset.attributeVersion ?? 0,
        this.identity(b.mask),
        b.pointRadius,
      ]),
    ]);
    if (navigating && this.requested?.scheduled && this.requestedContent === content)
      return this.preview(view, width, height, scale);
    this.requestedContent = content;
    const key = JSON.stringify([
      view.mx,
      view.my,
      view.bx,
      view.by,
      cameraUniforms(view),
      width,
      height,
      content,
      scale,
    ]);
    if (!this.paused && key !== this.requested?.key) {
      this.cancelRequest(generation === this.requested?.generation);
      this.requested = {
        key,
        content,
        generation,
        controller: new AbortController(),
        rangeController: new AbortController(),
        bindings: active,
        view: view.clone(),
        width,
        height,
        dpr,
        scale,
        ranges: new Set(),
        revision: 0,
        scheduled: false,
      };
      this.schedule(this.requested);
    }
    return this.frameRequest === key ? this.frame : this.preview(view, width, height, scale);
  }

  private current(run: LayoutRequest): boolean {
    return this.requested === run && run.generation === this.atlas.generation;
  }

  private releaseRetainedRanges(): void {
    this.retainedRanges?.abort();
    this.retainedRanges = null;
  }

  private cancelRequest(handoff = false): void {
    const run = this.requested;
    this.requested = null;
    clearTimeout(run?.rangeRetryTimer);
    run?.controller.abort();
    if (handoff && run?.ranges.size) {
      // A surviving owner can subscribe before the previous view releases a shared range.
      this.releaseRetainedRanges();
      this.retainedRanges = run.rangeController;
    } else {
      run?.rangeController.abort();
      if (!handoff) this.releaseRetainedRanges();
    }
    this.stats.pending = false;
  }

  private schedule(run: LayoutRequest): void {
    if (run.scheduled) return;
    run.scheduled = true;
    this.stats.pending = true;
    this.task = this.task
      .catch(() => {})
      .then(async () => {
        await yieldTimerTurn();
        if (!this.current(run)) return;
        const revision = run.revision;
        try {
          await this.layout(run);
        } catch (error) {
          if (this.current(run))
            this.report(error instanceof Error ? error : new Error(String(error)));
        } finally {
          run.scheduled = false;
          if (this.current(run)) {
            if (this.retainedRanges) {
              this.releaseRetainedRanges();
              // Releasing old waiters may make queue capacity available.
              if (this.stats.missingLabels > 0) run.revision++;
            }
            this.stats.pending = run.ranges.size > 0;
            if (run.revision !== revision) this.schedule(run);
            else if (!run.ranges.size) run.candidates = undefined;
          }
        }
      });
  }

  private requestRelayout(run: LayoutRequest): void {
    if (!this.current(run)) return;
    run.revision++;
    this.schedule(run);
  }

  private prepareRanges(
    run: LayoutRequest,
    batch: readonly LabelTextRequest[],
    onRangeRetryAt: (retryAt: number) => void,
  ): void {
    const pending = this.atlas
      .prepare(batch, run.rangeController.signal, () => this.requestRelayout(run), onRangeRetryAt)
      .catch((error) => {
        if (this.current(run))
          this.report(error instanceof Error ? error : new Error(String(error)));
      })
      .finally(() => {
        run.ranges.delete(pending);
        if (!this.current(run)) return;
        this.stats.pending = run.scheduled || run.ranges.size > 0;
        if (!this.stats.pending) run.candidates = undefined;
      });
    run.ranges.add(pending);
  }

  preview(view: AffineTransform, width: number, height: number, scale = 1): LabelFrame {
    if (
      !this.frameView ||
      this.frameContent !== this.requestedContent ||
      this.frameGeneration !== this.atlas.generation ||
      this.disposed
    )
      return EMPTY;
    const previous = this.frameView;
    if (
      view.mx === previous.mx &&
      view.my === previous.my &&
      view.bx === previous.bx &&
      view.by === previous.by &&
      scale === this.frameScale &&
      cameraUniforms(view).every((value, i) => value === cameraUniforms(previous)[i])
    )
      return this.frame;
    const grid = new LabelCollisionGrid(),
      accepted = new Map<PlacedLabel, PlacedLabel>();
    for (const label of this.priorityLabels) {
      const labelScale = Math.max(label.minSizeScale ?? 0, Math.min(1, scale));
      const ground = label.anchor ?? previous.unproject(label.x, label.y);
      const [x, y] = view.project(...ground),
        offset = label.screenOffset ?? [0, 0];
      if (!Number.isFinite(x + y)) continue;
      const angle = Math.atan2(
        (Math.sin(label.angle) * view.my) / previous.my,
        (Math.cos(label.angle) * view.mx) / previous.mx,
      );
      const pose = {
        x: x + offset[0],
        y:
          y +
          offset[1] +
          (label.pointRadius === undefined
            ? 0
            : (label.raster.height * ((label.scale ?? 1) - labelScale)) / 2),
        angle,
      };
      const bounds = poseBounds(
        pose,
        label.raster.width * labelScale,
        label.raster.height * labelScale,
        label.padding ?? 2,
      );
      if (bounds[0] < 0 || bounds[1] < 0 || bounds[2] > width || bounds[3] > height) continue;
      if (!label.allowOverlap && grid.collides(bounds)) continue;
      grid.insert(bounds);
      accepted.set(label, { ...label, ...pose, bounds, scale: labelScale });
    }
    return {
      key:
        this.frame.key +
        ':nav:' +
        [view.mx, view.my, view.bx, view.by, ...cameraUniforms(view), width, height, scale].join(
          ':',
        ),
      labels: this.frame.labels.flatMap((label) => {
        const next = accepted.get(label);
        return next ? [next] : [];
      }),
    };
  }
  get placements() {
    const frame = this.frameGeneration === this.atlas.generation ? this.frame : EMPTY;
    return frame.labels.map((l) => ({
      ownerId: l.ownerId,
      featureId: l.featureId,
      text: l.text,
      x: l.x,
      y: l.y,
      angle: l.angle,
      bounds: [...l.bounds],
    }));
  }
  async settled(): Promise<void> {
    for (;;) {
      const task = this.task;
      await task;
      const ranges = this.requested?.ranges;
      if (ranges?.size) await Promise.all(ranges);
      else if (task === this.task) return;
    }
  }
  private async index(binding: LabelBinding, signal: AbortSignal): Promise<IndexedLayer> {
    const { dataset, layer } = binding,
      revision = dataset.editVersion ?? 0;
    const cached = this.indices.get(layer);
    if (
      cached &&
      cached.dataset === dataset &&
      cached.shapes === layer.shapes &&
      cached.arcs === dataset.arcs &&
      cached.revision === revision
    )
      return cached;
    const count = layer.shapes?.length ?? 0;
    const trees: InstanceType<typeof Flatbush>[] = [];
    let tree: InstanceType<typeof Flatbush>;
    let slice = performance.now();
    for (let id = 0; id < count; id++) {
      if (id % INDEX_CHUNK_SIZE === 0) {
        tree = new Flatbush(Math.min(INDEX_CHUNK_SIZE, count - id));
        trees.push(tree);
      }
      const points =
        layer.geometry_type === 'point' ? normalizePointShape(layer.shapes?.[id]) : null;
      const point = points?.length === 1 ? points[0] : null;
      const b: Box = point
        ? [point[0], point[1], point[0], point[1]]
        : await featureBounds(dataset, layer, id, signal);
      tree!.add(...(b.every(Number.isFinite) ? b : ([0, 0, 0, 0] as Box)));
      if ((id + 1) % INDEX_CHUNK_SIZE === 0 || id + 1 === count) tree!.finish();
      if (id % 256 === 0 && performance.now() - slice > 4) {
        await new Promise<void>((r) => setTimeout(r, 0));
        signal.throwIfAborted();
        slice = performance.now();
      }
    }
    signal.throwIfAborted();
    const result = {
      dataset,
      layer,
      shapes: layer.shapes,
      arcs: dataset.arcs,
      revision,
      trees,
      anchors: new Map<number, XY | null>(),
    };
    this.indices.set(layer, result);
    return result;
  }
  private async layout(run: LayoutRequest): Promise<void> {
    const signal = run.controller.signal;
    for (;;) {
      signal.throwIfAborted();
      try {
        await this.layoutBindings(run);
        return;
      } catch (error) {
        if (!this.current(run)) return;
        if (!(error instanceof LabelLayerError)) throw error;
        const remaining = run.bindings.filter((binding) => binding.id !== error.ownerId);
        if (remaining.length === run.bindings.length) throw error;
        this.report(error);
        run.bindings = remaining;
        run.candidates = run.candidates?.filter(
          (candidate) => candidate.binding.id !== error.ownerId,
        );
      }
    }
  }

  private async collectCandidates(run: LayoutRequest): Promise<LabelCandidate[]> {
    const {
      bindings,
      view,
      width,
      height,
      controller: { signal },
    } = run;
    const alive = new Set(bindings.map((b) => b.layer));
    for (const layer of this.indices.keys()) if (!alive.has(layer)) this.indices.delete(layer);
    const footprint = groundBounds(view, width, height, 32);
    const candidates: LabelCandidate[] = [];
    const compare = (a: LabelCandidate, b: LabelCandidate) =>
      b.priority - a.priority || b.order - a.order || a.id - b.id;
    for (let order = bindings.length - 1; order >= 0; order--) {
      signal.throwIfAborted();
      const binding = bindings[order],
        { layer, options } = binding;
      const index = await this.index(binding, signal);
      const text =
        options.field !== undefined
          ? (record: Record<string, unknown> | null | undefined) =>
              record && Object.hasOwn(record, options.field!) ? record[options.field!] : null
          : compileStyleExpression(options.text ?? '');
      const priority = compileStyleExpression(options.priority ?? 0);
      let records: Record<string, unknown>[] | undefined;
      let slice = performance.now();
      for (let chunk = 0; chunk < index.trees.length; chunk++) {
        if (performance.now() - slice > 4) {
          await new Promise<void>((r) => setTimeout(r, 0));
          signal.throwIfAborted();
          slice = performance.now();
        }
        const matches = index.trees[chunk].search(...footprint);
        const before = candidates.length,
          worst = before === MAX_CANDIDATES ? candidates[before - 1] : null;
        for (let i = 0; i < matches.length; i++) {
          if (i % 256 === 0 && performance.now() - slice > 4) {
            await new Promise<void>((r) => setTimeout(r, 0));
            signal.throwIfAborted();
            slice = performance.now();
          }
          const id = chunk * INDEX_CHUNK_SIZE + matches[i];
          if (binding.mask && binding.mask[id] !== 1) continue;
          const record =
            layer.data?.getRecordAt?.(id) ?? (records ??= layer.data?.getRecords?.())?.[id];
          const value = labelText(text(record));
          if (!value) continue;
          const p = priority(record);
          const candidate = {
            binding,
            anchors: index.anchors,
            id,
            text: value,
            priority: typeof p === 'number' && Number.isFinite(p) ? p : 0,
            order,
          };
          if (!worst || compare(candidate, worst) < 0) candidates.push(candidate);
        }
        if (candidates.length >= MAX_CANDIDATES && candidates.length !== before) {
          candidates.sort(compare);
          candidates.length = MAX_CANDIDATES;
        }
      }
    }
    candidates.sort(compare);
    return candidates;
  }

  private async layoutBindings(run: LayoutRequest): Promise<void> {
    const {
      bindings,
      view,
      width,
      height,
      dpr,
      content,
      scale,
      controller: { signal },
    } = run;
    clearTimeout(run.rangeRetryTimer);
    run.rangeRetryTimer = undefined;
    const start = performance.now();
    const candidates = (run.candidates ??= await this.collectCandidates(run));
    if (!this.current(run)) return;
    signal.throwIfAborted();
    this.atlas.begin();
    const grid = new LabelCollisionGrid(),
      labels: (PlacedLabel & { order: number })[] = [];
    const counts = new Map<string, number>();
    let retryAt = Infinity;
    const onRangeRetryAt = (time: number) => {
      retryAt = Math.min(retryAt, time);
    };
    let collisionSkipped = 0,
      capacitySkipped = 0,
      slice = performance.now();
    for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex++) {
      if (run.generation !== this.atlas.generation) return;
      const candidate = candidates[candidateIndex];
      if (candidateIndex % 128 === 0) {
        if (performance.now() - slice > 4) {
          await yieldTimerTurn(signal);
          if (!this.current(run)) return;
          slice = performance.now();
        }
        if (
          labels.length >= MAX_LABELS ||
          bindings.every((b) => (counts.get(b.id) ?? 0) >= (b.options.maxLabels ?? 1000))
        ) {
          capacitySkipped += candidates.length - candidateIndex;
          break;
        }
        const batch = candidates
          .slice(candidateIndex, candidateIndex + 128)
          .filter((c) => (counts.get(c.binding.id) ?? 0) < (c.binding.options.maxLabels ?? 1000))
          .map((c) => ({ text: c.text, options: c.binding.options }));
        if (batch.length) this.prepareRanges(run, batch, onRangeRetryAt);
      }
      signal.throwIfAborted();
      const { binding, id, text, order } = candidate,
        { dataset, layer, options } = binding;
      const minSizeScale = Math.min(1, 12 / (options.fontSize ?? 14)),
        labelScale = Math.max(minSizeScale, Math.min(1, scale)),
        pointRadius = layer.geometry_type === 'point' ? (binding.pointRadius ?? 4) : undefined;
      if (
        labels.length >= MAX_LABELS ||
        (counts.get(binding.id) ?? 0) >= (options.maxLabels ?? 1000)
      ) {
        capacitySkipped++;
        continue;
      }
      const measured = forLabelLayer(binding.id, () => this.atlas.measure(text, options, dpr));
      if (!measured) continue;
      const poses: (LabelPose & { anchor?: XY })[] = [];
      if (layer.geometry_type === 'point') {
        for (const p of normalizePointShape(layer.shapes?.[id])) {
          const [x, y] = view.project(p[0], p[1]);
          if (!Number.isFinite(x + y)) continue;
          poses.push({
            x,
            y: y - (measured.height * labelScale) / 2 - pointRadius! - 3,
            angle: 0,
            anchor: [p[0], p[1]],
          });
          if (poses.length >= 64) break;
        }
      } else {
        if (layer.geometry_type === 'polygon') {
          const { anchors } = candidate;
          if (!anchors.has(id)) {
            const paths = await featurePaths(dataset, layer, id, signal);
            anchors.set(id, await polygonAnchor(paths, signal));
          }
          const anchor = anchors.get(id);
          if (anchor) {
            const [x, y] = view.project(...anchor);
            if (Number.isFinite(x + y)) poses.push({ x, y, angle: 0, anchor });
          }
        } else if (layer.geometry_type === 'polyline') {
          const pose = await linePose(
            await featurePaths(dataset, layer, id, signal),
            view,
            width,
            height,
            measured.width * labelScale,
            options.placement !== 'horizontal',
            signal,
          );
          if (pose) poses.push({ ...pose, anchor: view.unproject(pose.x, pose.y) });
        }
      }
      if (!this.current(run)) return;
      let classified = false;
      for (const p of poses) {
        const pose = {
          ...p,
          x: p.x + (options.offset?.[0] ?? 0),
          y: p.y + (options.offset?.[1] ?? 0),
        };
        const box = poseBounds(
          pose,
          measured.width * labelScale,
          measured.height * labelScale,
          options.padding ?? 2,
        );
        if (box[0] < 0 || box[1] < 0 || box[2] > width || box[3] > height) continue;
        if (!options.allowOverlap && grid.collides(box)) continue;
        const raster = forLabelLayer(binding.id, () => this.atlas.get(text, options, dpr));
        if (!raster) {
          capacitySkipped++;
          classified = true;
          break;
        }
        grid.insert(box);
        const anchor = p.anchor ?? view.unproject(p.x, p.y),
          at = view.project(...anchor);
        labels.push({
          ...pose,
          scale: labelScale,
          minSizeScale,
          pointRadius,
          anchor,
          screenOffset: [pose.x - at[0], pose.y - at[1]],
          priority: candidate.priority,
          allowOverlap: options.allowOverlap,
          padding: options.padding,
          ownerId: binding.id,
          featureId: id,
          text,
          raster,
          bounds: box,
          order,
        });
        counts.set(binding.id, (counts.get(binding.id) ?? 0) + 1);
        classified = true;
        break;
      }
      if (!classified) collisionSkipped++;
      if (performance.now() - slice > 4) {
        await new Promise<void>((r) => setTimeout(r, 0));
        signal.throwIfAborted();
        slice = performance.now();
      }
    }
    if (!this.current(run)) return;
    signal.throwIfAborted();
    this.priorityLabels = labels.slice();
    labels.sort((a, b) => a.order - b.order || a.featureId - b.featureId);
    this.frameRequest = run.key;
    this.frameGeneration = run.generation;
    this.frame = { key: run.key + ':' + (this.stats.layouts + 1), labels };
    this.frameView = view.clone();
    this.frameScale = scale;
    this.frameContent = content;
    Object.assign(this.stats, {
      candidates: candidates.length,
      placed: labels.length,
      collisionSkipped,
      capacitySkipped,
      layouts: this.stats.layouts + 1,
      layoutMs: performance.now() - start,
      atlasBytes: this.atlas.bytes,
      atlasPages: this.atlas.pageCount,
      ...this.atlas.diagnostics,
    });
    if (Number.isFinite(retryAt)) {
      run.rangeRetryTimer = setTimeout(
        () => {
          run.rangeRetryTimer = undefined;
          this.requestRelayout(run);
        },
        Math.max(0, retryAt - Date.now()),
      );
    }
    this.invalidate();
  }
  invalidateLayout(): void {
    this.cancelRequest();
    this.frame = EMPTY;
    this.frameRequest = '';
    this.priorityLabels = [];
    this.frameView = null;
    this.frameContent = this.requestedContent = '';
  }

  clear(): void {
    this.invalidateLayout();
    this.indices.clear();
    this.atlas.clear();
    Object.assign(this.stats, {
      placed: 0,
      candidates: 0,
      collisionSkipped: 0,
      capacitySkipped: 0,
      atlasBytes: 0,
      atlasPages: 0,
      ...this.atlas.diagnostics,
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clear();
    this.atlas.dispose();
  }
}
