import { createEmapWorkerRuntime } from '@mapseekai/emap/analysis';
import { datasetColumns, retainDataset } from '@mapseekai/emap/compute';
import type { VectorDataset } from '@mapseekai/emap/data';

export async function residentSnapshot() {
  const runtime = createEmapWorkerRuntime({
    urls: { mapshaper: '/emap-worker.js' },
    residentVectorBytes: 64 * 1024 ** 2,
  });
  try {
    const count = 100_001;
    const ids = Float64Array.from({ length: count }, (_, i) => 2 ** 32 + i);
    const records = Array.from({ length: count }, (_, value) => ({ value }));
    const data: VectorDataset = {
      kind: 'vector',
      id: 'stations',
      name: 'stations',
      info: {},
      layers: [
        {
          id: 'measurements',
          sourceId: 'stations',
          name: 'measurements',
          layout: 'XY',
          geometry_type: 'table',
          shapes: null,
          featureIds: ids,
          fields: [
            { name: 'value', type: 'int32' },
            { name: 'note', type: 'string', nullable: true },
          ],
          data: {
            size: () => count,
            getFields: () => ['value', 'note'],
            getRecords: () => records,
            getRecordAt: (i) => records[i]!,
          },
        },
      ],
    };
    const pending = retainDataset(runtime, data, {
      datasetId: data.id,
      generation: 'import',
      revision: 0,
    });
    records[0]!.value = -1;
    const session = await pending;
    let pages = 0;
    try {
      const selected = [ids[0]!, ids[count - 1]!];
      const read = session.read();
      const fields = session.fields({
        layerId: 'measurements',
        ids: selected,
        columns: ['value', 'note'],
      });
      selected[0] = ids[1]!;
      const [restored, projection] = await Promise.all([read, fields]);
      const column = restored.layers[0]!.featureIds;
      if (
        !(column instanceof Float64Array) ||
        column === ids ||
        column.length !== count ||
        ids.length !== count ||
        column.at(-1) !== 2 ** 32 + count - 1 ||
        !datasetColumns(restored).includes(column) ||
        restored.layers[0]!.data!.getRecordAt(0).value !== 0
      )
        throw new Error('Snapshot identity or owned ID column was lost');
      const rows = projection.flatMap((batch) => batch.rows);
      if (
        rows.length !== 2 ||
        rows[0]?.value !== 0 ||
        rows[1]?.value !== count - 1 ||
        !rows.every((row) => Object.hasOwn(row, 'note') && row.note === undefined)
      )
        throw new Error('Queued projection lost its selection or sparse properties');
      pages = projection.length;
    } finally {
      await session.dispose();
    }
    const { leases, reserved, scopes } = runtime.stats;
    if (leases || scopes || reserved.residentBytes)
      throw new Error('Resident session retained resources');
    return {
      count,
      last: ids.at(-1),
      pages,
      scopes,
      leases,
      residentBytes: reserved.residentBytes,
    };
  } finally {
    await runtime.dispose();
  }
}
