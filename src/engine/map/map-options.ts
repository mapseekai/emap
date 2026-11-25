import type { WorkerRuntime } from '@mapseekai/tasklane';
import type { MapshaperWorkerPool } from '../core/mapshaper-worker-pool';
import type { MapLibreIntegrationOptions } from '../../integrations/maplibre/maplibre-service';

export type ExpressionEvaluationPolicy = 'trusted' | 'disabled';

export interface MapOptions {
  /** Borrowed tasklane runtime; the application remains responsible for disposal. */
  workerRuntime?: WorkerRuntime;
  /** Main-map backend. Defaults to webgl2; unavailable GPU backends reject creation without silent fallback. */
  renderer?: import('./renderer').RendererBackend;
  /** Optional MSDF worker URL for GPU labels; publish its sibling msdf/ assets too. */
  msdfWorkerUrl?: string | URL;
  /** URL of a project-owned MSDF font manifest. GPU labels fetch only the glyph shards they use. */
  msdfGlyphPackUrl?: string | URL;
  /** Bounded GPU geometry preparation Worker. Defaults to the sibling emap-geometry-worker.js. */
  geometryWorkerUrl?: string | URL;
  /** Independent half-device-pixel filtering for opaque solid strokes in every renderer. Defaults to false; source coordinates never change. */
  screenPathFiltering?: boolean;
  /** Omit or pass false for full source detail. An object enables line/polygon display LOD (pixelTolerance: >0..64 CSS pixels, default 0.5). */
  geometryLod?: false | { pixelTolerance?: number };
  container: string | HTMLElement;
  interactive?: boolean;
  /** Native MapLibre basemap and online-overlay integration. */
  mapLibre?: MapLibreIntegrationOptions;
  /**
   * Controls APIs that forward JavaScript expressions to mapshaper
   * (`applyExpression`, `filterFeatures`, `sortFeatures`, `splitLayer`, and
   * command options such as `where` / `calc`).
   *
   * Defaults to `'disabled'` so apps loading untrusted layer config or
   * remote datasets cannot accidentally execute arbitrary JavaScript.
   * Apps that load only their own data may opt in to `'trusted'` here or
   * via {@link Emap.setExpressionPolicy}.
   *
   * BREAKING: prior to this release the default was `'trusted'`.
   */
  expressionPolicy?: ExpressionEvaluationPolicy;
  /**
   * Routing for dataset-replace operations (clip, dissolve, union,
   * mosaic, simplify, project, ...).
   *
   * - `false` (default) — every op runs synchronously on the main thread.
   * - `true` — every op routes through a Web Worker, freeing the main
   *   thread during heavy work. Adds ~50-100ms pack/unpack overhead per
   *   op so it's a slowdown for tiny datasets.
   * - `'auto'` — route through the worker only when the source dataset's
   *   arc vertex count is at least {@link workerThreshold}. Best of both
   *   worlds for mixed-size workloads.
   *
   * Selection-level operations (translateSelected, rotateSelected,
   * vertex commands) always run on the main thread regardless of this
   * flag — their per-vertex cost is far below the worker round-trip
   * overhead.
   */
  useWorker?: boolean | 'auto';
  /**
   * Vertex-count threshold for `useWorker: 'auto'`. Datasets whose
   * `arcs.getPointCount()` is at least this large route through the
   * worker; smaller datasets stay on the main thread. Default `50000`.
   * Ignored when `useWorker` is a boolean.
   */
  workerThreshold?: number;
  /**
   * URL of the worker bundle (`emap-worker.js`). Resolved against
   * `document.baseURI` when relative. Only consulted when `useWorker`
   * is truthy. Defaults to `'emap-worker.js'` (sibling of the page).
   */
  workerUrl?: string;
  /**
   * Number of worker threads to maintain. Each adds one mapshaper
   * instance, so peak parallelism = `workerPoolSize`. Default `1`
   * (single-worker, the historical behaviour). Set to e.g.
   * `navigator.hardwareConcurrency - 1` to scale up — useful when
   * the app dispatches multiple independent dataset-replace ops in
   * parallel (one per source). Workers spawn lazily, so a high
   * `workerPoolSize` doesn't pay the spawn cost up-front.
   *
   * Ignored when `workerPool` is supplied (the caller's pool already
   * configures its own size).
   */
  workerPoolSize?: number;
  /**
   * Pre-constructed worker pool. Only consulted when the resolved worker mode
   * is not `false`; takes precedence over `workerUrl` / `workerPoolSize`.
   *
   * The `Emap` instance adopts exclusive ownership of this pool and destroys
   * it from {@link Emap.remove}. Do not pass the same pool to multiple maps.
   * When worker mode is disabled, the option is ignored and ownership stays
   * with the caller.
   */
  workerPool?: MapshaperWorkerPool;
  /**
   * Override the engine's per-call routing decision whenever a worker
   * pool exists (`useWorker` `'auto'` or `true`). Receives the parsed
   * command head set, vertex count, the current `mode`, and the
   * engine's default decision; return `true` to route through the
   * worker, `false` to keep on the main thread. The default decision
   * tree handles cheap commands (rename-fields / sort / …) and
   * expensive ones (buffer / clean / dissolve / …) but apps with
   * domain knowledge can refine it here — including demoting specific
   * commands to the main thread under `true`.
   */
  workerRouting?: import('./worker-routing').WorkerRoutingFn;
}
