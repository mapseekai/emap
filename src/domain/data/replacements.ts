import type { CancellationSignal } from '../../shared/cancellation-signal';
import type { VectorDataset } from './dataset';

/** The trusted host looks up an opaque private result handle scoped to the authorized destination. */
export interface ReplacementRequest {
  readonly datasetId: string;
  readonly assetId: string;
  readonly signal?: CancellationSignal;
}

/** Returns an already decoded native asset; this callback never receives a URL or filesystem path. */
export type DatasetResolver = (
  request: ReplacementRequest,
) => VectorDataset | Promise<VectorDataset>;
