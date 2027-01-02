import { type Context, defineComponent } from 'cordis';
import { Scene } from '../../../engine/rendering/scene/scene';
import { bindInput } from '../../../engine/view/input';
import type { MapSurface } from '../../../engine/view/surface';
import { EmapError } from '../../../shared/emap-error';
import { publish } from '../../composition/services';
import type { EmapEvents, EmapServices, MapAccess, WorkspaceServices } from '../../contracts';
import type { CameraState } from '../../../domain/snapshots/map';
import type { LayerSpecification } from '../../../domain/style/specification';
import type { Extent, Renderer } from '../../../domain/style/view';
import type { CRS } from '../../../domain/geo/crs/crs';
import { gpuFactory, decodeVectorTile } from '../scene/gpu';

interface ViewControl {
  onAdd(map: ViewClient): HTMLElement;
  onRemove(map: ViewClient): void;
}

/** Caller-bound ports for display plugins. */
export interface ViewClient extends MapAccess {
  readonly instanceId: string;
  readonly sources: WorkspaceServices['sources'];
  readonly mutation: WorkspaceServices['mutation'];
  readonly selection: EmapServices['selection'];
  getContainer(): HTMLElement;
  addControl(control: ViewControl): void;
  removeControl(control: ViewControl): void;
  getSources: WorkspaceServices['sources']['getSources'];
  getLayers(): readonly LayerSpecification[];
  getLayer(id: string): LayerSpecification | undefined;
  addLayer(layer: LayerSpecification, before?: string): void;
  applyStyle(id: string, spec: LayerSpecification, token?: string): void;
  getCamera(): CameraState;
  getExtent(): Extent;
  getDisplayCRS(): CRS;
  jumpTo(state: CameraState, token?: string): void;
  on<K extends keyof EmapEvents & string>(
    name: K,
    listener: (payload: EmapEvents[K]) => void,
  ): () => void;
}

declare module 'cordis' {
  interface Context {
    /** @internal */
    clientMap: ViewClient;
    /** @internal */
    painterFactory: (surface: MapSurface, renderer?: Renderer) => Scene;
    /** @internal */
    createMapScene: () => Scene;
  }
}
const surfaces = new WeakMap<ViewClient, MapSurface>();

export function installSurface(map: ViewClient, surface: MapSurface) {
  surfaces.set(map, surface);
  return () => {
    surfaces.delete(map);
    surface.dispose();
  };
}
export function mapSurface(ctx: Context) {
  const surface = surfaces.get(ctx.clientMap);
  if (!surface) throw new EmapError('SERVICE_DISPOSED', 'The map surface is closed');
  return surface;
}

/** A factory can be shared by a runtime. Its scenes and devices belong to individual maps. */
export function createPainterPlugin(defaultRenderer: Renderer) {
  return defineComponent({
    name: 'runtime.painter.' + defaultRenderer,
    provides: ['painterFactory'],
    apply(ctx) {
      ctx.provide('painterFactory', (surface, renderer = defaultRenderer) =>
        createScene(surface, renderer),
      );
    },
  });
}

export const canvasPainterPlugin = createPainterPlugin('canvas2d');
export const webglPainterPlugin = createPainterPlugin('webgl2');
export const webgpuPainterPlugin = createPainterPlugin('webgpu');

/** A map borrowing a headless workspace can also own its display locally. */
export function createScene(surface: MapSurface, renderer: Renderer = 'canvas2d') {
  return new Scene(
    surface.options.container,
    renderer,
    (reason) => surface.requestRender(reason),
    (error) => surface.fire('error', { error }),
    gpuFactory,
    decodeVectorTile,
    surface.options.gpuMeshBudgetBytes,
    surface.catalog.memory,
  );
}

/** Installs the scene and owns its device resources for the life of this map. */
export const renderPlugin = defineComponent({
  name: 'map.render',
  inject: ['clientMap', 'createMapScene'],
  async apply(ctx) {
    const surface = mapSurface(ctx);
    const scene = ctx.createMapScene();
    ctx.effect(() => () => surface.uninstall(scene));
    try {
      await scene.initialize();
    } catch (error) {
      if (ctx.fiber.isRunning) throw error;
      return;
    }
    if (!ctx.fiber.isRunning) return;
    const rendering = surface.install(scene);
    publish(ctx, 'rendering', rendering);
  },
});
export const navigationPlugin = defineComponent({
  name: 'map.navigation',
  inject: ['clientMap', 'rendering'],
  apply(ctx) {
    const surface = mapSurface(ctx);
    let unbind = bindInput(surface);
    const refresh = () => {
      unbind();
      unbind = bindInput(surface);
    };
    surface.on('device', refresh);
    ctx.effect(() => () => {
      surface.off('device', refresh);
      unbind();
    });
    publish(ctx, 'interactions', {
      register: (tool) => surface.tools.register(tool),
      list: () => surface.tools.list(),
      active: () => surface.tools.active(),
      acquire: (id) => surface.tools.acquire(id),
      activate: (id) => surface.tools.activate(id),
      enable: (id) => surface.tools.enable(id),
      disable: (id) => surface.tools.disable(id),
      enabled: (id) => surface.tools.enabled(id),
      cancel: () => surface.tools.cancel(),
    });
  },
});
