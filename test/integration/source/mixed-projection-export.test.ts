import { createRequire } from 'node:module';
import { unzipSync } from 'fflate';
import mproj from 'mproj';
import { describe, expect, it } from 'vitest';
import { TopologySource } from '../../../src/domain/source/topology-source';
import { FormatRegistry } from '../../../src/domain/source/format-registry';
import { DefaultMapshaperAdapter } from '../../../src/integrations/mapshaper/adapter';
import type { MapshaperDataset } from '../../../src/shared/types/mapshaper-types';

interface MixedProjection {
  a: number;
  x0: number;
  __mixed_crs: object;
  addFrame(options: ReturnType<typeof frame>): MixedProjection;
}
interface NativeProjects {
  internal: { parseCrsString(value: string): MixedProjection };
}
const require = createRequire(import.meta.url);
const installed = require('mapshaper') as NativeProjects;
// This separate, unmodified upstream bundle has no eMAP frame-snapshot support.
const upstream = require('mapshaper/www/mapshaper.js') as NativeProjects;
const pj = mproj as {
  pj_fwd_deg(point: { lam: number; phi: number }, projection: object): { x: number; y: number };
};
const definition = 'albersusa +PR +AK.scale=0.5';
function frame(lon: number, lat: number) {
  return {
    name: 'custom',
    proj: '+proj=merc +datum=WGS84',
    bbox: [lon - 2, lat - 2, lon + 2, lat + 2],
    origin: [lon, lat],
    placement: [24, 57],
    scale: 0.75,
    rotation: 17,
  };
}
function makeProjection(native: NativeProjects) {
  return native.internal.parseCrsString(definition).addFrame(frame(139, 35));
}
function project(crs: MixedProjection, lon: number, lat: number) {
  return pj.pj_fwd_deg({ lam: lon, phi: lat }, crs.__mixed_crs);
}
function dataset(crs: MixedProjection): MapshaperDataset {
  return {
    info: { crs },
    layers: [{ name: 'insets', geometry_type: 'point', shapes: [[[24, 57]]] }],
  };
}
function projections(projection: MixedProjection) {
  return [
    [-100, 40],
    [-152, 63],
    [-66.431, 18.228],
    [139, 35],
    [140, 36],
  ].map(([x, y]) => project(projection, x!, y!));
}

describe('exporting a mixed projection supplied by another producer', () => {
  it('isolates ordered, mutable inset frames across overlapping plugin exports', async () => {
    const original = makeProjection(installed);
    const formats = new FormatRegistry();
    const source = new TopologySource('insets', { formats });
    // This label predates the custom frame. The live projection is authoritative.
    const data = dataset(original);
    data.info!.crs_string = definition;
    source.setDataset(data);
    const expected = projections(original);
    const received: MixedProjection[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    formats.register({
      name: 'inspect',
      extensions: [],
      importBinary: async () => data,
      exportFormats: {
        geojson: async (copy) => {
          received.push(copy.info!.crs as MixedProjection);
          await gate;
          return [{ filename: 'points.json', content: '[]' }];
        },
      },
    });
    const first = source.export({ format: 'geojson' });
    original.addFrame(frame(12, 45));
    const second = source.export({ format: 'geojson' });
    try {
      expect(projections(received[0]!)).toEqual(expected);
      expect(project(received[0]!, 12, 45).x).toBe(Infinity);
      expect(project(received[1]!, 12, 45)).toEqual(project(original, 12, 45));
      received[0]!.addFrame(frame(32, -10));
      expect(project(received[0]!, 32, -10)).toEqual(
        project(makeProjection(installed).addFrame(frame(32, -10)), 32, -10),
      );
      expect(project(received[1]!, 32, -10).x).toBe(Infinity);
      expect(project(original, 32, -10).x).toBe(Infinity);
    } finally {
      release();
      await Promise.all([first, second]);
    }
  });

  it('round-trips custom, rotated and standard frames and live offsets through MSX', async () => {
    const original = makeProjection(installed);
    original.x0 += 123;
    const source = new TopologySource('insets');
    source.setDataset(dataset(original));
    const bytes = new Uint8Array(await (await source.export({ format: 'msx' })).arrayBuffer());
    const restored = await TopologySource.fromBytes('restored', bytes, { filename: 'insets.msx' });
    const copy = restored.getDataset()!.info!.crs as MixedProjection;
    expect(projections(copy)).toEqual(projections(original));
    expect(copy.x0).toBe(original.x0);
    expect(restored.getDataset()!.info).not.toHaveProperty('emap_mixed_crs_v1');
    original.addFrame(frame(12, 45));
    expect(project(copy, 12, 45).x).toBe(Infinity);
  });

  it('matches the original native geometry and .prj for an uninstrumented producer', async () => {
    const original = makeProjection(upstream);
    const data = dataset(original);
    const adapter = new DefaultMapshaperAdapter();
    data.layers[0]!.data = adapter.createDataTable([{ name: 'inset' }]);
    const source = new TopologySource('legacy');
    source.setDataset(data);
    for (const format of ['geojson', 'topojson', 'dsv', 'json', 'dbf', 'shapefile']) {
      const expected = adapter.exportFileContent(data, { format, no_quantization: true });
      const bytes = new Uint8Array(await (await source.export({ format })).arrayBuffer());
      const files = format === 'shapefile' ? unzipSync(bytes) : { [expected[0]!.filename]: bytes };
      for (const { filename, content } of expected) {
        expect(Array.from(files[filename]!)).toEqual(
          Array.from(
            typeof content === 'string'
              ? new TextEncoder().encode(content)
              : new Uint8Array(content),
          ),
        );
      }
    }
    expect((await source.export({ format: 'msx' })).size).toBeGreaterThan(0);
    expect(project(original, 139, 35)).toEqual(project(makeProjection(upstream), 139, 35));
  });

  it.each([
    undefined,
    definition,
  ])('requires a complete producer copy for a plugin overriding the native writer (saved label %s)', async (label) => {
    const original = makeProjection(upstream);
    const data = dataset(original);
    const formats = new FormatRegistry();
    // The original label still describes Alaska and Puerto Rico after addFrame() adds Japan.
    if (label) data.info!.crs_string = label;
    formats.register({
      name: 'plugin',
      extensions: [],
      importBinary: async () => data,
      exportFormats: {
        geojson: async (copy) => {
          const fresh = copy.info!.crs as MixedProjection;
          expect(projections(fresh)).toEqual(projections(original));
          fresh.addFrame(frame(12, 45));
          return [{ filename: 'points.json', content: 'ok' }];
        },
      },
    });
    const legacy = new TopologySource('legacy', { formats });
    legacy.setDataset(data);
    await expect(legacy.export({ format: 'geojson' })).rejects.toThrow(/cloneProjectionForExport/);
    const adapter = Object.assign(new DefaultMapshaperAdapter(), {
      cloneProjectionForExport: () => makeProjection(installed),
    });
    const shared = new TopologySource('shared', {
      formats,
      adapter: Object.assign(new DefaultMapshaperAdapter(), {
        cloneProjectionForExport: () => original,
      }),
    });
    shared.setDataset(data);
    await expect(shared.export({ format: 'geojson' })).rejects.toThrow(
      /independent native methods/,
    );
    const source = new TopologySource('custom', { adapter, formats });
    source.setDataset(data);
    expect(await (await source.export({ format: 'geojson' })).text()).toBe('ok');
    expect(project(original, 12, 45).x).toBe(Infinity);
  });
});
