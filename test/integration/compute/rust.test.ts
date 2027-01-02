import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { stageGeoJSON } from '../../../src/engine/data/geojson';
import { openRangeIndex, createRangeBackend } from '../../fixtures/compute/range';
import { ComputeRegistry } from '../../../src/engine/compute/registry';
import { mapshaperRangeBackend } from '../../../src/runtime/plugins/compute/plugin';
import type { VectorDataset } from '../../../src/domain/data/dataset';

it.runIf(process.env.EMAP_RUST_WASM === '1')(
  'compares the compiled closed-rectangle index to the Mapshaper backend',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'emap-range-'));
    try {
      const out = join(dir, 'range.wasm');
      const start = performance.now();
      const compile = (...flags: string[]) =>
        execFileSync('rustc', [
          ...flags,
          '--target',
          'wasm32-unknown-unknown',
          '--crate-type',
          'cdylib',
          '-O',
          '-C',
          'strip=symbols',
          'test/fixtures/compute/range.rs',
          '-o',
          out,
        ]);
      compile();
      const built = performance.now();
      const binary = readFileSync(out);
      const module = await WebAssembly.compile(binary);
      const compiled = performance.now();
      const rows = 24000;
      const { layers } = stageGeoJSON(
        {
          type: 'FeatureCollection',
          features: Array.from({ length: rows }, (_, i) => ({
            type: 'Feature',
            id: i % 2 === 0 ? 'feature-' + i : i,
            properties: {},
            geometry:
              i === 5
                ? null
                : {
                    type: 'MultiPoint',
                    coordinates: [
                      [i, i],
                      [i + 1, i + 1],
                    ],
                  },
          })),
        },
        { sourceId: 'test', name: 'Sites', layerId: 'sites' },
      );
      const input: VectorDataset = { kind: 'vector', id: 'test', name: 'sites', info: {}, layers };
      const registry = new ComputeRegistry();
      const unregister = registry.register(mapshaperRangeBackend);
      let loads = 0;
      const remove = registry.register(
        createRangeBackend(async () => {
          loads++;
          return module;
        }),
      );
      const request = {
        input,
        operation: 'range',
        version: 1,
        layerId: 'sites',
        params: { bounds: [1, 1, 5, 5] },
      };
      const reference = await registry.run(request);
      expect(reference.kind).toBe('ids');
      expect(loads).toEqual(0);
      expect(await registry.run({ ...request, backend: 'rust' })).toEqual(reference);
      const before = performance.now();
      const index = await openRangeIndex(module, layers[0]!);
      const imported = performance.now();
      const first = index.query([1, 1, 5, 5]);
      expect(first.length).toBe(5);
      const queried = performance.now();
      const warm = { mapshaper: [] as number[], rust: [] as number[], retained: [] as number[] };
      const backends = ['mapshaper', 'rust', 'retained'] as const;
      for (let trial = 0; trial < 9; trial++) {
        const offset = trial * 103;
        const bounds = [offset, offset, offset + 4, offset + 4] as const;
        const results = [];
        for (let step = 0; step < backends.length; step++) {
          const backend = backends[(step + trial) % backends.length]!;
          const t = performance.now();
          const result =
            backend === 'retained'
              ? { kind: 'ids', ids: index.query(bounds) }
              : await registry.run({ ...request, backend, params: { bounds } });
          warm[backend].push(performance.now() - t);
          results.push(result);
        }
        expect(results[0]).toEqual(results[1]);
        expect(results[1]).toEqual(results[2]);
      }
      for (let i = 0; i < 100; i++) expect(index.query([1, 1, 5, 5])).toEqual(first);
      const beforeGrowth = index.capacity;
      expect(index.query([0, 0, rows + 1, rows + 1])).toHaveLength(rows - 1);
      expect(index.capacity).toBeGreaterThan(beforeGrowth);
      expect(index.query([1, 1, 5, 5])).toEqual(first);
      expect(index.query([-4, -4, -1, -1])).toEqual([]);
      const { bytes, capacity, copiedBytes } = index;
      const end = performance.now();
      index.close();
      const freed = performance.now();
      expect(index.bytes).toBe(0);
      expect(() => index.query([1, 1, 5, 5])).toThrow('Expired');
      const bad = new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));
      await expect(openRangeIndex(bad, layers[0]!)).rejects.toThrow();
      compile('--cfg', 'incompatible_abi');
      await expect(
        openRangeIndex(new WebAssembly.Module(readFileSync(out)), layers[0]!),
      ).rejects.toThrow('Incompatible range ABI');
      const fresh = await openRangeIndex(module, layers[0]!);
      try {
        expect(fresh.query([1, 1, 5, 5])).toEqual(first);
      } finally {
        fresh.close();
      }
      remove();
      unregister();
      console.log('wasm range', {
        rows,
        binaryBytes: binary.byteLength,
        buildMs: built - start,
        compileMs: compiled - built,
        importMs: imported - before,
        queryMs: queried - imported,
        mixedChecksMs: end - queried,
        warm,
        freeMs: freed - end,
        bytes,
        beforeGrowth,
        capacity,
        copiedBytes,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  60000,
);
