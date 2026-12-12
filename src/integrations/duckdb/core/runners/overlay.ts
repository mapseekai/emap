import { resolveLayerInList } from '../../../../domain/source/layer-utils';
import type { Table } from 'apache-arrow';
import type { MapshaperDataset, MapshaperLayer } from '../../../../shared/types/mapshaper-types';
import { alignSecondaryDatasetCrs } from '../dataset-crs';
import { DuckDbOperationError } from '../../errors';
import {
  arrowResultToDataset,
  datasetToArrowInput,
  pipelineMessages,
  requireRuntime,
  runPipeline,
} from '../pipeline';
import { type DuckDbRuntime } from '../../runtime';
import { buildOverlaySql, type OverlayDuckDbFunction } from '../sql/overlay';

export interface OverlayRunnerOptions {
  signal?: AbortSignal;
  inputLayer?: string | number;
  maskLayer?: string | number;
  outputLayer?: string;
  inputGeometryColumn?: string;
  maskGeometryColumn?: string;
}

export interface OverlayOperation {
  id: string;
  duckDbFunction: OverlayDuckDbFunction;
}

function getSelectedLayer(
  dataset: MapshaperDataset,
  selector: string | number | undefined,
): MapshaperLayer | undefined {
  return resolveLayerInList(dataset.layers ?? [], selector ?? 0) ?? undefined;
}

function isEmptyLayer({ data, shapes }: MapshaperLayer): boolean {
  return !shapes?.length && (!data || (data.getRecords?.().length ?? data.size?.()) === 0);
}

function datasetWithEmptyMaskGeometry(
  inputDataset: MapshaperDataset,
  maskDataset: MapshaperDataset,
  alignedMaskDataset: MapshaperDataset,
  opts: OverlayRunnerOptions,
): MapshaperDataset | null {
  const inputLayer = getSelectedLayer(inputDataset, opts.inputLayer);
  const maskLayer = getSelectedLayer(alignedMaskDataset, opts.maskLayer);
  if (
    !inputLayer?.geometry_type ||
    !maskLayer ||
    maskLayer.geometry_type ||
    !isEmptyLayer(maskLayer)
  )
    return null;
  if (alignedMaskDataset !== maskDataset) {
    const originalLayer = getSelectedLayer(maskDataset, opts.maskLayer);
    if (!originalLayer || !isEmptyLayer(originalLayer)) return null;
  }

  return {
    ...alignedMaskDataset,
    layers: (alignedMaskDataset.layers ?? []).map((layer) =>
      layer === maskLayer
        ? { ...layer, geometry_type: inputLayer.geometry_type, shapes: [] }
        : layer,
    ),
  };
}

export async function runOverlayTool(
  inputDataset: MapshaperDataset,
  maskDataset: MapshaperDataset,
  opts: OverlayRunnerOptions,
  operation: OverlayOperation,
  runtime: DuckDbRuntime | null = null,
): Promise<MapshaperDataset> {
  opts.signal?.throwIfAborted();
  const rt = requireRuntime(runtime);
  const messages = pipelineMessages(operation.id);
  const inputGeometryColumn = opts.inputGeometryColumn ?? 'geometry';
  const maskGeometryColumn = opts.maskGeometryColumn ?? 'geometry';

  let input: Table;
  let mask: Table;
  try {
    const alignedMaskDataset = await alignSecondaryDatasetCrs(inputDataset, maskDataset);
    opts.signal?.throwIfAborted();
    input = datasetToArrowInput(
      inputDataset,
      { layer: opts.inputLayer, geometryColumn: inputGeometryColumn },
      operation.id,
    );
    try {
      mask = datasetToArrowInput(
        alignedMaskDataset,
        { layer: opts.maskLayer, geometryColumn: maskGeometryColumn },
        operation.id,
      );
    } catch (err) {
      const emptyMaskDataset = datasetWithEmptyMaskGeometry(
        inputDataset,
        maskDataset,
        alignedMaskDataset,
        opts,
      );
      if (!emptyMaskDataset) throw err;
      mask = datasetToArrowInput(
        emptyMaskDataset,
        { layer: opts.maskLayer, geometryColumn: maskGeometryColumn },
        operation.id,
      );
    }
  } catch (err) {
    opts.signal?.throwIfAborted();
    throw new DuckDbOperationError('conversion-failed', messages.inputConversion, { cause: err });
  }

  return runPipeline({
    label: operation.id,
    runtime: rt,
    signal: opts.signal,
    inputs: [
      { table: input, prefix: 'emap_duckdb_overlay_input' },
      { table: mask, prefix: 'emap_duckdb_overlay_mask' },
    ],
    buildSql: ([inputTableName, maskTableName]) =>
      buildOverlaySql({
        duckDbFunction: operation.duckDbFunction,
        inputGeometryColumn,
        inputTableName: inputTableName!,
        maskGeometryColumn,
        maskTableName: maskTableName!,
      }),
    convertResult: (resultTable) =>
      arrowResultToDataset(
        resultTable,
        { layerName: opts.outputLayer, geometryColumn: inputGeometryColumn },
        inputDataset,
        operation.id,
      ),
  });
}
