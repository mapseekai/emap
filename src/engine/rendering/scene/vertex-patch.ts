import type { CatalogCommit } from '../../workspace/catalog';
import { DatasetPainter, type DatasetStyle } from '../geometry/dataset-painter';
import { visitPart } from '../../query/spatial/columns';
import type { SceneFrame, SceneVector } from './scene';
import type { vectorStyle } from './vector';

type Submitted = {
  revision: number;
  style: ReturnType<typeof vectorStyle>;
  candidates: number;
};

/** Prepare a bounded path replay. Adopt on the original context to preserve its antialiasing.
 * The union includes the original boxes of every moved owner, so the old index
 * finds both the moving rows and all overlapping neighbours in normal row order. */
export function vertexPatch(
  ctx: CanvasRenderingContext2D,
  view: SceneFrame,
  submitted: ReadonlyMap<SceneVector, Submitted>,
  commit: CatalogCommit,
) {
  if (typeof Path2D === 'undefined') return;
  const { canvas } = ctx;
  const { before, publication, receipt } = commit;
  const [impact] = receipt.impact.datasets;
  if (publication.datasets.size !== 1 || !impact?.before || !impact.after || impact.fullRefresh)
    return;
  const write = publication.datasets.get(impact.datasetId);
  if (
    !write?.spatial?.completeOwners ||
    !write.dataset.arcs ||
    write.replace ||
    write.changed.some((kind) => kind !== 'geometry')
  )
    return;
  if (submitted.size !== view.layers.length || submitted.size > 8) return;
  const ratio = view.pixelRatio ?? 1;
  const [xmin, ymin, xmax, ymax] = view.box;
  const sx = (ratio * view.width) / (xmax - xmin);
  const sy = (ratio * view.height) / (ymax - ymin);
  const a = impact.before.bounds,
    b = impact.after.bounds;
  const left = Math.floor((Math.min(a[0], b[0]) - xmin) * sx);
  const top = Math.floor((ymax - Math.max(a[3], b[3])) * sy);
  const right = Math.ceil((Math.max(a[2], b[2]) - xmin) * sx);
  const bottom = Math.ceil((ymax - Math.min(a[1], b[1])) * sy);
  let pad = 2;
  let affected = false;
  let reusable = true;
  for (const [
    { spec, layer, index, threshold, omitted },
    { revision, style, candidates },
  ] of submitted) {
    if (
      index.revision !== revision ||
      index.options.spatial === false ||
      threshold ||
      omitted ||
      (spec.type !== 'line' && spec.type !== 'fill') ||
      (layer.geometry_type !== 'polygon' && layer.geometry_type !== 'polyline') ||
      style.symbols.label ||
      style.symbols.icon ||
      candidates > 4096 ||
      (spec.filter && layer.featureIds.length > 4096) ||
      Array.isArray(spec.paint?.['line-dashstyle']) ||
      before.datasets.get(index.dataset.id)?.dataset !== index.dataset
    )
      return;
    if (index.dataset.id === impact.datasetId && write.spatial.rows?.has(layer.id)) affected = true;
    const paint = style.paint(0);
    const width = paint.strokeWidth ?? 1;
    if (
      spec.type !== 'fill' ||
      layer.geometry_type !== 'polygon' ||
      spec.filter ||
      spec.styleSource === 'mapshaper' ||
      Array.isArray(spec.paint?.['fill-color']) ||
      Array.isArray(spec.paint?.['line-color']) ||
      (paint.opacity ?? 1) !== 1 ||
      !/^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(paint.fill ?? '') ||
      (width > 0 && paint.stroke !== 'none')
    )
      reusable = false;
    if (paint.arrow || width > 12 || spec.layout?.['line-join'] === 'miter') return;
    pad = Math.max(pad, Math.ceil(width * ratio) + 2);
  }
  const x = left - pad,
    y = top - pad;
  const width = right + pad - x,
    height = bottom + pad - y;
  if (
    !affected ||
    x < 0 ||
    y < 0 ||
    x + width > canvas.width ||
    y + height > canvas.height ||
    !(width > 0 && height > 0 && width * height <= 256 * 1024)
  )
    return;
  const jobs: { entry: SceneVector; paint: DatasetStyle; paths: Path2D[] }[] = [];
  const scaleX = view.width / (xmax - xmin),
    scaleY = view.height / (ymax - ymin);
  let rows = 0,
    references = 0,
    vertices = 0;
  for (const [entry, { style, candidates: count }] of submitted) {
    const { layer, index } = entry;
    const owners =
      index.dataset.id === impact.datasetId ? write.spatial.rows?.get(layer.id) : undefined;
    if (!count) {
      if (owners?.length) reusable = false;
      continue;
    }
    const arcs = index.dataset.id === impact.datasetId ? write.dataset.arcs : index.dataset.arcs;
    if (!arcs || layer.geometry_type === 'point' || !layer.shapes) return;
    const { featureOffsets, partOffsets, arcIds } = layer.shapes;
    const candidates = index.search(layer, [
      xmin + (x - pad) / sx,
      ymax - (y + height + pad) / sy,
      xmin + (x + width + pad) / sx,
      ymax - (y - pad) / sy,
    ]);
    rows += candidates.length;
    if (rows > 256) return;
    if (
      owners &&
      (owners.length > candidates.length || owners.some((row) => !candidates.includes(row)))
    )
      reusable = false;
    for (const row of candidates) {
      if (!style.accept(row)) continue;
      const paint: DatasetStyle = style.paint(row);
      if (paint.arrow) return;
      const end = partOffsets[featureOffsets[row + 1]];
      references += end - partOffsets[featureOffsets[row]];
      if (references > 8192) return;
      for (let i = partOffsets[featureOffsets[row]]; i < end; i++) {
        const id = arcIds[i];
        vertices += arcs.nn[id < 0 ? ~id : id];
        if (vertices > 8192) return;
      }
      const path = new Path2D();
      for (let part = featureOffsets[row]; part < featureOffsets[row + 1]; part++) {
        let lastX = 0,
          lastY = 0,
          firstX = 0,
          firstY = 0;
        let contained = true,
          rectangular = true;
        visitPart(arcs, layer.shapes, part, (east, north, _arc, _offset, first) => {
          const px = (east - xmin) * scaleX,
            py = (ymax - north) * scaleY;
          if (reusable) {
            if (first) {
              firstX = px;
              firstY = py;
            } else if (px !== lastX && py !== lastY) rectangular = false;
            lastX = px;
            lastY = py;
            if (
              px * ratio <= x + 1 ||
              px * ratio >= x + width - 1 ||
              py * ratio <= y + 1 ||
              py * ratio >= y + height - 1
            )
              contained = false;
          }
          if (first) path.moveTo(px, py);
          else path.lineTo(px, py);
        });
        // Avoid adopting any clipped diagonal: its edge coverage can differ from a full pass.
        if (!contained && (!rectangular || (firstX !== lastX && firstY !== lastY)))
          reusable = false;
        if (layer.geometry_type === 'polygon') path.closePath();
      }
      const previous = jobs.at(-1);
      if (
        previous?.entry === entry &&
        previous.paint.fill === paint.fill &&
        previous.paint.stroke === paint.stroke &&
        String(previous.paint.dash) === String(paint.dash)
      )
        previous.paths.push(path);
      else jobs.push({ entry, paint, paths: [path] });
    }
  }
  const clip = new Path2D();
  clip.rect(x, y, width, height);
  return () => {
    ctx.save();
    try {
      ctx.resetTransform();
      ctx.clip(clip);
      ctx.clearRect(x, y, width, height);
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      if (reusable) {
        ctx.globalAlpha = 1;
        for (const { paint, paths } of jobs) {
          ctx.fillStyle = paint.fill!;
          for (const path of paths) ctx.fill(path, 'evenodd');
        }
      } else {
        const painter = new DatasetPainter(ctx);
        for (const { entry, paint, paths } of jobs)
          painter.draw(entry.index, entry.layer, view, paint, paths);
      }
    } finally {
      ctx.restore();
    }
    return reusable;
  };
}
