import type { Component } from 'cordis';
import { CanvasPainter } from '../../rendering/canvas-painter';
export const canvasPainterPlugin: Component.Object = {
  name: 'provider.canvas2d',
  apply(ctx) {
    ctx.effect(function* () {
      yield ctx.provide('painterFactory', {
        create: (canvas, options) =>
          new CanvasPainter(canvas, {
            cooperative: options?.role === 'main',
            signal: options?.signal,
            report: options?.report,
          }),
      });
    });
  },
};
