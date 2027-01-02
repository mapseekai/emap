import type { EmapServices, EmapEvents, WorkspaceServices, OperationCalls, Services } from '@mapseekai/emap/contracts';
import type { ScopeAPI } from '@mapseekai/emap/runtime';
import { measurePlugin } from '@fixture/geo-tools';

export async function measure(
  map: ScopeAPI<EmapServices, EmapEvents>,
  workspace: Services<WorkspaceServices>,
  operations: OperationCalls,
) {
  const installation = map.use(measurePlugin);
  await installation.ready;
  map.once('geo.measure:finish', ({ meters }) => meters.toFixed(2));
  map.services.require('geo.measure').start('distance');
  const total = await operations.run('geo.length', { source: 'roads' });
  total.meters.toFixed(2);
  // @ts-expect-error workspace services cannot expose a map's tool
  workspace.get('geo.measure');
  // @ts-expect-error get() is optional for installations in a different instance
  map.services.get('geo.measure').start('area');
  // @ts-expect-error wrong mode
  map.services.require('geo.measure').start('line');
  // @ts-expect-error unknown service
  map.services.has('unknown.tool');
  // @ts-expect-error wrong event payload
  map.on('geo.measure:finish', (payload: { km: number }) => payload.km);
  // @ts-expect-error wrong operation argument
  await operations.run('geo.length', { source: 42 });
  // @ts-expect-error dynamic operation IDs require the untyped entry
  await operations.run('geo.lenght', { source: 'roads' });
  // @ts-expect-error result is not an area
  total.area.toFixed();
  await installation.dispose();
}
