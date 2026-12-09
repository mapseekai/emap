import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import mapshaper from 'mapshaper';
import { VertexMoveCommand } from './vertex-move';
import type { TopologySource } from '../../../domain/source/source';
import { TopologySource as TopologySourceImpl } from '../topology-source';
import { bitmapRevisionFor } from '../../rendering/layer-presentation';
import { getDefaultMapshaperAdapter } from '../../../integrations/mapshaper/adapter';
import type { MapshaperDataset } from '../../../shared/types/mapshaper-types';

describe('VertexMoveCommand', () => {
  const original = Reflect.get(mapshaper.internal as object, 'snapVerticesToPoint');
  let snapSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    snapSpy = vi.fn();
    Reflect.set(mapshaper.internal as object, 'snapVerticesToPoint', snapSpy);
  });

  afterEach(() => {
    Reflect.set(mapshaper.internal as object, 'snapVerticesToPoint', original);
  });

  function makeSource(): TopologySource {
    return {
      refreshDisplayArcs: vi.fn(),
      markDisplayArcsDirty: vi.fn(),
    } as unknown as TopologySource;
  }

  it('do() snaps vertices to the recorded `to` coordinate', () => {
    const arcs = {} as any;
    const source = makeSource();
    const cmd = new VertexMoveCommand({
      vertexIds: [1, 2, 3],
      from: [0, 0],
      to: [10, 20],
      arcs,
      source,
    });
    cmd.do();
    expect(snapSpy).toHaveBeenCalledWith([1, 2, 3], [10, 20], arcs);
    expect((source as any).markDisplayArcsDirty).toHaveBeenCalled();
  });

  it('undo() snaps vertices back to the recorded `from` coordinate', () => {
    const arcs = {} as any;
    const source = makeSource();
    const cmd = new VertexMoveCommand({
      vertexIds: [4, 5],
      from: [-1, -2],
      to: [9, 8],
      arcs,
      source,
    });
    cmd.undo();
    expect(snapSpy).toHaveBeenCalledWith([4, 5], [-1, -2], arcs);
  });

  it('round-trip do() then undo() produces equivalent calls', () => {
    const arcs = {} as any;
    const source = makeSource();
    const cmd = new VertexMoveCommand({
      vertexIds: [0],
      from: [1, 1],
      to: [2, 2],
      arcs,
      source,
    });
    cmd.do();
    cmd.undo();
    expect(snapSpy).toHaveBeenNthCalledWith(1, [0], [2, 2], arcs);
    expect(snapSpy).toHaveBeenNthCalledWith(2, [0], [1, 1], arcs);
  });

  it.each([
    'live arcs',
    'detached arcs',
  ] as const)('bumps the revision and invalidates display arcs when replay uses %s', (kind) => {
    const live = kind === 'live arcs';
    const makeArcs = () =>
      getDefaultMapshaperAdapter().createArcCollection([
        { xx: Float64Array.of(0, 1), yy: Float64Array.of(0, 1) },
      ]);
    const arcs = makeArcs();
    const dataset: MapshaperDataset = {
      arcs: live ? arcs : makeArcs(),
      layers: [],
      editVersion: 7,
    };
    const source = new TopologySourceImpl('move');
    source.setDataset(dataset, false);
    const dirty = vi.spyOn(source, 'markDisplayArcsDirty');
    const command = new VertexMoveCommand({
      vertexIds: [1],
      from: [1, 1],
      to: [2, 2],
      arcs,
      source,
    });

    command.undo();
    expect(dataset.editVersion).toBe(8);
    expect(bitmapRevisionFor(dataset)).toBe(live ? 7 : 8);
    command.do();
    expect(dataset.editVersion).toBe(9);
    expect(bitmapRevisionFor(dataset)).toBe(live ? 7 : 9);
    expect(dirty).toHaveBeenCalledTimes(2);
  });

  describe('mergeable + merge', () => {
    it('matches another VertexMoveCommand on identical (source, vertexIds)', () => {
      const arcs = {} as any;
      const source = makeSource();
      const a = new VertexMoveCommand({
        vertexIds: [1, 2],
        from: [0, 0],
        to: [1, 1],
        arcs,
        source,
      });
      const b = new VertexMoveCommand({
        vertexIds: [1, 2],
        from: [1, 1],
        to: [2, 2],
        arcs,
        source,
      });
      expect(b.mergeable(a)).toBe(true);
    });

    it('rejects merge when sources differ', () => {
      const arcs = {} as any;
      const a = new VertexMoveCommand({
        vertexIds: [1],
        from: [0, 0],
        to: [1, 1],
        arcs,
        source: makeSource(),
      });
      const b = new VertexMoveCommand({
        vertexIds: [1],
        from: [1, 1],
        to: [2, 2],
        arcs,
        source: makeSource(),
      });
      expect(b.mergeable(a)).toBe(false);
    });

    it('rejects merge when vertexIds differ', () => {
      const arcs = {} as any;
      const source = makeSource();
      const a = new VertexMoveCommand({
        vertexIds: [1, 2],
        from: [0, 0],
        to: [1, 1],
        arcs,
        source,
      });
      const b = new VertexMoveCommand({
        vertexIds: [1, 3],
        from: [1, 1],
        to: [2, 2],
        arcs,
        source,
      });
      expect(b.mergeable(a)).toBe(false);
    });

    it('merge() adopts the new `to` and preserves the original `from`', () => {
      const arcs = {} as any;
      const source = makeSource();
      const a = new VertexMoveCommand({ vertexIds: [1], from: [0, 0], to: [1, 1], arcs, source });
      const b = new VertexMoveCommand({ vertexIds: [1], from: [1, 1], to: [5, 7], arcs, source });
      a.merge(b);
      a.do();
      expect(snapSpy).toHaveBeenLastCalledWith([1], [5, 7], arcs);
      a.undo();
      expect(snapSpy).toHaveBeenLastCalledWith([1], [0, 0], arcs);
    });
  });
});
