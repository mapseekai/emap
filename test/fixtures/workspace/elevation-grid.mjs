export function elevationGrid(noData = 0) {
  const pixels = Uint8Array.of(0, 7);
  const provider = {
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
    readWindow: async ({ window: [start, , end] }) => ({
      width: end - start,
      height: 1,
      data: [pixels.subarray(start, end)],
    }),
    toReference: () => ({
      kind: 'raster',
      storage: 'external-file',
      format: 'geotiff',
      filename: 'grid.tif',
      fileSize: 2,
      lastModified: 1,
      crs: 'EPSG:4490',
    }),
    dispose() {},
  };
  const register = (host) =>
    host.connections.register(
      { id: 'imagery', name: 'Imagery', type: 'file', assetId: 'grid' },
      async () => ({
        list: async () => [],
        read: async () => ({ complete: true, externalRevision: 'r1', value: provider }),
        close: async () => {},
      }),
    );
  return { register, pixels };
}
