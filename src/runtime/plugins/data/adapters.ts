import { awaitWithSignal } from '../../../shared/await-with-signal';
import type { DataTable } from '../../../domain/data/dataset';
import { createTableProvider } from '../../../domain/data/table';
import type { GeoPackagePluginOptions } from '../../../integrations/geopackage/types';
import type { DataAdapters, TopologyBuilder, VectorCodecs } from '../../../domain/data/adapters';

export function createDataAdapters(
  configuration: { geoPackageWasmUrl?: string; geoPackage?: GeoPackagePluginOptions } = {},
): DataAdapters {
  const { geoPackageWasmUrl, geoPackage } = configuration;
  let pending:
    | Promise<typeof import('../../../integrations/mapshaper/topology/native')>
    | undefined;
  const fetchBuilder = () => {
    pending ??= import('../../../integrations/mapshaper/topology/native').catch(
      (error: unknown) => {
        pending = undefined;
        throw error;
      },
    );
    return pending;
  };
  const topology: TopologyBuilder = {
    async build(input, signal) {
      signal?.throwIfAborted();
      const builder = await (signal ? awaitWithSignal(fetchBuilder(), signal) : fetchBuilder());
      signal?.throwIfAborted();
      return builder.buildTopology(input, signal);
    },
    prefetch() {
      void fetchBuilder().catch(() => {});
    },
  };
  return {
    tables: createTableProvider(async () => {
      const { default: mapshaper } = await import('../../../integrations/mapshaper/vendor-esm');
      return (rows) => {
        const data = new mapshaper.internal.DataTable(rows);
        if (!data.getRecords || !data.getFields || !data.getRecordAt || !data.size)
          throw new TypeError('Missing required native DataTable readers');
        // Vendor declarations also admit lazy DBF tables with optional readers.
        return data as DataTable;
      };
    }),
    topology,
    projection: () => import('../../../integrations/projection/transform'),
    async editPaths(dataset, layer) {
      const { editPaths } = await import('../../../integrations/mapshaper/path-edit');
      return editPaths(dataset, layer);
    },
    async codecs() {
      const { readVendorFiles, fromMapshaperDataset } = await import(
        '../../../integrations/mapshaper/formats/decode'
      );
      const { encodeVendorFiles } = await import('../../../integrations/mapshaper/formats/encode');
      const codecs: VectorCodecs = {
        stage: fromMapshaperDataset,
        write: encodeVendorFiles,
        async read(files, format, encoding, signal) {
          if (
            ![
              'gpkg',
              'geopackage',
              'parquet',
              'geoparquet',
              'arrow',
              'feather',
              'geoarrow',
            ].includes(format)
          )
            return readVendorFiles(files, format, encoding);
          const file = files.values().next().value;
          if (!file || typeof file.content === 'string')
            throw new TypeError('Expected a binary input file');
          if (format === 'gpkg' || format === 'geopackage') {
            const settings = {
              ...geoPackage,
              noTopology: true,
              signal: signal ?? geoPackage?.signal,
              wasmUrl: geoPackageWasmUrl ?? geoPackage?.wasmUrl,
            };
            const workerUrl = geoPackage?.workerUrl;
            if (workerUrl) {
              const { importGeoPackageInWorker } = await import(
                '../../../integrations/geopackage/worker'
              );
              return [
                await importGeoPackageInWorker(file.content, {
                  ...settings,
                  workerUrl,
                  transferInput: true,
                }),
              ];
            }
            const { importGeoPackage } = await import('../../../integrations/geopackage/import');
            return [await importGeoPackage(file.content, settings)];
          }
          const options = { layerName: file.filename };
          if (format === 'parquet' || format === 'geoparquet') {
            const { importGeoParquet } = await import('../../../integrations/arrow/geoparquet-io');
            return [await importGeoParquet(file.content, options)];
          }
          const { importGeoArrow } = await import('../../../integrations/arrow/geoarrow-io');
          return [importGeoArrow(file.content, options)];
        },
      };
      return codecs;
    },
  };
}

export const defaultDataAdapters = createDataAdapters();
