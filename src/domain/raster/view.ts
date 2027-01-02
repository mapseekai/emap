import type { CancellationSignal } from '../../shared/cancellation-signal';
import type { RasterLayerSpecification, RasterPaint } from '../style/specification';
import type { BinaryFile } from '../source/config';
import type { RasterMetadata, RasterProcessingStats, RasterReference, RasterWindow } from './types';
export type RasterDisplayLayer = RasterLayerSpecification;

/** Native TIFF import controls apply only to this request. The layer's paint belongs to this map. */
export interface RasterOpenOptions {
  readonly overviewFile?: BinaryFile;
  readonly signal?: CancellationSignal;
  readonly crs?: string;
  readonly noData?: number | null;
  readonly workerCount?: number;
  readonly workerUrl?: string;
  readonly workerScheduling?: 'spatial' | 'cache-aware';
  readonly style?: RasterPaint;
}

export interface RasterDisplayStats {
  readonly cachedTiles: number;
  readonly activeReads: number;
  readonly queuedReads: number;
  readonly readRequests: number;
  readonly taskLifecycle: Readonly<{
    queued: number;
    loadTileStarted: number;
    planSucceeded: number;
    planEmpty: number;
    loadTileFailed: number;
  }>;
  readonly plannedLevels: readonly { readonly level: number; readonly count: number }[];
  readonly planning: {
    readonly tileBudgetPerLayer: number;
    readonly layers: readonly {
      readonly id: string;
      readonly grid: readonly [number, number];
      readonly tiles: number;
      readonly selectedLevel?: number;
    }[];
  };
  readonly performance: Readonly<Record<string, number>>;
  readonly cachedBytes: number;
  readonly presentedTiles: number;
  readonly committedFrames: number;
  readonly pendingFrames: number;
  readonly interacting: boolean;
}

export interface RasterDisplayService {
  addFile(id: string, file: BinaryFile, options?: RasterOpenOptions): Promise<RasterMetadata>;
  getLayers(): readonly RasterLayerSpecification[];
  getBounds(id: string): Promise<RasterWindow>;
  getStats(): RasterDisplayStats;
  getProcessingStats(id: string): RasterProcessingStats | undefined;
  setStyle(id: string, style: RasterPaint): void;
  remove(id: string): Promise<void>;
  toReferences(): readonly RasterReference[];
}
