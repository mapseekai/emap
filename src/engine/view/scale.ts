import type { XY } from '../../domain/data/dataset';
import type { ScaleOptions, ScaleMetrics } from '../../domain/style/camera';
import { CRSError, CRSDefinitions } from '../../domain/geo/crs/crs';
import { EmapError } from '../../shared/emap-error';
import { projectPositions } from '../data/project';
import type { MapSurface } from './surface';

export async function scaleMetrics(
  surface: MapSurface,
  options: ScaleOptions = {},
): Promise<ScaleMetrics | null> {
  const { camera, caller, catalog } = surface;
  const { dpi = 96, calculationMethod = 'center' } = options;
  if (
    !Number.isFinite(dpi) ||
    dpi <= 0 ||
    !['center', 'top', 'bottom', 'average', 'equator'].includes(calculationMethod)
  )
    throw new EmapError(
      'INVALID_INPUT',
      'Expected a finite positive DPI and a scale sampling method',
    );
  if (!camera.measurable) return null;
  const { view, revision, crs, zoom } = camera;
  const signal = caller.signal;
  const x = view.width / 2,
    y = view.height / 2;
  const rows =
    calculationMethod === 'average'
      ? [0, y, view.height]
      : [calculationMethod === 'top' ? 0 : calculationMethod === 'bottom' ? view.height : y];
  const pixels = rows.flatMap((row) => [view.unproject(x, row), view.unproject(x + 1, row)]);
  let positions: XY[];
  try {
    positions = await projectPositions(crs, CRSDefinitions.WGS84, pixels, signal, catalog.adapters);
  } catch (error) {
    if (signal.aborted || error instanceof CRSError || error instanceof RangeError) return null;
    throw error;
  }
  const { measureCoordinates } = await import('./measure');
  if (signal.aborted || camera.revision !== revision || !camera.measurable) return null;
  let meters = 0,
    count = 0;
  for (let i = 0; i < positions.length; i += 2) {
    const a = positions[i],
      b = positions[i + 1];
    if (calculationMethod === 'equator') a[1] = b[1] = 0;
    const sample = measureCoordinates([a, b], CRSDefinitions.WGS84);
    if (sample.unit === 'map' || sample.distance <= 0) continue;
    meters += sample.distance;
    count++;
  }
  if (!count) return null;
  const metersPerPixel = meters / count;
  return {
    metersPerPixel,
    scaleDenominator: (metersPerPixel * dpi) / 0.0254,
    calculationMethod,
    ...(crs.coordinateSystem === 'EPSG:3857' ? { zoom } : {}),
  };
}
