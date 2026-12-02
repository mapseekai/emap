import { expect, it } from 'vitest';
import { Bounds } from '../../geo/bounds';
import { EditHistory } from '../edit-history';
import { asMutableTopologySource } from '../../source/source';
import { TopologySource } from '../../../engine/map/topology-source';
import { ReprojectMapCommand } from './reproject-map';

it('restores the applied datasets and view when undoing a reprojection fails', () => {
  const before = { layers: [], info: { crs_string: 'EPSG:4326' } };
  const after = { layers: [], info: { crs_string: 'EPSG:3857' } };
  const sources = ['roads', 'rivers'].map((name) => new TopologySource(name));
  for (const source of sources) source.setDataset(after);
  let crs = 'EPSG:3857';
  let fail = true;
  const history = new EditHistory();
  history.push(
    new ReprojectMapCommand({
      replacements: sources.map((source) => ({
        source: asMutableTopologySource(source),
        before,
        after,
      })),
      before: { crs: 'EPSG:4326', extent: new Bounds(0, 0, 1, 1) },
      after: { crs: 'EPSG:3857', extent: new Bounds(0, 0, 10, 10) },
      applyViewState(state) {
        crs = state.crs;
        if (fail && state.crs === 'EPSG:4326') throw new Error('View restoration failed');
      },
      publishViewState() {},
    }),
  );

  expect(() => history.undo()).toThrow('View restoration failed');
  expect(sources.map((source) => source.getDataset())).toEqual([after, after]);
  expect(crs).toBe('EPSG:3857');
  expect(history.canUndo()).toBe(true);
  expect(history.canRedo()).toBe(false);

  fail = false;
  history.undo();
  expect(sources.map((source) => source.getDataset())).toEqual([before, before]);
  expect(crs).toBe('EPSG:4326');
});
