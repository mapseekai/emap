// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { AffineTransform } from '../../../domain/geo/transform';
import { getDefaultMapshaperAdapter } from '../../../integrations/mapshaper/adapter';
import { FullGeometrySource, packDisplayChunk, unpackDisplayChunk } from './spatial-chunks';
import { ChunkCanvas } from './chunk-canvas';

afterEach(() => vi.restoreAllMocks());
describe('chunk reference canvas', () => {
  it.each(['local', 'worker'])(
    'draws holes, strokes and CSS point radii from %s chunks',
    async (route) => {
      const importer = getDefaultMapshaperAdapter().createPathImporter();
      importer.startShape({ id: 1 });
      importer.importRing([
        [0, 0],
        [12, 0],
        [12, 7],
        [0, 7],
        [0, 0],
      ]);
      importer.importRing(
        [
          [2, 2],
          [2, 4],
          [4, 4],
          [4, 2],
          [2, 2],
        ],
        true,
      );
      const dataset = importer.done();
      dataset.layers.push({
        geometry_type: 'point',
        shapes: [
          [
            [5, 2],
            [5, 3],
          ],
        ],
      });
      const source = new FullGeometrySource(dataset, [0, 0, 12, 7]);
      await source.initialize(new AbortController().signal);
      const canvas = document.createElement('canvas');
      const context = {
        scale: vi.fn(),
        resetTransform: vi.fn(),
        clearRect: vi.fn(),
        drawImage: vi.fn(),
        lineTo: vi.fn(),
        beginPath: vi.fn(),
        arc: vi.fn(),
        fill: vi.fn(),
        stroke: vi.fn(),
        moveTo: vi.fn(),
        closePath: vi.fn(),
      };
      const api: { getContext(type: string): unknown } = canvas;
      vi.spyOn(api, 'getContext').mockReturnValue(context);
      const painter = new ChunkCanvas(canvas);
      try {
        const transform = new AffineTransform(10, -10, 0, 70);
        painter.begin(transform, 2);
        painter.drawImage(canvas, [0, 0, 12, 7]);
        for (const chunk of source.chunks) {
          const local = source.build(chunk, 0);
          const display =
            route === 'worker'
              ? unpackDisplayChunk(chunk, structuredClone(packDisplayChunk(local)))
              : local;
          painter.draw(display, { color: [0, 0.3, 0, 0.5], radius: 4, width: 2 });
        }
        expect(context.scale).toHaveBeenCalledWith(2, 2);
        expect(context.drawImage).toHaveBeenCalledExactlyOnceWith(canvas, 0, 0, 120, 70);
        expect(context.arc).toHaveBeenCalledWith(50, 50, 4, 0, Math.PI * 2);
        expect(context.arc).toHaveBeenCalledWith(50, 40, 4, 0, Math.PI * 2);
        expect(context.closePath).toHaveBeenCalledTimes(2);
        expect(context.fill).toHaveBeenCalledWith('evenodd');
        expect(context.stroke).toHaveBeenCalled();
        expect(context.moveTo).toHaveBeenCalledTimes(4);
        expect(context.lineTo).toHaveBeenCalledTimes(16);
        expect(context.lineTo).toHaveBeenCalledWith(120, 0);
        expect(context.lineTo).toHaveBeenCalledWith(40, 30);
        painter.begin(transform, 1);
        expect(context.resetTransform).toHaveBeenCalledTimes(2);
        expect(context.clearRect).toHaveBeenCalledTimes(2);
      } finally {
        painter.dispose();
        source.dispose();
      }
    },
  );
});
