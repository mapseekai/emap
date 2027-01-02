import type { Emap, FeatureRef, AdvancedEdit, SourceLayerRef } from '../../../src';
declare const map: Emap;
declare const chosen: FeatureRef;
const target: SourceLayerRef = { sourceId: 'roads', dataLayerId: 'main' };
const merge = {
  type: 'mergeSelected',
  target,
  featureIds: ['west', 'east'],
} satisfies AdvancedEdit;
void map.editing.advanced(merge);
void map.mutation.advanced({ ...merge, attributeSource: chosen.featureId });
// @ts-expect-error the source row belongs to the identified data layer
void map.editing.advanced({ ...merge, attributeSource: chosen });
// @ts-expect-error an explicit list of stable feature IDs is required
void map.editing.advanced({ target, type: 'mergeSelected' });
