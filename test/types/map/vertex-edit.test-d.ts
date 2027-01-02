import type { Emap } from '../../../src';
declare const map: Emap;
const handle = map.editing.nearestVertex([57, 12], 9);
if (handle) {
  void map.editing.beginVertex(handle);
  map.editing.preview([7, 4]);
  void map.editing.finish();
  map.editing.cancel();
  // @ts-expect-error coordinate length uses numeric units
  map.editing.preview(['7px', 4]);
  // @ts-expect-error vertex editing requires the feature and the captured version
  void map.editing.beginVertex(handle.vertex);
  // @ts-expect-error the preview handle cannot swap the captured version
  handle.snapshot = map.features.snapshot(handle.feature);
}
// @ts-expect-error hit tolerance is a pixel count
map.editing.nearestVertex([5, 3], '9px');
