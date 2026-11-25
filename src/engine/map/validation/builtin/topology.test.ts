import { expect, it } from 'vitest';
import { getDefaultMapshaperAdapter } from '../../../../integrations/mapshaper/adapter';
import type { EmapHostInternal } from '../../emap-host';
import { topologyValidator } from './topology';

it.each([
  ['warning', true],
  ['error', false],
] as const)('reports real crossing arcs at %s severity', async (severity, ok) => {
  const arcs = getDefaultMapshaperAdapter().createArcCollection([
    { xx: new Float64Array([0, 1]), yy: new Float64Array([0, 1]) },
    { xx: new Float64Array([0, 1]), yy: new Float64Array([1, 0]) },
  ]);
  const host = {
    _sources: new Map([['roads', { getDataset: () => ({ arcs }) }]]),
  } as unknown as EmapHostInternal;
  const report = await topologyValidator({ severity }).run(host, { label: 'test' });
  expect(report).toEqual({ ok, issues: [{ severity, message: 'roads: 1 self-intersection' }] });
});
