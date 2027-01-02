import type { XY } from '../../../domain/data/dataset';
import type { VectorLayerSpecification } from '../../../domain/style/specification';
import { DatasetSpatialIndex } from '../../query/spatial/dataset-index';
import { DatasetPainter, type DatasetView } from '../geometry/dataset-painter';
import { vectorStyle } from './vector';
import { SymbolPass } from './symbols';
import type { VectorTileDecoder } from './backend';

const TILE_LIMIT = 4 * 1024 ** 2;
const TILE_CACHE_LIMIT = 24 * 1024 ** 2;

async function bytes(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal });
  if (response.status === 204 || response.status === 404) return;
  if (!response.ok) throw new Error('Vector tile request failed with status ' + response.status);
  const body = response.body;
  if (!body) throw new Error('Missing vector tile body');
  if (Number(response.headers.get('content-length')) > TILE_LIMIT) {
    await body.cancel();
    throw new RangeError('Vector tile exceeds the input budget');
  }
  const reader = body.getReader();
  const pieces: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      signal.throwIfAborted();
      length += chunk.value.byteLength;
      if (length > TILE_LIMIT) throw new RangeError('Vector tile exceeds the input budget');
      pieces.push(chunk.value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  const result = new Uint8Array(length);
  let cursor = 0;
  for (const part of pieces) {
    result.set(part, cursor);
    cursor += part.byteLength;
  }
  return result;
}

export class VectorTileCache {
  private readonly buffers = new Map<string, Uint8Array>();
  private used = 0;
  private loaded = 0;
  private hits = 0;
  private closed = false;
  private async load(
    url: string,
    source: string,
    generation: string | undefined,
    signal: AbortSignal,
  ) {
    const key = JSON.stringify([source, generation, url]);
    const existing = this.buffers.get(key);
    if (existing) {
      this.buffers.delete(key);
      this.buffers.set(key, existing);
      this.hits++;
      return existing;
    }
    const data = await bytes(url, signal);
    signal.throwIfAborted();
    if (!data || this.closed) return;
    this.loaded++;
    if (this.buffers.has(key)) return data;
    this.buffers.set(key, data);
    this.used += data.byteLength;
    while (this.used > TILE_CACHE_LIMIT || this.buffers.size > 512) {
      const next = this.buffers.entries().next();
      if (next.done) break;
      this.buffers.delete(next.value[0]);
      this.used -= next.value[1].byteLength;
    }
    return data;
  }
  async draw(
    ctx: CanvasRenderingContext2D,
    view: DatasetView,
    spec: VectorLayerSpecification,
    url: string,
    generation: string | undefined,
    decode: VectorTileDecoder | undefined,
    project: (x: number, y: number) => XY,
    signal: AbortSignal,
  ) {
    if (!decode) throw new Error('A vector tile reader is required');
    const payload = await this.load(url, spec.source, generation, signal);
    if (!payload?.length) return;
    const dataset = await decode(payload, spec, project);
    signal.throwIfAborted();
    if (!dataset) return;
    const index = new DatasetSpatialIndex(dataset);
    const painter = new DatasetPainter(ctx);
    const entry = { index, layer: dataset.layers[0], spec };
    const [left, top] = project(0, 0),
      [right, bottom] = project(1, 1);
    const [xmin, ymin, xmax, ymax] = view.box;
    const sx = view.width / (xmax - xmin),
      sy = view.height / (ymax - ymin);
    ctx.save();
    try {
      ctx.beginPath();
      ctx.rect((left - xmin) * sx, (ymax - top) * sy, (right - left) * sx, (top - bottom) * sy);
      ctx.clip();
      const style = vectorStyle(entry, view);
      for (const options of style.batches()) painter.draw(index, entry.layer, view, options);
      if (style.symbols.label) {
        const labels = new SymbolPass(
          () => {},
          (error) => {
            throw error;
          },
        );
        try {
          labels.begin();
          labels.draw(ctx, entry, style, view);
          labels.end();
        } finally {
          labels.dispose();
        }
      }
    } finally {
      ctx.restore();
      painter.dispose();
      index.dispose();
    }
  }
  stats() {
    return { vectorTileBytes: this.used, vectorTileLoads: this.loaded, vectorTileHits: this.hits };
  }
  clear() {
    this.closed = true;
    this.buffers.clear();
    this.used = 0;
  }
}
