import type { ArcCollection } from '../../shared/types/mapshaper-types';

interface DisplayLodOperations {
  getAdapter(): {
    getAvgSegment(arcs: ArcCollection): number;
    simplifyArcsFast(arcs: ArcCollection, segmentLength: number): ArcCollection;
  };
  prepare(
    arcs: ArcCollection,
    signal: AbortSignal,
  ): Promise<{ arcs: ArcCollection; segmentLength: number }>;
}

const LARGE_DATASET_THRESHOLD = 5e5;

/**
 * Wraps a Mapshaper ArcCollection and provides Level of Detail (LOD) switching.
 * For large datasets (>500k points), prepares a low-detail copy on the first
 * explicit LOD request.
 *
 * Based on Mapshaper's gui-display-arcs.mjs implementation.
 */
export class DisplayArcs {
  private _unfilteredArcs: ArcCollection;
  private _filteredArcs: ArcCollection | null = null;
  private _filteredSegLen = 0;
  private _dirty: boolean;
  private _controller: AbortController | null = null;
  private _ready: Promise<void> = Promise.resolve();
  private _disposed = false;

  constructor(
    arcs: ArcCollection,
    private readonly operations: DisplayLodOperations,
    private readonly onReady?: () => void,
    private readonly onError?: (error: unknown) => void,
  ) {
    this._unfilteredArcs = arcs;
    this._dirty = (arcs.getPointCount?.() ?? 0) > LARGE_DATASET_THRESHOLD;
  }

  markDirty(): void {
    this._controller?.abort();
    if (this.onReady) {
      this._filteredArcs = null;
      this._filteredSegLen = 0;
    }
    this._dirty = true;
  }

  get ready(): Promise<void> {
    return this._ready;
  }

  private _prepare(): void {
    this._controller?.abort();
    const controller = (this._controller = new AbortController());
    this._dirty = false;
    this._ready = this.operations
      .prepare(this._unfilteredArcs, controller.signal)
      .then((result) => {
        if (controller.signal.aborted || this._disposed) return;
        this._filteredArcs = result.arcs;
        this._filteredSegLen = result.segmentLength;
        this.onReady?.();
      })
      .catch((error) => {
        if (!controller.signal.aborted && !this._disposed) this.onError?.(error);
      });
  }

  dispose(): void {
    this._disposed = true;
    this._controller?.abort();
    this._filteredArcs = null;
  }

  private _initFilteredArcs(): void {
    const arcs = this._unfilteredArcs;
    const vertexData = arcs.getVertexData?.();

    if (vertexData?.zz) {
      const filterPct = 0.08;
      const nth = Math.ceil((arcs.getPointCount?.() ?? 0) / LARGE_DATASET_THRESHOLD);
      const currInterval = arcs.getRetainedInterval?.() ?? 0;
      const filterZ = arcs.getThresholdByPct?.(filterPct, nth) ?? 0;
      this._filteredArcs = arcs.setRetainedInterval?.(filterZ)?.getFilteredCopy?.() ?? null;
      arcs.setRetainedInterval?.(currInterval);
      if (this._filteredArcs) {
        this._filteredSegLen = this.operations.getAdapter().getAvgSegment(this._filteredArcs);
      }
    } else {
      const adapter = this.operations.getAdapter();
      this._filteredSegLen = adapter.getAvgSegment(arcs) * 4;
      this._filteredArcs = adapter.simplifyArcsFast(arcs, this._filteredSegLen);
    }
  }

  getScaledArcs(unitsPerPixel: number, pixelTolerance = 0): ArcCollection {
    if (pixelTolerance === 0 || this._disposed) return this._unfilteredArcs;
    unitsPerPixel *= pixelTolerance / 0.5;
    if (this.onReady) {
      if (this._filteredArcs && this._filteredArcs.size() !== this._unfilteredArcs.size())
        this.markDirty();
      if (
        this._dirty &&
        (this._unfilteredArcs.getPointCount?.() ?? 0) > LARGE_DATASET_THRESHOLD &&
        unitsPerPixel > this._filteredSegLen * 1.5
      )
        this._prepare();
      this._filteredArcs?.setRetainedInterval?.(this._unfilteredArcs.getRetainedInterval?.() ?? 0);
      return this._filteredArcs && unitsPerPixel > this._filteredSegLen * 1.5
        ? this._filteredArcs
        : this._unfilteredArcs;
    }
    const wantFiltered = this._filteredArcs !== null && unitsPerPixel > this._filteredSegLen * 1.5;

    if (this._filteredArcs) {
      const arcCountChanged = this._filteredArcs.size() !== this._unfilteredArcs.size();
      if (arcCountChanged || (this._dirty && wantFiltered)) {
        this._initFilteredArcs();
        this._dirty = false;
      }
    } else if (this._dirty) {
      const pointCount = this._unfilteredArcs.getPointCount?.() ?? 0;
      if (pointCount > LARGE_DATASET_THRESHOLD) {
        this._initFilteredArcs();
      }
      this._dirty = false;
    }

    if (this._filteredArcs) {
      this._filteredArcs.setRetainedInterval?.(this._unfilteredArcs.getRetainedInterval?.() ?? 0);
    }

    const useFiltered = this._filteredArcs && unitsPerPixel > this._filteredSegLen * 1.5;
    return useFiltered ? this._filteredArcs! : this._unfilteredArcs;
  }

  getArcs(): ArcCollection {
    return this._unfilteredArcs;
  }

  hasLOD(): boolean {
    return this._filteredArcs !== null;
  }
}
