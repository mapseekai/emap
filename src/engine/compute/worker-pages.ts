import type { FeatureId, GeometryType, VectorDataset } from '../../domain/data/dataset';
import { datasetFrames, decodeDataset } from './exchange';
import { encodePage, decodePage, decodeDatasetFrame } from './page-codec';

export const FRAME_ROWS = 4096;
const PAGE_TARGET = 1024 * 1024;

/** Selects named fields for stable features of a resident layer. */
export interface FieldProjection {
  layerId: string;
  ids: readonly FeatureId[];
  columns: readonly string[];
}

/** Missing fields still occupy a tagged undefined entry for each selected row. */
export function projectionLayout(columns: readonly string[]) {
  const width = columns.reduce((bytes, name) => bytes + 6 * name.length + 40, 0);
  const rows = Math.max(
    1,
    Math.min(FRAME_ROWS, Math.floor((4 * PAGE_TARGET) / Math.max(1, width))),
  );
  return { width, rows };
}

/** Pack whole frames so a 2 GiB task uses at most 2048 of Tasklane's 4096 buffers. */
export function encodePages(frames: Iterable<unknown>, budget: number) {
  const pages: Uint8Array[] = [];
  const batch: Uint8Array[] = [];
  let size = 0;
  function flush() {
    const page = new Uint8Array(size);
    const view = new DataView(page.buffer);
    let offset = 0;
    for (const frame of batch) {
      view.setUint32(offset, frame.length, true);
      page.set(frame, offset + 4);
      offset += 4 + frame.length;
    }
    pages.push(page);
    batch.length = 0;
    size = 0;
  }
  for (const value of frames) {
    const frame = encodePage(value);
    budget -= 4 + frame.length;
    if (budget < 0) throw new RangeError('Worker frames exceed available budget');
    batch.push(frame);
    size += 4 + frame.length;
    if (size >= PAGE_TARGET) flush();
  }
  if (size) flush();
  return pages;
}

export function* pageFrames(pages: readonly Uint8Array[]) {
  for (const page of pages) {
    if (!(page instanceof Uint8Array) || !page.byteLength) throw new Error('Invalid Worker page');
    const view = new DataView(page.buffer, page.byteOffset, page.byteLength);
    let start = 0;
    while (start < page.length) {
      if (start + 4 > page.length) throw new Error('Truncated Worker page');
      const length = view.getUint32(start, true);
      start += 4;
      if (!length || start + length > page.length) throw new Error('Invalid Worker frame length');
      yield page.subarray(start, start + length);
      start += length;
    }
  }
}

export function datasetPages(
  input: VectorDataset,
  snapshot: string,
  budget: number,
  signal?: AbortSignal,
) {
  return encodePages(datasetFrames(input, { snapshot, limit: FRAME_ROWS, signal }), budget);
}

export function readDatasetPages(pages: readonly Uint8Array[], snapshot: string) {
  return decodeDataset(Array.from(pageFrames(pages), decodeDatasetFrame), snapshot);
}

export interface GeometryPages {
  geometryType: GeometryType;
  pages: Uint8Array[];
}

export function readGeometryPages({ geometryType, pages }: GeometryPages) {
  const features: unknown[] = [];
  for (const frame of pageFrames(pages)) {
    const batch = decodePage(frame);
    if (!Array.isArray(batch) || batch.length > FRAME_ROWS)
      throw new Error('Invalid geometry batch');
    for (const feature of batch) features.push(feature);
  }
  return { geometryType, features };
}
