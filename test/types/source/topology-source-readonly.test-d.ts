import type {
  DataTable,
  DataTableRow,
  Emap,
  ITopologySource,
  MapshaperAdapter,
  MapshaperDataset,
  ReadonlyDataTable,
  ReadonlyMapshaperDataset,
  ReadonlyMapshaperLayer,
  ReplaceableTopologySource,
  TopologySource,
} from '../../../src/index';

declare const source: TopologySource;
declare const map: Emap;

const view: ReadonlyMapshaperLayer | null = map.layers.resolve('towns', { name: 'points' });
void view;
const resolved = map.layers.resolve('towns', 0);
if (resolved) {
  // @ts-expect-error the resolved native ID is read-only
  resolved.id = 'mutated';
  const part = resolved.shapes?.[0]?.[0];
  if (part && typeof part !== 'number') {
    const x: number = part[0];
    void x;
    // @ts-expect-error resolved layer coordinates are read-only
    part[0] = 42;
  }
}
const documentLayer = map.ctx.document.layers.resolve('towns', 0);
if (documentLayer) {
  // @ts-expect-error accessing the public Cordis document does not grant write access
  documentLayer.id = 'mutated';
  const part = documentLayer.shapes?.[0]?.[0];
  if (part && typeof part !== 'number') {
    // @ts-expect-error coordinates are read-only through the document as well
    part[0] = 42;
  }
}

const dataset = source.getDataset();
if (dataset) {
  const layerName: string | undefined = dataset.layers[0]?.name;
  const firstX: number | undefined = dataset.arcs?.getVertexData?.().xx[0];
  void layerName;
  void firstX;

  // @ts-expect-error dataset layer arrays are read-only
  dataset.layers.push({ shapes: null });
  // @ts-expect-error layer metadata is read-only
  dataset.layers[0].name = 'mutated';
  // @ts-expect-error nested shape arrays are read-only
  dataset.layers[0].shapes?.push(null);
  // @ts-expect-error attribute record arrays are read-only
  dataset.layers[0].data?.getRecords?.().push({ changed: true });
  // @ts-expect-error dataset metadata is read-only
  dataset.info!.crs_string = 'EPSG:3857';
  // @ts-expect-error mutating ArcCollection methods are not public
  dataset.arcs?.setRetainedInterval?.(1);
  // @ts-expect-error raw typed-array mutators are not exposed
  dataset.arcs?.getVertexData?.().xx.fill(0);
}

const layers = source.getLayers();
// @ts-expect-error the source's live layer array is read-only
layers.push({ shapes: null });

const arcs = source.getArcs();
// @ts-expect-error direct coordinate mutation is not exposed
arcs?.transformPoints?.(() => [0, 0]);

void source.export({ format: 'flatgeobuf' });

function nullableRows(
  concrete: TopologySource,
  custom: ITopologySource,
  legacy: DataTable,
  legacyReadonly: ReadonlyDataTable,
) {
  const oldRecord: Record<string, unknown> = legacy.getRecordAt!(0);
  const oldReadonly: Readonly<Record<string, unknown>> = legacyReadonly.getRecords!()[0];
  const oldSourceRecord: Readonly<Record<string, unknown>> =
    concrete.getDataset()!.layers[0].data!.getRecordAt!(0);
  const oldContractRecord: Readonly<Record<string, unknown>> =
    custom.getLayers()[0].data!.getRecordAt!(0);
  void [oldRecord, oldReadonly, oldSourceRecord, oldContractRecord];

  const records: DataTableRow[] = [null, undefined, { name: 'point' }];
  const table: DataTable<DataTableRow> = {
    getRecordAt: (id) => records[id],
    getRecords: () => records,
  };
  const nullableDataset: MapshaperDataset<DataTableRow> = {
    layers: [{ geometry_type: 'point', shapes: [null, null, [[1, 2]]], data: table }],
  };
  void concrete.replaceDataset(nullableDataset);
  const replaceable: ReplaceableTopologySource<DataTableRow> = concrete;
  void replaceable.replaceDataset(nullableDataset);

  const view: ITopologySource<DataTableRow> = concrete;
  const nullable: ReadonlyMapshaperDataset<DataTableRow> | undefined = view.getDataset();
  const record = view.getDataset()!.layers[0].data!.getRecordAt!(0);
  const customView: ITopologySource<DataTableRow> = custom;
  const nullableTable: ReadonlyDataTable<DataTableRow> = customView.getLayers()[0].data!;
  const bulkRecord = customView.getLayers()[0].data!.getRecords!()[0];
  void [nullable, nullableTable];

  // @ts-expect-error indexed reads require narrowing
  void record.name;
  // @ts-expect-error missing bulk rows remain part of the contract
  const present: Readonly<Record<string, unknown>> = bulkRecord;
  if (record) {
    const name: unknown = record.name;
    void name;
    // @ts-expect-error present rows are still read-only
    record.name = 'edited';
  }
  void present;
}
void nullableRows;

function tableFactory(
  adapter: MapshaperAdapter,
  legacyFactory: (rows: Record<string, unknown>[]) => DataTable,
) {
  const oldAdapter: Pick<MapshaperAdapter, 'createDataTable'> = { createDataTable: legacyFactory };
  const dense: DataTable = adapter.createDataTable([{ value: 1 }]);
  const factoryResult: ReturnType<MapshaperAdapter['createDataTable']> = dense;
  const denseResult: DataTable = factoryResult;
  void [oldAdapter, denseResult];
}
void tableFactory;
