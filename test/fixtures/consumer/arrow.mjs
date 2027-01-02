import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Table, tableFromIPC, tableToIPC } from 'apache-arrow';
import { readVector } from '@mapseekai/emap/data';
import { fromArrowTable, toArrowTable } from '@mapseekai/emap/arrow';

const source = await readVector(
  {
    type: 'Feature',
    id: 'quay',
    geometry: { type: 'Point', coordinates: [10, 12] },
    properties: { name: '码头', count: 35 },
  },
  { id: 'stations', layerId: 'stations', crs: 'EPSG:4326' },
);
const other = createRequire(import.meta.url)('apache-arrow');
for (const encoding of ['native', 'wkb']) {
  const table = await toArrowTable(source, { encoding });
  const bytes = tableToIPC(table, 'stream');
  assert.ok(bytes.byteLength > 0, 'The host Arrow encoder produced an empty IPC stream');
  assert.ok(table instanceof Table, 'The extension must use the Arrow peer supplied by the host');
  for (const decoded of [tableFromIPC(bytes), other.tableFromIPC(bytes)]) {
    const result = await fromArrowTable(decoded);
    assert.equal(decoded.numRows, 1);
    const layer = result.layers[0];
    assert.equal(layer.geometry_type, 'point');
    assert.equal(layer.shapes.xx[0], 10);
    assert.equal(layer.shapes.yy[0], 12);
    assert.equal(layer.data.getRecordAt(0).name, '码头');
    assert.equal(layer.data.getRecordAt(0).count, 35);
    const exported = await toArrowTable(result, { encoding });
    assert.ok(exported instanceof Table);
    const replay = tableFromIPC(tableToIPC(exported));
    assert.equal(replay.numRows, 1);
    assert.equal(replay.getChild('name').get(0), '码头');
    assert.equal(replay.getChild('count').get(0), 35);
  }
  console.log('Host Apache Arrow round trip succeeded.', encoding, bytes.byteLength);
}
