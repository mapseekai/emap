// @vitest-environment jsdom
import { Context } from 'cordis';
import { describe, expect, it, vi } from 'vitest';
import { EventDispatcher } from '../../../src/engine/core/events';
import { settleContext } from '../../../src/runtime/context/settle';
import { dragPanPlugin } from '../../../src/runtime/plugins/interactions/drag-pan-plugin';
import { scrollZoomPlugin } from '../../../src/runtime/plugins/interactions/scroll-zoom-plugin';

describe('navigation interactions with minimal services', () => {
  it.each(['dragPan', 'scrollZoom'] as const)('installs and disposes %s', async (name) => {
    const context = new Context();
    const register = vi.fn();
    const unregister = vi.fn();
    const canvas = document.createElement('div');
    const common = ['interaction', 'view', 'options', 'render', 'mapEvents'];
    context.plugin({
      name: 'test.navigation-dependencies',
      provide: [...common, name === 'dragPan' ? 'query' : 'surface'],
      apply(ctx) {
        const interaction: Pick<Context['interaction'], 'register'> = {
          register(...args) {
            register(...args);
            return unregister;
          },
        };
        ctx.provide('interaction', interaction as Context['interaction']);
        ctx.provide('view', { stop: vi.fn() } as unknown as Context['view']);
        ctx.provide('options', { interactive: true } as Context['options']);
        ctx.provide('render', { cancelNavigation: vi.fn() } as unknown as Context['render']);
        ctx.provide('mapEvents', new EventDispatcher());
        if (name === 'dragPan') {
          const query: Pick<Context['query'], '_isHoveringSelectedAt'> = {
            _isHoveringSelectedAt: () => false,
          };
          ctx.provide('query', query as Context['query']);
        } else {
          ctx.provide('surface', {
            getCanvasContainer: (): HTMLElement => canvas,
          } as Context['surface']);
        }
      },
    });
    const interaction = context.plugin(name === 'dragPan' ? dragPanPlugin : scrollZoomPlugin);
    try {
      await settleContext(context);
      expect(context.get(name)?.name).toBe(name);
      expect(register).toHaveBeenCalledOnce();
      await interaction.dispose();
      expect(unregister).toHaveBeenCalledOnce();
      expect(context.get(name)).toBeUndefined();
    } finally {
      await context.fiber.dispose();
    }
  });
});
