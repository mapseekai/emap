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
   * Controls worker routing for dataset-replace operations such as `clip`,
   * `dissolve`, and `project`.
   *
   * - `false` (default) keeps operations on the main thread.
   * - `true` selects a Web Worker by default.
   * - `'auto'` keeps operations containing only cheap commands, such as
   *   `rename-fields` and `sort`, on the main thread by default. Other
   *   operations use {@link workerThreshold}.
   *
   * Worker execution requires a pool. With a pool, {@link workerRouting}
   * can override the default decision in `'auto'` and `true` modes.
   *
   * Selection-level operations such as `translateSelected` and vertex commands
   * always run on the main thread.
   */
  useWorker?: boolean | 'auto';
  /**
   * Base threshold for automatic worker routing. Defaults to `50_000`.
   * If any command is expensive, such as `buffer` or `dissolve`, the
   * effective threshold is half this value, rounded down.
   *
   * An operation containing `classify` uses the total record count across
   * all layers in the working dataset. Other operations use its arc vertex
   * count. The default decision selects a worker when the count meets or
   * exceeds the effective threshold.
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
   * Overrides the default routing decision when a worker pool exists.
   * The callback receives the command, parsed command names, vertex and
   * record counts, worker mode, base threshold, and default decision.
   * Return `true` to use the worker or `false` to run on the main thread.
   */
  workerRouting?: import('./worker-routing').WorkerRoutingFn;
}
