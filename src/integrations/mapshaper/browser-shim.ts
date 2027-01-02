import * as buffer from 'buffer';
import iconv from '../../shared/types/iconv-shim';
import mproj from 'mproj';
import Flatbush from 'flatbush';
import KDBush from 'kdbush';
import * as geographiclib from 'geographiclib-geodesic';
import * as togeojson from '@tmcw/togeojson';

// The browser build has no EPSG init files. Seed the vendor-owned cache for
// exports and native sessions before any command parses an authority code.
const projection = mproj as unknown as {
  internal: { mproj_insert_libcache(name: string, contents: string): void };
};
projection.internal.mproj_insert_libcache(
  'epsg',
  '<4326> +proj=longlat +datum=WGS84 <>\n<3857> +proj=merc +a=6378137 +b=6378137 <>',
);

const modules = new Map<string, unknown>([
  ['iconv-lite', iconv],
  ['buffer', buffer],
  ['mproj', mproj],
  ['flatbush', Flatbush],
  ['kdbush', KDBush],
  ['geographiclib-geodesic', geographiclib],
  ['@tmcw/togeojson', togeojson],
]);

export function getMapshaperModule(name: string): unknown {
  return modules.get(name);
}
