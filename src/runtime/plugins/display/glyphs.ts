import { defineComponent } from 'cordis';
import type { GlyphSource } from '../../../integrations/glyphs/glyph-store';
import type { TextRenderer } from '../../../engine/rendering/scene/symbols';
import { mapSurface } from '../view/client';

/** A per-map PBF endpoint. It is contacted only for visible label ranges. */
export interface GlyphOptions extends GlyphSource {
  readonly defaultFontStack?: readonly string[];
}

/** Installs a lazy SDF renderer. Disposing the registration returns labels to the host font stack. */
export function createGlyphPlugin(options: GlyphOptions) {
  return defineComponent({
    name: 'map.glyphs',
    inject: ['clientMap', 'rendering'],
    apply(ctx) {
      const surface = mapSurface(ctx);
      const { scene } = surface;
      let backend: TextRenderer | undefined;
      let started = false,
        closed = false;
      const invalidate = () => surface.requestRender();
      const report = (cause: unknown) =>
        surface.fire('error', { error: cause instanceof Error ? cause : new Error(String(cause)) });
      const detach = scene.installText({
        get pending() {
          return backend?.pending ?? Number(started && !closed);
        },
        begin: () => backend?.begin(),
        lookup(text, style, ratio) {
          if (backend) return backend.lookup(text, style, ratio);
          if (!started && !closed) {
            started = true;
            void import('./sdf')
              .then(({ createTextRenderer }) => {
                if (closed) return;
                backend = createTextRenderer(
                  options,
                  scene.canvas.ownerDocument,
                  invalidate,
                  report,
                );
                invalidate();
              })
              .catch((error: unknown) => {
                if (closed) return;
                closed = true;
                report(error);
              });
          }
        },
        end: () => backend?.end(),
        dispose() {
          closed = true;
          backend?.dispose();
          backend = undefined;
        },
      });
      ctx.effect(() => detach);
    },
  });
}
