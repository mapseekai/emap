import type { DataAdapters } from '../../../domain/data/adapters';
import type { DataLayer, FeatureId, VectorDataset } from '../../../domain/data/dataset';
import { createArcUsage } from '../../../domain/data/arc-usage';
import { indexFeatureIds } from '../../../domain/data/identity';
import type { AdvancedEdit } from '../../../domain/edit/advanced';
import type { Change } from '../../../domain/edit/changes';
import { featureGeometry } from '../../data/vector';

function checkSharedArcs(
  dataset: VectorDataset,
  layer: DataLayer,
  changes: readonly Change[],
): void {
  if (layer.geometry_type !== 'polyline' && layer.geometry_type !== 'polygon') return;
  const affected = new Set<FeatureId>();
  for (const change of changes)
    if (change.type === 'feature.replace' || change.type === 'feature.delete')
      affected.add(change.target.featureId);
  if (
    !affected.size ||
    !dataset.layers.some(
      (entry) =>
        entry !== layer &&
        (entry.geometry_type === 'polyline' || entry.geometry_type === 'polygon'),
    )
  )
    return;
  const usage = createArcUsage(dataset);
  const { featureOffsets, partOffsets, arcIds } = layer.shapes;
  for (let row = 0; row < layer.featureIds.length; row++) {
    if (!affected.has(layer.featureIds[row])) continue;
    const end = partOffsets[featureOffsets[row + 1]];
    for (let i = partOffsets[featureOffsets[row]]; i < end; i++)
      usage.forEachFeature(arcIds[i], (other) => {
        if (other.id !== layer.id)
          throw new RangeError('Shared arc is outside the authorized layer');
      });
  }
}

function selectedRows(layer: DataLayer, ids: readonly FeatureId[]): number[] {
  const index = indexFeatureIds(layer.featureIds);
  const seen = new Set<number>();
  for (const id of ids) {
    const row = index.get(id);
    if (row === undefined || seen.has(row))
      throw new RangeError('Missing or duplicate selected feature');
    seen.add(row);
  }
  if (!seen.size) throw new RangeError('Empty selection');
  return [...seen];
}

function mergePoints(layer: DataLayer, rows: number[]): object {
  const coordinates = [];
  for (const row of rows) {
    const geometry = featureGeometry(layer, row);
    if (geometry?.type === 'Point') coordinates.push(geometry.coordinates);
    else if (geometry?.type === 'MultiPoint')
      for (const point of geometry.coordinates) coordinates.push(point);
    else throw new RangeError('Missing selected point geometry');
  }
  return { type: 'MultiPoint', coordinates };
}

export async function planAdvancedEdit(
  dataset: VectorDataset,
  layer: DataLayer,
  input: AdvancedEdit,
  signal?: AbortSignal,
  adapters?: DataAdapters,
): Promise<Change[]> {
  signal?.throwIfAborted();
  if (
    !dataset.layers.includes(layer) ||
    layer.sourceId !== input.target.sourceId ||
    layer.id !== input.target.dataLayerId
  )
    throw new RangeError('Target is outside the requested source layer');
  const target = { sourceId: layer.sourceId, dataLayerId: layer.id };
  if (
    input.type === 'moveSelected' ||
    input.type === 'rotateSelected' ||
    input.type === 'scaleSelected'
  ) {
    selectedRows(layer, input.featureIds);
    const ids = [...input.featureIds];
    if (input.type === 'moveSelected')
      return [{ type: 'feature.translate', target, ids, delta: input.delta }];
    const anchor = input.anchor;
    if (input.type === 'rotateSelected')
      return [{ type: 'feature.rotate', target, ids, anchor, degrees: input.degrees }];
    return [{ type: 'feature.scale', target, ids, anchor, factor: input.factor }];
  }
  const changes: Change[] = [];
  const replace = (row: number, geometry: object) => {
    changes.push({
      type: 'feature.replace',
      target: { ...target, featureId: layer.featureIds[row] },
      geometry,
    });
  };
  const remove = (row: number) => {
    changes.push({
      type: 'feature.delete',
      target: { ...target, featureId: layer.featureIds[row] },
    });
  };
  if (input.type === 'mergeSelected') {
    const rows = selectedRows(layer, input.featureIds);
    const donor = input.attributeSource ?? input.featureIds[0];
    if (rows.length < 2 || !input.featureIds.includes(donor))
      throw new RangeError(
        'Merge requires at least two distinct features and a selected attribute source',
      );
    const retain = rows[input.featureIds.indexOf(donor)];
    if (layer.geometry_type === 'point') replace(retain, mergePoints(layer, rows));
    else {
      if (!adapters) throw new Error('Install an editing adapter');
      const { mergeGeometry } = await import('./paths');
      signal?.throwIfAborted();
      replace(retain, await mergeGeometry(dataset, layer, rows, adapters, signal));
    }
    for (const row of rows) if (row !== retain) remove(row);
  } else {
    if (layer.geometry_type !== 'polygon' && layer.geometry_type !== 'polyline')
      throw new TypeError('Expected path geometry');
    if (!adapters) throw new Error('Install an editing adapter');
    const { planPathEdits } = await import('./paths');
    signal?.throwIfAborted();
    const selected =
      input.type === 'splitSelected' || input.type === 'reshapeSelected'
        ? selectedRows(layer, input.featureIds)
        : input.type === 'addPart'
          ? selectedRows(layer, [input.featureId])
          : [];
    for (const result of await planPathEdits(dataset, layer, input, selected, adapters, signal)) {
      if (result.action === 'insert') {
        const record = result.origin === undefined ? {} : layer.data?.getRecordAt(result.origin);
        changes.push({
          type: 'feature.insert',
          target,
          geometry: result.geometry,
          properties: record ? structuredClone(record) : {},
        });
      } else if (result.action === 'delete') remove(result.row);
      else replace(result.row, result.geometry);
    }
  }
  if (!changes.length) throw new RangeError('No scoped geometry matched the edit');
  signal?.throwIfAborted();
  checkSharedArcs(dataset, layer, changes);
  return changes;
}
