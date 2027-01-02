import type { Emap, SourceLayerRef } from '../../../src';
import type { SplitCutter } from '../../../src/runtime/contracts';
declare const map: Emap;
declare const target: SourceLayerRef;
const point = { type: 'point', coordinates: [0, 1] } satisfies SplitCutter;
const line = {
  type: 'polyline',
  coordinates: [
    [5, 0],
    [1, 2],
  ],
} satisfies SplitCutter;
const split = { target, type: 'splitSelected', featureIds: [1, 'second'], cutter: point } as const;
void map.editing.advanced(split);
void map.mutation.advanced({ ...split, cutter: line });
// @ts-expect-error the cutter is a line or a point
void map.editing.advanced({ ...split, cutter: { type: 'polygon', coordinates: [] } });
// @ts-expect-error a point needs both coordinates
void map.editing.advanced({ ...split, cutter: { type: 'point', coordinates: [1] } });
// @ts-expect-error a split needs the target data layer
void map.editing.advanced({ ...split, target: { sourceId: 'only' } });
