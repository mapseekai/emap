import { bindLayerFields, copyTableFieldOrder } from '../../domain/source/layer-fields';
import { readDataTableRows } from '../../shared/types/mapshaper-types';
import type {
  ArcCollection,
  DataTable,
  DataTableRow,
  MapshaperDataset,
  MapshaperLayer,
  ShapefileDataTable,
} from '../../shared/types/mapshaper-types';
import type { MapshaperAdapter } from './adapter';

interface NativeExportTables {
  DataTable: new <Row extends DataTableRow>(records: Row[]) => DataTable<Row>;
  ShapefileTable: new (content: ArrayBuffer | Uint8Array) => ShapefileDataTable;
}

export function copyArcsAtFullDetail(
  arcs: ArcCollection,
  adapter: MapshaperAdapter,
): ArcCollection {
  // Mapshaper's copyDataset uses getFilteredCopy, which can drop vertices.
  const copy = arcs.getCopy?.();
  if (copy && copy !== arcs && (!copy.getRetainedInterval?.() || copy.setRetainedInterval)) {
    copy.setRetainedInterval?.(0);
    return copy;
  }

  const vertices = arcs.getVertexData?.();
  if (vertices) {
    const { ii, nn, xx, yy, zz } = vertices;
    return adapter.createArcCollection(
      Array.from(nn, (length, arcId) => {
        const start = ii[arcId]!;
        const end = start + length;
        return { xx: xx.slice(start, end), yy: yy.slice(start, end), zz: zz?.slice(start, end) };
      }),
    );
  }

  if (arcs.getRetainedInterval?.()) {
    throw new Error('Copying simplified arcs requires access to their full vertex data');
  }
  return adapter.createArcCollection(
    Array.from({ length: arcs.size() }, (_, id) => {
      const iter = arcs.getArcIter(id);
      const xx: number[] = [];
      const yy: number[] = [];
      while (iter.hasNext()) {
        xx.push(iter.x);
        yy.push(iter.y);
      }
      return { xx: Float64Array.from(xx), yy: Float64Array.from(yy) };
    }),
  );
}

class ExportValueCopies extends WeakMap<object, unknown> {
  // A row can reference url.searchParams before a different row exposes the owning URL.
  readonly detachedParameters = new Set<unknown>();
  readonly parameterOwners = new Map<unknown, URLSearchParams>();
  readonly relink: Array<() => void> = [];
}

function copyExportProperties(value: object, copy: object, copies: ExportValueCopies): void {
  for (const key of Reflect.ownKeys(value)) {
    if (!Object.prototype.propertyIsEnumerable.call(value, key)) continue;
    const child: unknown = copyExportValue(Reflect.get(value, key), copies);
    Object.defineProperty(copy, key, {
      configurable: true,
      enumerable: true,
      writable: true,
      value: child,
    });
    if (copies.detachedParameters.has(child)) {
      copies.relink.push(() => {
        if (copies.parameterOwners.has(child))
          Reflect.set(copy, key, copies.parameterOwners.get(child));
      });
    }
  }
}

function copyExportValue<T>(value: T, copies: ExportValueCopies): T {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return value;
  if (copies.has(value)) return copies.get(value) as T;
  if (typeof value === 'function')
    throw new TypeError('Cannot snapshot a function-valued export attribute.');
  const prototype = Object.getPrototypeOf(value) as object | null;
  if (Array.isArray(value) || prototype === null || Object.getPrototypeOf(prototype) === null) {
    const copy: object = Array.isArray(value)
      ? new Array<unknown>(value.length)
      : (Object.create(prototype) as object);
    copies.set(value, copy);
    copyExportProperties(value, copy, copies);
    return copy as T;
  }
  if (ArrayBuffer.isView(value)) {
    const buffer = copyExportValue(value.buffer, copies);
    const copy =
      'length' in value && typeof value.length === 'number'
        ? new (
            value.constructor as new (
              buffer: ArrayBufferLike,
              offset: number,
              length: number,
            ) => ArrayBufferView
          )(buffer, value.byteOffset, value.length)
        : new DataView(buffer, value.byteOffset, value.byteLength);
    copies.set(value, copy);
    return copy as T;
  }
  // Built-ins supplied by an iframe have different prototypes from this realm.
  const tag = Object.prototype.toString.call(value);
  if (tag === '[object ArrayBuffer]' || tag === '[object SharedArrayBuffer]') {
    const copy =
      tag === '[object ArrayBuffer]'
        ? ArrayBuffer.prototype.slice.call(value, 0)
        : SharedArrayBuffer.prototype.slice.call(value, 0);
    copies.set(value, copy);
    return copy as T;
  }
  if (tag === '[object Date]') {
    const copy = new Date(Date.prototype.getTime.call(value));
    copies.set(value, copy);
    return copy as T;
  }
  if (tag === '[object Map]') {
    const copy = new Map<unknown, unknown>();
    copies.set(value, copy);
    let hasDetached = false;
    for (const [key, entry] of Map.prototype.entries.call(value)) {
      const clonedKey: unknown = copyExportValue(key, copies);
      const clonedValue: unknown = copyExportValue(entry, copies);
      copy.set(clonedKey, clonedValue);
      hasDetached ||=
        copies.detachedParameters.has(clonedKey) || copies.detachedParameters.has(clonedValue);
    }
    if (hasDetached)
      copies.relink.push(() => {
        const entries = [...copy];
        copy.clear();
        for (const [key, entry] of entries)
          copy.set(
            copies.parameterOwners.get(key) ?? key,
            copies.parameterOwners.get(entry) ?? entry,
          );
      });
    return copy as T;
  }
  if (tag === '[object Set]') {
    const copy = new Set<unknown>();
    copies.set(value, copy);
    let hasDetached = false;
    for (const entry of Set.prototype.values.call(value)) {
      const cloned: unknown = copyExportValue(entry, copies);
      copy.add(cloned);
      hasDetached ||= copies.detachedParameters.has(cloned);
    }
    if (hasDetached)
      copies.relink.push(() => {
        const entries = [...copy];
        copy.clear();
        for (const entry of entries) copy.add(copies.parameterOwners.get(entry) ?? entry);
      });
    return copy as T;
  }
  let copy: unknown;
  if (tag === '[object URL]') {
    const address = value as object as URL;
    const url = new URL(address.href);
    const standalone = copies.get(address.searchParams);
    if (copies.detachedParameters.has(standalone))
      copies.parameterOwners.set(standalone, url.searchParams);
    copies.set(address.searchParams, url.searchParams);
    copy = url;
  } else if (tag === '[object URLSearchParams]') {
    copy = new URLSearchParams(URLSearchParams.prototype.toString.call(value));
    copies.detachedParameters.add(copy);
  } else if (tag === '[object RegExp]') {
    const pattern = value as object as RegExp;
    const regexp = new RegExp(pattern.source, pattern.flags);
    regexp.lastIndex = pattern.lastIndex;
    copy = regexp;
  } else if (tag === '[object Blob]' || tag === '[object File]') {
    const blob = value as object as File;
    copy =
      tag === '[object File]'
        ? new File([blob], blob.name, { type: blob.type, lastModified: blob.lastModified })
        : blob.slice(0, blob.size, blob.type);
  } else {
    throw new TypeError(`Cannot snapshot export attribute ${tag}. Supply a data value instead.`);
  }
  copies.set(value, copy);
  return copy as T;
}

function isShapefileTable(data: DataTable<DataTableRow>): data is ShapefileDataTable<DataTableRow> {
  return (
    'getReadOnlyRecordAt' in data &&
    typeof data.getReadOnlyRecordAt === 'function' &&
    'exportAsDbf' in data &&
    typeof data.exportAsDbf === 'function' &&
    'isEmpty' in data &&
    typeof data.isEmpty === 'function' &&
    typeof data.size === 'function'
  );
}

function hasOnlyRecords(rows: DataTableRow[]): rows is Record<string, unknown>[] {
  for (const row of rows) {
    if (row == null) return false;
  }
  return true;
}

function copyExportTable(
  data: DataTable<DataTableRow>,
  layer: MapshaperLayer<DataTableRow>,
  adapter: MapshaperAdapter,
  passthroughDbf: boolean,
  nativeTables: NativeExportTables,
  copies: ExportValueCopies,
): DataTable<DataTableRow> {
  const { DataTable: NativeDataTable, ShapefileTable } = nativeTables;
  // A structurally compatible source may use a separately bundled copy of Mapshaper.
  const shapefile = isShapefileTable(data) ? data : undefined;
  if (passthroughDbf && shapefile && !shapefile.isEmpty()) {
    const content = shapefile.exportAsDbf({});
    return new ShapefileTable(
      ArrayBuffer.isView(content) ? Uint8Array.from(content) : new Uint8Array(content).slice(),
    );
  }

  // Reading bulk rows from a lazy DBF table discards its original bytes.
  const records = shapefile
    ? Array.from({ length: shapefile.size() }, (_, id) => {
        const row = shapefile.getReadOnlyRecordAt(id);
        return row && { ...row };
      })
    : readDataTableRows(data, layer.shapes?.length ?? 0);
  const rows = copyExportValue(records, copies);
  const table: DataTable<DataTableRow> = hasOnlyRecords(rows)
    ? adapter.createDataTable(rows)
    : new NativeDataTable(rows);
  if (
    !shapefile &&
    !Object.prototype.isPrototypeOf.call(NativeDataTable.prototype, data) &&
    data.getRecords &&
    data.getRecordAt
  ) {
    // Structural table adapters may expose computed indexed rows alongside bulk records.
    const getRecordAt = data.getRecordAt.bind(data);
    const indexed = Array.from({ length: data.size?.() ?? records.length }, (_, id) =>
      getRecordAt(id),
    );
    if (indexed.length !== records.length || indexed.some((row, id) => row !== records[id])) {
      const indexedCopy = copyExportValue(indexed, copies);
      table.getRecordAt = (id) => indexedCopy[id];
      table.size = () => indexedCopy.length;
    }
  }
  copyTableFieldOrder(data, table);
  return table;
}

export function copyDatasetForExport(
  source: MapshaperDataset<DataTableRow>,
  adapter: MapshaperAdapter,
  passthroughDbf: boolean,
  nativeTables: NativeExportTables,
  freshProjection?: object | 'metadata',
): MapshaperDataset {
  const { arcs, layers, ...metadata } = source;
  const copies = new ExportValueCopies();
  const projection = source.info?.crs;
  if (projection && freshProjection === 'metadata') {
    // Older Mapshaper copies expose opaque frame closures. Native writers consume these data
    // fields for coordinate-system labels and .prj output, including the original datum name.
    const metadata: Record<string, unknown> = {};
    copies.set(projection, metadata);
    for (const [key, value] of Object.entries(projection)) {
      if (key !== '__mixed_crs' && typeof value !== 'function')
        Object.defineProperty(metadata, key, {
          configurable: true,
          enumerable: true,
          writable: true,
          value: copyExportValue(value, copies),
        });
    }
  } else if (projection && typeof freshProjection === 'object') {
    // Native forward/inverse methods close over the exact object created by mproj.
    const pairs: Array<[object, object]> = [[projection, freshProjection]];
    const inset: unknown = Reflect.get(projection, '__mixed_crs');
    if (inset && typeof inset === 'object') {
      const rebuilt: unknown = Reflect.get(freshProjection, '__mixed_crs');
      if (
        !rebuilt ||
        typeof rebuilt !== 'object' ||
        rebuilt === inset ||
        Reflect.get(rebuilt, 'fwd') === Reflect.get(inset, 'fwd') ||
        Reflect.get(freshProjection, 'addFrame') === Reflect.get(projection, 'addFrame')
      )
        throw new Error(
          'cloneProjectionForExport must rebuild the mixed projection with independent native methods.',
        );
      pairs.push([inset, rebuilt]);
    }
    for (const [original, fresh] of pairs) {
      copies.set(original, fresh);
      for (const key of Object.keys(original)) {
        const method: unknown = Reflect.get(original, key);
        const replacement: unknown = Reflect.get(fresh, key);
        if (typeof method === 'function' && typeof replacement === 'function')
          copies.set(method, replacement);
      }
    }
    for (const [original, fresh] of pairs) copyExportProperties(original, fresh, copies);
  }
  const result = {
    ...copyExportValue(metadata, copies),
    ...(arcs ? { arcs: copyArcsAtFullDetail(arcs, adapter) } : {}),
    layers: layers.map(({ data, shapes, ...properties }) => {
      const layer = { ...copyExportValue(properties, copies), shapes: structuredClone(shapes) };
      if (!data) return layer;
      const snapshot = {
        ...layer,
        data: copyExportTable(data, layer, adapter, passthroughDbf, nativeTables, copies),
      };
      bindLayerFields(snapshot);
      return snapshot;
    }),
  };
  if (copies.parameterOwners.size) for (const relink of copies.relink) relink();
  // Existing formatters and adapters expose Mapshaper's legacy row view.
  return result as MapshaperDataset;
}
