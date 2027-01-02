import { defineComponent } from 'cordis';
import type { XY } from '../../../domain/data/dataset';
import { equalsCRS } from '../../../domain/geo/crs/crs';
import type { LayerSpecification } from '../../../domain/style/specification';
import type { ViewChange } from '../../../domain/style/view';
import { projectPositions } from '../../../engine/data/project';
import { EmapError } from '../../../shared/emap-error';
import type { EmapEvents, CameraState, CRS, Extent } from '../../contracts';
import { defaultDataAdapters } from '../data/adapters';

/** Styles only cross explicit display-ID pairs. Camera sync is independent and opt-in. */
export interface LinkOptions {
  readonly camera?: boolean;
  readonly styles?: readonly (readonly [from: string, to: string])[];
  readonly bidirectional?: boolean;
  readonly onError?: (error: Error) => void;
}

/** Minimal view and event ports used by camera and style linkage. */
export interface LinkedMap {
  readonly instanceId: string;
  getCamera(): CameraState;
  getExtent(): Extent;
  getDisplayCRS(): CRS;
  jumpTo(state: CameraState, token?: string): void;
  on<K extends 'move' | 'style' | 'dispose'>(
    name: K,
    listener: (payload: EmapEvents[K]) => void,
  ): () => void;
  getLayer(id: string): LayerSpecification | undefined;
  applyStyle(id: string, spec: LayerSpecification, token?: string): void;
}
const LINK = 'emap.link/';
let sequence = 0;

function retainedIdentity(
  input: LayerSpecification,
  target: LayerSpecification,
): LayerSpecification {
  if (input.type !== target.type)
    throw new EmapError('INVALID_INPUT', 'Linked display layers must have the same type');
  const copy = structuredClone(input);
  copy.id = target.id;
  copy.source = target.source;
  if (copy.type !== 'raster' && target.type !== 'raster') {
    if (target['source-layer'] === undefined) delete copy['source-layer'];
    else copy['source-layer'] = target['source-layer'];
  }
  return copy;
}

function edgeSamples({ extent: [x0, y0, x1, y1], camera }: ViewChange): XY[] {
  const sample: XY[] = [camera.center];
  for (let step = 0; step <= 16; step++) {
    const u = x0 + ((x1 - x0) * step) / 16,
      v = y0 + ((y1 - y0) * step) / 16;
    sample.push([u, y0], [u, y1], [x0, v], [x1, v]);
  }
  return sample;
}

/** Pairs exactly two public clients. Returns one idempotent detach function for either lifetime. */
export function linkMaps(a: LinkedMap, b: LinkedMap, options: LinkOptions = {}): () => void {
  if (a === b) throw new EmapError('INVALID_INPUT', 'Expected two different map instances');
  const cleanups: Array<() => void> = [];
  const lifetime = new AbortController();
  let active: AbortController | undefined;
  const disconnect = () => {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    active?.abort();
    for (const off of cleanups.splice(0)) off();
  };
  const report = (value: unknown) => {
    const error = value instanceof Error ? value : new Error(String(value));
    if (options.onError) options.onError(error);
    else globalThis.reportError(error);
  };
  const bind = (source: LinkedMap, target: LinkedMap, reverse: boolean) => {
    const token = () => LINK + source.instanceId + '/' + String(++sequence);
    const pairs = new Map<string, { layerId: string; source: string; target: string }>();
    for (const [first, second] of options.styles ?? []) {
      const id = reverse ? second : first,
        layerId = reverse ? first : second;
      const left = source.getLayer(id),
        right = target.getLayer(layerId);
      if (!left || !right || left.type !== right.type || pairs.has(id))
        throw new EmapError('INVALID_INPUT', 'Expected unique pairs of matching display layers');
      pairs.set(id, { layerId, source: left.source, target: right.source });
    }
    if (pairs.size) {
      cleanups.push(
        source.on('style', (event) => {
          if (event.token?.startsWith(LINK) || !event.layer) return;
          const pair = pairs.get(event.layerId);
          if (!pair || pair.source !== event.layer.source) return;
          try {
            const layer = target.getLayer(pair.layerId);
            if (!layer || layer.source !== pair.target) return;
            target.applyStyle(pair.layerId, retainedIdentity(event.layer, layer), token());
          } catch (error) {
            report(error);
          }
        }),
      );
    }
    if (!options.camera) return;
    const sync = async (view: ViewChange) => {
      if (view.token?.startsWith(LINK)) return;
      active?.abort();
      const controller = new AbortController();
      active = controller;
      const { signal } = controller;
      try {
        const crs = target.getDisplayCRS(),
          same = equalsCRS(view.crs, crs);
        const native = edgeSamples(view);
        const [center, ...boundary] = same
          ? native
          : await projectPositions(view.crs, crs, native, signal, defaultDataAdapters);
        if (signal.aborted || lifetime.signal.aborted || !equalsCRS(crs, target.getDisplayCRS()))
          return;
        const [x0, y0, x1, y1] = target.getExtent();
        const current = target.getCamera();
        const width = (x1 - x0) * current.scale,
          height = (y1 - y0) * current.scale;
        let dx = 0,
          dy = 0;
        for (const [x, y] of boundary) {
          dx = Math.max(dx, Math.abs(x - center[0]));
          dy = Math.max(dy, Math.abs(y - center[1]));
        }
        const scale = Math.min(width / (dx * 2), height / (dy * 2));
        if (![...center, scale].every(Number.isFinite) || scale <= 0)
          throw new EmapError('UNSUPPORTED_CRS', 'Cannot fit transformed camera to the target');
        target.jumpTo({ center, scale }, token());
      } catch (error) {
        if (!signal.aborted) report(error);
      }
    };
    cleanups.push(
      source.on('move', (event) => {
        void sync(event);
      }),
    );
  };
  try {
    cleanups.push(a.on('dispose', disconnect), b.on('dispose', disconnect));
    bind(a, b, false);
    if (options.bidirectional) bind(b, a, true);
    return disconnect;
  } catch (error) {
    disconnect();
    throw error;
  }
}

/** Installs one optional pairing on the requesting instance. */
export function linkMapsPlugin({ target, ...options }: LinkOptions & { target: LinkedMap }) {
  return defineComponent({
    name: 'display.link',
    inject: ['clientMap'],
    apply(ctx) {
      ctx.effect(() => linkMaps(ctx.clientMap, target, options));
    },
  });
}
