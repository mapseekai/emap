import { applyEditCommands } from './composite';
import { describe, it, expect } from 'vitest';
import { planSharedArcSplit } from './split-shared-arcs';
import { SplitSharedArcsCommand } from '../../../engine/map/edit-commands/split-shared-arcs';
import { getDefaultMapshaperAdapter } from '../../../integrations/mapshaper/adapter';
import { EventDispatcher } from '../../../shared/events';
import type {
  MapshaperDataset,
  MapshaperLayer,
  ReadonlyArcCollection,
} from '../../../shared/types/mapshaper-types';
import { Bounds } from '../../geo/bounds';
import type { TopologySource } from '../../source/source';

function buildFixture() {
  const xx = new Float64Array([0, 1, 1, 2, 1, 0, 1, 2, 2, 1]);
  const yy = new Float64Array([0, 0, 0, 0, 0, 0, 1, 1, 1, 1]);
  const nn = new Int32Array([2, 2, 2, 2, 2]);
  const ii = new Int32Array([0, 2, 4, 6, 8]);

  let storedNn: any = nn,
    storedXx: any = xx,
    storedYy: any = yy,
    storedIi: any = ii,
    retained = 0;

  const arcs = {
    size: () => storedNn.length,
    getVertexData: () => ({
      xx: storedXx,
      yy: storedYy,
      nn: storedNn,
      ii: storedIi,
      zz: null,
      bb: null,
    }),
    updateVertexData(newNn: Int32Array, newXx: Float64Array, newYy: Float64Array) {
      storedNn = newNn;
      storedXx = newXx;
      storedYy = newYy;
      const ii2 = new Int32Array(newNn.length);
      let cur = 0;
      for (let i = 0; i < newNn.length; i++) {
        ii2[i] = cur;
        cur += newNn[i];
      }
      storedIi = ii2;
      retained = 0;
    },
    getRetainedInterval: () => retained,
    setRetainedInterval: (v: number) => {
      retained = v;
    },
  } as any;

  const layerA = { name: 'A', geometry_type: 'polygon', shapes: [[[0, 1, 2]]] } as any;
  const layerB = { name: 'B', geometry_type: 'polygon', shapes: [[[3, ~1, 4]]] } as any;
  const source = {
    getArcs: () => arcs,
    getLayers: () => [layerA, layerB],
    refreshDisplayArcs: () => {},
  } as any;

  return { arcs, layerA, layerB, source, state: () => ({ retained }) };
}

function buildPublicSourceFixture() {
  const arcs = getDefaultMapshaperAdapter().createArcCollection([
    { xx: new Float64Array([0, 1]), yy: new Float64Array([0, 1]) },
  ]);
  const queryArcs: ReadonlyArcCollection = {
    size: () => arcs.size(),
    getArcIter: (arcId) => arcs.getArcIter(arcId),
    getVertexData: () => arcs.getVertexData!(),
  };
  const layer: MapshaperLayer = { geometry_type: 'polyline', shapes: [[[0]], [[0]]] };
  const dataset: MapshaperDataset = { arcs, layers: [layer] };
  const source: TopologySource = Object.assign(new EventDispatcher(), {
    id: 'custom-source',
    type: 'topology' as const,
    getExtent: () => new Bounds(0, 0, 1, 1),
    getArcs: () => arcs,
    getDataset: () => dataset,
    getLayers: () => dataset.layers,
    export: async () => new Blob(),
  });
  const createCommand = () => {
    const plan = planSharedArcSplit(source, [{ layer, featureId: 0 }], dataset.layers);
    if (!plan) throw new Error('Expected an arc split');
    return new SplitSharedArcsCommand(plan);
  };
  return { arcs, queryArcs, dataset, layer, source, createCommand };
}

describe('planSharedArcSplit', () => {
  it('returns null when selection has no shared boundary', () => {
    const { source, layerA } = buildFixture();
    const plan = planSharedArcSplit(source, [{ layer: layerA, featureId: 0 }], [layerA]);
    expect(plan).toBeNull();
  });

  it('duplicates arcs shared with unselected features', () => {
    const { source, layerA, layerB } = buildFixture();
    const plan = planSharedArcSplit(source, [{ layer: layerA, featureId: 0 }], [layerA, layerB]);
    expect(plan).not.toBeNull();
    expect(plan!.appendedArcs).toHaveLength(1);
    expect(plan!.remaps).toHaveLength(1);
    expect(plan!.remaps[0].newShape).toEqual([[0, 5, 2]]);
    expect(plan!.remaps[0].originalShape).toEqual([[0, 1, 2]]);
    expect(plan!.originalArcCount).toBe(5);
  });

  it('uses layer identity when different layers share the same name and feature id', () => {
    const { source, layerA, layerB } = buildFixture();
    layerB.name = layerA.name;

    const plan = planSharedArcSplit(source, [{ layer: layerA, featureId: 0 }], [layerA, layerB]);

    expect(plan).not.toBeNull();
    expect(plan!.remaps).toHaveLength(1);
  });

  it('preserves direction of reversed arc references in selection', () => {
    const { source, arcs, layerA, layerB } = buildFixture();
    layerA.shapes[0] = [[0, ~1, 2]];
    const plan = planSharedArcSplit(source, [{ layer: layerA, featureId: 0 }], [layerA, layerB]);
    expect(plan).not.toBeNull();
    expect(plan!.remaps[0].newShape).toEqual([[0, ~5, 2]]);
    void arcs;
    void layerB;
  });
});

describe('SplitSharedArcsCommand', () => {
  it('do() appends the new arc and rewrites only the selected shape', () => {
    const { source, arcs, layerA, layerB } = buildFixture();
    const plan = planSharedArcSplit(source, [{ layer: layerA, featureId: 0 }], [layerA, layerB])!;
    new SplitSharedArcsCommand(plan).do();
    expect(arcs.size()).toBe(6);
    expect(layerA.shapes[0]).toEqual([[0, 5, 2]]);
    expect(layerB.shapes[0]).toEqual([[3, ~1, 4]]);
  });

  it('do() throws before mutating when the arc count drifted from the plan', () => {
    const { source, arcs, layerA, layerB } = buildFixture();
    const plan = planSharedArcSplit(source, [{ layer: layerA, featureId: 0 }], [layerA, layerB])!;
    arcs.updateVertexData(
      new Int32Array([2, 2, 2, 2, 2, 3]),
      new Float64Array(13),
      new Float64Array(13),
    );
    const command = new SplitSharedArcsCommand(plan);

    expect(() => applyEditCommands([command])).toThrow(
      'SplitSharedArcsCommand: expected 5 arcs before do(), found 6',
    );
    expect(arcs.size()).toBe(6);
    expect(arcs.getVertexData().nn).toEqual(new Int32Array([2, 2, 2, 2, 2, 3]));
    expect(layerA.shapes[0]).toEqual([[0, 1, 2]]);
    expect(layerB.shapes[0]).toEqual([[3, ~1, 4]]);
  });

  it('rejects appending to a query-only arc collection before changing geometry', () => {
    const { arcs, queryArcs, layer, source, createCommand } = buildPublicSourceFixture();
    source.getArcs = () => queryArcs;
    const command = createCommand();
    const message = 'appendArcs: arc collection must provide getVertexData and updateVertexData';

    expect(() => command.do()).toThrow(message);
    expect(() => applyEditCommands([command])).toThrow(message);
    expect(arcs.size()).toBe(1);
    expect(layer.shapes).toEqual([[[0]], [[0]]]);
  });

  it('rejects undo when the arc collection can no longer be truncated', () => {
    const { arcs, queryArcs, layer, source, createCommand } = buildPublicSourceFixture();
    const command = createCommand();
    command.do();
    source.getArcs = () => queryArcs;

    expect(() => command.undo()).toThrow(
      'truncateArcs: arc collection must provide updateVertexData',
    );
    expect(arcs.size()).toBe(2);
    expect(layer.shapes).toEqual([[[1]], [[0]]]);
    source.getArcs = () => arcs;
    command.undo();
    expect(arcs.size()).toBe(1);
    expect(layer.shapes).toEqual([[[0]], [[0]]]);
  });

  it.each([
    ['frozen dataset', (dataset: MapshaperDataset) => Object.freeze(dataset)],
    [
      'read-only editVersion',
      (dataset: MapshaperDataset) => Object.defineProperty(dataset, 'editVersion', { value: 0 }),
    ],
    [
      'inherited read-only editVersion',
      (dataset: MapshaperDataset) =>
        Reflect.setPrototypeOf(dataset, {
          get editVersion() {
            return 0;
          },
        }),
    ],
  ] as const)('rejects %s before writing arcs or shapes', (_label, makeReadOnly) => {
    const { arcs, dataset, layer, createCommand } = buildPublicSourceFixture();
    makeReadOnly(dataset);
    const command = createCommand();
    const message = 'SplitSharedArcsCommand: editVersion is not writable';

    expect.soft(() => applyEditCommands([command])).toThrow(message);
    expect.soft(() => command.do()).toThrow(message);
    expect.soft(arcs.size()).toBe(1);
    expect(layer.shapes).toEqual([[[0]], [[0]]]);
  });

  it('undo() restores original shapes and arc count', () => {
    const { source, arcs, layerA, layerB } = buildFixture();
    const plan = planSharedArcSplit(source, [{ layer: layerA, featureId: 0 }], [layerA, layerB])!;
    const cmd = new SplitSharedArcsCommand(plan);
    cmd.do();
    cmd.undo();
    expect(arcs.size()).toBe(5);
    expect(layerA.shapes[0]).toEqual([[0, 1, 2]]);
    expect(layerB.shapes[0]).toEqual([[3, ~1, 4]]);
  });

  it('preserves the retained interval across do/undo', () => {
    const { source, layerA, layerB, arcs } = buildFixture();
    arcs.setRetainedInterval(17);
    const plan = planSharedArcSplit(source, [{ layer: layerA, featureId: 0 }], [layerA, layerB])!;
    const command = new SplitSharedArcsCommand(plan);
    command.do();
    expect(arcs.getRetainedInterval()).toBe(17);
    command.undo();
    expect(arcs.getRetainedInterval()).toBe(17);
  });
});
