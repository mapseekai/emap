import {
  CRSDefinitions,
  EmapError,
  type SourceEntry,
  type Workspace,
  type XY,
} from '@mapseekai/emap';
import type { RasterSource, SaveReceipt } from '@mapseekai/emap/contracts';
import { vi } from 'vitest';

export const CRS = CRSDefinitions.CGCS2000;
export const AREAS = 'areas-src';
export const EDGES = 'edges-src';
export const MIDPOINT: XY = [101, 31];
export const MOVED: XY = [101.25, 31];
export const BOUNDARY = [[101, 30], MIDPOINT, [101, 32]];

export function areas(): SourceEntry {
  return {
    id: AREAS,
    type: 'vector',
    format: 'geojson',
    sourceCrs: CRS,
    data: {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          id: 'A',
          properties: { name: 'West' },
          geometry: {
            type: 'Polygon',
            coordinates: [[[100, 30], [100, 32], ...BOUNDARY.toReversed(), [100, 30]]],
          },
        },
        {
          type: 'Feature',
          id: 'B',
          properties: { name: 'East' },
          geometry: {
            type: 'Polygon',
            coordinates: [[...BOUNDARY, [102, 32], [102, 30], [101, 30]]],
          },
        },
      ],
    },
  };
}

export function line(id: string, coordinates: number[][], featureId: string) {
  return {
    id,
    type: 'vector' as const,
    format: 'geojson',
    sourceCrs: CRS,
    data: {
      type: 'Feature',
      id: featureId,
      properties: { name: id },
      geometry: { type: 'LineString', coordinates },
    },
  };
}

/** A host file driver with a compare-and-swap receipt for each staged write. */
export function districtFiles() {
  let revision = 'v1';
  const close = vi.fn(async () => {});
  const rollback = vi.fn(async () => {});
  let receipt: SaveReceipt | undefined;
  const saved = new Map<string, Uint8Array>();
  const register = (host: Workspace) =>
    host.connections.register(
      { id: 'files', name: 'Districts', type: 'file', assetId: 'local' },
      async () => ({
        list: async () => [],
        read: async (id) => ({
          value: line(id, BOUNDARY, 'C').data,
          externalRevision: revision,
          complete: true,
        }),
        prepare: async ({ requestId, target, files }) => ({
          rollback,
          commit: async () => {
            if (target.externalRevision !== revision)
              throw new EmapError('VERSION_CONFLICT', 'Revision conflict');
            revision = 'v2';
            saved.set(target.resourceId, files[0].content.slice());
            receipt = { requestId, resourceId: target.resourceId, externalRevision: revision };
            return receipt;
          },
        }),
        inspect: async (id) => (receipt?.requestId === id ? receipt : undefined),
        close,
      }),
    );
  return {
    register,
    close,
    rollback,
    saved,
    changeRevision(next: string) {
      revision = next;
    },
  };
}

/** A borrowed host decoder returns the same backing samples on every read. */
export function elevationGrid(noData: number | null) {
  const pixels = Uint8Array.of(0, 7);
  const provider: RasterSource = {
    metadata: {
      filename: 'grid.tif',
      fileSize: 2,
      lastModified: 1,
      crs: 'EPSG:4490',
      bounds: [100, 30, 102, 31],
      origin: [100, 31],
      resolution: [1, -1],
      noData,
      alphaBand: null,
      bigTiff: false,
      levels: [
        {
          id: 0,
          width: 2,
          height: 1,
          tileWidth: 2,
          tileHeight: 1,
          samples: 1,
          bits: [8],
          formats: [1],
          photometric: 1,
          subfileType: 0,
        },
      ],
    },
    readWindow: async () => ({ width: 2, height: 1, data: [pixels] }),
    toReference: () => ({
      kind: 'raster',
      storage: 'external-file',
      format: 'geotiff',
      filename: 'grid.tif',
      fileSize: 2,
      lastModified: 1,
      crs: 'EPSG:4490',
    }),
    dispose: vi.fn(),
  };
  const register = (host: Workspace, reader: RasterSource = provider) =>
    host.connections.register(
      { id: 'imagery', name: 'Imagery', type: 'file', assetId: 'grid' },
      async () => ({
        list: async () => [],
        read: async () => ({ complete: true, externalRevision: 'r1', value: reader }),
        close: async () => {},
      }),
    );
  return { register, pixels, provider };
}
