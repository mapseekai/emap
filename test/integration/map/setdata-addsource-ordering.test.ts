import { createTestMap, fixtureSet } from '../../utils/plugin-test-map';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import mapshaper from 'mapshaper';
import { Emap } from '../../../src/engine/map/map';
import { Selection } from '../../../src/engine/map/selection';
import { EditHistory } from '../../../src/domain/edit/edit-history';
import { TopologySource } from '../../../src/domain/source/topology-source';
function setPrivate(target: object, key: string, value: unknown): void {
  fixtureSet(target, key, value);
}
async function createBareMap(): Promise<{
  map: Emap;
  scheduleRender: ReturnType<typeof vi.fn>;
}> {
  const map = (await createTestMap()) as Emap;
  const scheduleRender = vi.fn();
  setPrivate(map, '_sources', new globalThis.Map());
  setPrivate(map, '_sourceListeners', new globalThis.Map());
  setPrivate(map, '_layers', []);
  setPrivate(map, '_effectiveLayersCache', []);
  setPrivate(map, '_defaultLayersDirty', false);
  setPrivate(map, '_layerArcIdsCache', new globalThis.Map());
  setPrivate(map, '_listeners', {});
  setPrivate(map, '_selection', new Selection());
  setPrivate(map, '_history', new EditHistory());
  setPrivate(map, '_scheduleRender', scheduleRender);
  const projection: {
    crs: string | null;
    setCRS: ReturnType<typeof vi.fn>;
  } = {
    crs: null,
    setCRS: vi.fn((crs: string) => {
      projection.crs = crs;
    }),
  };
  setPrivate(map, '_projection', projection);
  setPrivate(map, '_viewport', { setCRS: vi.fn() });
  return { map, scheduleRender };
}
describe('setData/addSource registration ordering', () => {
  const origParse = Reflect.get(mapshaper.internal as object, 'parseCommands');
  const origRun = Reflect.get(mapshaper.internal as object, 'runParsedCommands');
  beforeEach(() => {
    Reflect.set(
      mapshaper.internal as object,
      'parseCommands',
      vi.fn(() => [{ name: 'i', options: {} }]),
    );
    Reflect.set(
      mapshaper.internal as object,
      'runParsedCommands',
      vi.fn((_c: any[], _j: any, cb: any) => {
        cb(null, {
          catalog: {
            getDefaultTargets: () => [{ dataset: { layers: [{ name: 'L' }], info: {} } }],
          },
        });
      }),
    );
  });
  afterEach(() => {
    Reflect.set(mapshaper.internal as object, 'parseCommands', origParse);
    Reflect.set(mapshaper.internal as object, 'runParsedCommands', origRun);
  });
  const input = { filename: 'a.geojson', content: new Uint8Array([1]) };
  it('rejects addSource before setData without leaving a registered shell', async () => {
    const { map, scheduleRender } = await createBareMap();
    const src = new TopologySource('s');
    await expect(map.addSource('s', src)).rejects.toMatchObject({
      code: 'source-load-rejected',
    });
    await src.setData(input);
    expect(src.getDataset()).toBeTruthy();
    expect(src.getLayers()).toHaveLength(1);
    expect(map.getSource('s')).toBeUndefined();
    expect(scheduleRender).not.toHaveBeenCalled();
  });
  it('await setData BEFORE addSource: addSource back-fills + render scheduled', async () => {
    const { map, scheduleRender } = await createBareMap();
    const src = new TopologySource('s');
    await src.setData(input);
    expect(src.getDataset()).toBeTruthy();
    await map.addSource('s', src);
    expect(scheduleRender).toHaveBeenCalled();
  });
});
