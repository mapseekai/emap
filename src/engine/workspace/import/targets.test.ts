import { describe, expect, it } from 'vitest';
import { CRSDefinitions, createCRSService, parseCRS } from '../../../domain/geo/crs/crs';
import { resolveTargets, type InputTarget, type TargetDirectory } from './targets';

const { WGS84, WebMercator, CGCS2000 } = CRSDefinitions;
const empty: TargetDirectory = { reserved: new Set(), datasets: [] };
const input = (id: string, opts: Partial<InputTarget> = {}): InputTarget => ({
  id,
  type: 'vector',
  crs: WGS84,
  paths: true,
  ...opts,
});

describe('workspace target planning', () => {
  it('groups lossless declarations in either order and preserves distinct axes', () => {
    const full = createCRSService().convert(WGS84, 'projjson');
    for (const [a, b] of [
      [full, WGS84],
      [WGS84, full],
    ]) {
      const plan = resolveTargets(empty, [input('a', { crs: a }), input('b', { crs: b })], {
        preserveCrs: true,
      });
      expect(plan.items[0].group).toBe(plan.items[1].group);
      expect(plan.crs).toEqual(full);
      expect(plan.items[0].group?.crs).toEqual(full);
      expect(plan.buildCount).toBe(1);
      expect(plan.items.some((item) => item.transform)).toBe(false);
      expect(
        resolveTargets(empty, [input('x', { crs: a, sourceCrs: b })]).items[0].original,
      ).toEqual(full);
    }
    expect(
      resolveTargets(empty, [input('a'), input('b', { crs: parseCRS('OGC:CRS84') })], {
        preserveCrs: true,
      }).buildCount,
    ).toBe(2);
  });
  it('chooses the first spatial CRS and counts distinct path groups, including forward references', () => {
    const plan = resolveTargets(empty, [
      input('table', { type: 'table', crs: undefined, paths: false }),
      input('c', { target: { source: 'd' } }),
      input('b', { crs: WebMercator }),
      input('d', { target: 'new' }),
      input('a'),
      input('tiles', { type: 'raster-tile', crs: undefined, paths: false }),
    ]);
    const [table, c, b, d, a, tiles] = plan.items;
    expect(plan.crs).toEqual(WGS84);
    expect(c.group).toBe(d.group);
    expect(b.group).toBe(a.group);
    expect(table.group).toBe(a.group);
    expect(tiles.group).toBeUndefined();
    expect(b.transform).toBe(true);
    expect(plan.buildCount).toBe(2);
  });
  it('distinguishes batch new, explicit new and persisted defaults', () => {
    const choices: TargetDirectory = {
      crs: WebMercator,
      reserved: new Set(['existing']),
      datasets: [{ id: 'dataset', crs: WebMercator, sourceIds: ['existing'], isDefault: true }],
    };
    const {
      items: [a, b, c, d, e, f],
      buildCount,
    } = resolveTargets(
      choices,
      [
        input('a'),
        input('b'),
        input('c', { target: 'new' }),
        input('d', { target: 'auto' }),
        input('e', { target: { source: 'existing' } }),
        input('f', { target: 'auto', preserveCrs: true, paths: false }),
      ],
      { target: 'new' },
    );
    expect(a.group).toBe(b.group);
    expect(a.group).not.toBe(c.group);
    expect(d.group).toBe(e.group);
    expect(d.group?.datasetId).toBe('dataset');
    expect(f.group?.crs).toEqual(WGS84);
    expect(buildCount).toBe(3);
  });
  it('never promotes independent targets or assumes unknown CRSs are equal', () => {
    const dir = {
      reserved: new Set(['z']),
      datasets: [{ id: 'independent', crs: WGS84, sourceIds: ['z'], isDefault: false }],
    };
    expect(resolveTargets(dir, [input('a')]).items[0].group?.datasetId).toBeUndefined();
    expect(() =>
      resolveTargets(empty, [input('a', { crs: { type: 'unknown', coordinateSystem: null } })]),
    ).toThrowError(expect.objectContaining({ code: 'CRS_REQUIRED' }));
    expect(() =>
      resolveTargets(empty, [input('a', { crs: CGCS2000 }), input('b')], {
        target: 'new',
        preserveCrs: true,
      }),
    ).toThrowError(expect.objectContaining({ code: 'CRS_CONFLICT' }));
  });
  it('rejects duplicate, missing, self, cyclic and incompatible targets', () => {
    for (const list of [
      [input('x'), input('x')],
      [input('x', { target: { source: 'x' } })],
      [input('a', { target: { source: 'b' } })],
      [input('a', { target: { source: 'b' } }), input('b', { target: { source: 'a' } })],
      [
        input('a', { target: { source: 'b' }, preserveCrs: true }),
        input('b', { crs: WebMercator, preserveCrs: true }),
      ],
      [input('t', { type: 'raster', target: 'auto' })],
    ])
      expect(() => resolveTargets(empty, list)).toThrow();
  });
  it('does not establish a working CRS for a table or image', () => {
    const plan = resolveTargets(empty, [
      input('tab', { type: 'table', crs: undefined, paths: false }),
      input('image', { type: 'image', paths: false, crs: undefined }),
    ]);
    expect(plan.crs).toBeUndefined();
    expect(plan.buildCount).toBe(0);
  });
});
