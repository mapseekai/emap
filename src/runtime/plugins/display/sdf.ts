import type { GlyphOptions } from './glyphs';
import { GlyphStore } from '../../../integrations/glyphs/glyph-store';
import { DEFAULT_FONT_STACK } from '../../../engine/map/label';
import { SdfLabelAtlas } from '../../../engine/rendering/labels/atlas';
import type { LabelTextRequest } from '../../../engine/rendering/labels/text-types';
import type { TextRenderer } from '../../../engine/rendering/scene/symbols';
import { CanvasSdfText } from '../../../engine/rendering/canvas-sdf';

export function createTextRenderer(
  options: GlyphOptions,
  document: Document,
  redraw: () => void,
  report: (error: Error) => void,
): TextRenderer {
  const store = new GlyphStore(options, report);
  const atlas = new SdfLabelAtlas(store, options.defaultFontStack ?? DEFAULT_FONT_STACK, document);
  const painter = new CanvasSdfText(document);
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const requests: LabelTextRequest[] = [];
  return {
    get pending() {
      return atlas.pendingRanges(signal);
    },
    begin() {
      atlas.begin();
      requests.length = 0;
    },
    lookup(text, style, ratio) {
      const raster = atlas.get(text, style, ratio);
      if (!raster) {
        requests.push({ text, options: style });
        return;
      }
      return {
        width: raster.width,
        height: raster.height,
        draw(ctx, x, y, angle) {
          if (!angle) painter.drawDeviceText(ctx, raster, ratio, [x * ratio, y * ratio]);
          else
            painter.drawLabels(
              ctx,
              {
                key: text,
                labels: [
                  {
                    ownerId: 'symbol',
                    featureId: 0,
                    text,
                    raster,
                    x,
                    y,
                    angle,
                    bounds: [
                      x - raster.width / 2,
                      y - raster.height / 2,
                      x + raster.width / 2,
                      y + raster.height / 2,
                    ],
                  },
                ],
              },
              ratio,
            );
        },
      };
    },
    end() {
      if (signal.aborted || !requests.length) return;
      void atlas.prepare(requests, signal, redraw).catch((cause: unknown) => {
        if (!signal.aborted) report(cause instanceof Error ? cause : new Error(String(cause)));
      });
    },
    dispose() {
      lifetime.abort();
      requests.length = 0;
      painter.clear();
      atlas.dispose();
      store.dispose();
    },
  };
}
