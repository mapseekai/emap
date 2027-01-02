import {
  EMAP_THEME_COLORS,
  EMAP_THEME_FALLBACKS,
  themeRoleForColor,
  resolveRendererColor,
  type ThemeColorRole,
} from '../../shared/theme-colors';
import type { Rgba } from '../../domain/geometry/mesh';
import { sampleCanvasColor } from '../../shared/canvas-color';
export class GpuColors {
  private context: CanvasRenderingContext2D;
  private computed?: CSSStyleDeclaration;
  private cache = new Map<string, Rgba>();
  constructor(private canvas: HTMLCanvasElement) {
    const sample = canvas.ownerDocument.createElement('canvas');
    sample.width = sample.height = 1;
    const context = sample.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('CSS color parser could not create a 2D context');
    this.context = context;
  }
  reset(): void {
    this.computed = undefined;
  }
  resolve(value: string | undefined, role: ThemeColorRole): Rgba {
    const color = value || EMAP_THEME_COLORS[role];
    const tokenRole = themeRoleForColor(color, role);
    const resolved = resolveRendererColor(color, tokenRole, (name) => {
      this.computed ??= this.canvas.ownerDocument.defaultView?.getComputedStyle(this.canvas);
      return this.computed?.getPropertyValue(name) ?? '';
    });
    const cached = this.cache.get(resolved);
    if (cached) return cached;
    const rgba = sampleCanvasColor(this.context, resolved, EMAP_THEME_FALLBACKS[tokenRole]);
    if (this.cache.size >= 512) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(resolved, rgba);
    return rgba;
  }
  dispose(): void {
    this.cache.clear();
    this.computed = undefined;
    this.context.canvas.width = this.context.canvas.height = 0;
  }
}
