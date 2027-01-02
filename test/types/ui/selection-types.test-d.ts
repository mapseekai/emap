import type { Emap, FeatureRef, Tool, ToolEvent, PickResult, EmapServices } from '../../../src';
declare const map: Emap;
const select: EmapServices['selection'] = map.selection;
const handler: Tool = {
  id: 'select',
  mode: 'exclusive',
  click({ hits }: ToolEvent) {
    const features: FeatureRef[] = hits.flatMap((hit) =>
      hit.kind === 'vector' ? [hit.feature] : [],
    );
    select.set(features);
  },
};
const detach: () => void = map.tools.register(handler);
map.services.require('selection').set(select.getAll());
select.clear();
detach();
declare const hit: PickResult;
// @ts-expect-error rendered hits require a vector discriminator
select.set([hit.feature]);
// @ts-expect-error selected identities cannot be rendered layer addresses
select.set([hit.layer]);
// @ts-expect-error selections have readonly ordering
select.getAll().reverse();
// @ts-expect-error event arrays are read-only
map.on('selection', (selection: FeatureRef[]) => select.set(selection));
