import { describe, expect, it, vi } from 'vitest';
import { DatasetReplaceCommand } from './dataset-replace';
import type { TopologySource } from '../../source/source';
import type { MapshaperDataset } from '../../../shared/types/mapshaper-types';
import { EventDispatcher } from '../../../shared/events';
import { Bounds } from '../../geo/bounds';

function makeSource() {
  return {
    setDataset: vi.fn(),
    fire: vi.fn(),
  } as unknown as TopologySource & { setDataset: ReturnType<typeof vi.fn> };
}

const before = { layers: [{ name: 'before', shapes: [] }] } as unknown as MapshaperDataset;
const after = { layers: [{ name: 'after', shapes: [] }] } as unknown as MapshaperDataset;

describe('DatasetReplaceCommand', () => {
  it('round-trip do() then undo() ends on `before`', () => {
    const source = makeSource();
    const cmd = new DatasetReplaceCommand({ source, before, after, label: 'Clip x' });
    cmd.do();
    cmd.undo();
    expect(source.setDataset).toHaveBeenNthCalledWith(1, after, false);
    expect(source.setDataset).toHaveBeenNthCalledWith(2, before, false);
  });

  it.each(['do', 'undo'] as const)('rejects a read-only source before applying %s', (phase) => {
    const source: TopologySource = Object.assign(new EventDispatcher(), {
      id: 'read-only',
      type: 'topology' as const,
      getExtent: () => new Bounds(0, 0, 1, 1),
      getArcs: () => undefined,
      getDataset: () => before,
      getLayers: () => before.layers,
      export: async () => new Blob(),
    });
    const cmd = new DatasetReplaceCommand({ source, before, after, label: 'Clip x' });
    expect(() => cmd[phase]()).toThrow(
      expect.objectContaining({
        name: 'TypeError',
        message: 'Dataset replacement requires a source with setDataset',
      }),
    );
  });

  it('restores the previous dataset when a setter mutates before throwing', () => {
    const source = makeSource();
    const failure = new Error('Could not replace the dataset');
    let dataset = before;
    source.setDataset.mockImplementation((next: MapshaperDataset) => {
      dataset = next;
      if (next === after) throw failure;
    });
    const cmd = new DatasetReplaceCommand({ source, before, after, label: 'Clip x' });

    expect(() => cmd.do()).toThrow(failure);
    expect(dataset).toBe(before);
    expect(source.setDataset.mock.contexts).toEqual([source, source]);
  });

  it('exposes the label for historychange', () => {
    const cmd = new DatasetReplaceCommand({
      source: makeSource(),
      before,
      after,
      label: 'Erase parks',
    });
    expect(cmd.label).toBe('Erase parks');
  });
});
