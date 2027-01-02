import type { Emap } from '../../../src';
declare const map: Emap;
map.setGeometryLod({ pixelTolerance: 2 }).setScreenPathFiltering(true);
map.setGeometryLod(false).setScreenPathFiltering(false);
const counts: ReturnType<Emap['geometryStats']> = map.geometryStats('roads');
if (counts) {
  const delta: number = counts.original - counts.displayed;
  void delta;
  // @ts-expect-error counters are exposed read-only
  counts.generation++;
}
// @ts-expect-error screen filtering needs a boolean
map.setScreenPathFiltering('false');
// @ts-expect-error enabling specifies the display error budget
map.setGeometryLod(true);
// @ts-expect-error error tolerance is numeric
map.setGeometryLod({ pixelTolerance: '2' });
