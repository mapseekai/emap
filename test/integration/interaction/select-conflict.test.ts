// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { HandlerManager } from '../../../src/engine/core/handler-manager';
import { BoxSelectHandler } from '../../../src/engine/core/handlers/box-select';
import { LassoSelectHandler } from '../../../src/engine/core/handlers/lasso-select';
import type { SelectionHandlerHost } from '../../../src/engine/core/handlers/selection-handler-host';
import { LayerRegistry } from '../../../src/engine/map/layer-registry';

function fakeMap(): SelectionHandlerHost {
  const canvas = document.createElement('div');
  return {
    layers: new LayerRegistry(new Map()),
    getCanvasContainer: () => canvas,
    getSource: () => undefined,
    getSelection: () => [],
    project: (x, y) => [x, y],
    queryFeatures: () => [],
    select: () => {},
  };
}

describe('box/lasso mutual exclusion', () => {
  it('enabling lasso while box is enabled throws', () => {
    const m = new HandlerManager();
    const box = new BoxSelectHandler(fakeMap());
    const lasso = new LassoSelectHandler(fakeMap());
    m.register(box);
    m.register(lasso);
    box.enable();
    expect(() => lasso.enable()).toThrow(/boxSelect.*enabled|cannot enable lassoSelect/i);
  });

  it('enabling box while lasso is enabled throws', () => {
    const m = new HandlerManager();
    const box = new BoxSelectHandler(fakeMap());
    const lasso = new LassoSelectHandler(fakeMap());
    m.register(box);
    m.register(lasso);
    lasso.enable();
    expect(() => box.enable()).toThrow(/lassoSelect.*enabled|cannot enable boxSelect/i);
  });

  it('the two are usable independently when the other is disabled', () => {
    const m = new HandlerManager();
    const box = new BoxSelectHandler(fakeMap());
    const lasso = new LassoSelectHandler(fakeMap());
    m.register(box);
    m.register(lasso);
    box.enable();
    box.disable();
    expect(() => lasso.enable()).not.toThrow();
  });

  it('releases sibling conflicts when a handler is unregistered', () => {
    const manager = new HandlerManager();
    const box = new BoxSelectHandler(fakeMap());
    const lasso = new LassoSelectHandler(fakeMap());
    const releaseBox = manager.register(box);
    const releaseLasso = manager.register(lasso);
    lasso.enable();

    expect(() => box.enable()).toThrow(/lassoSelect is enabled/);
    releaseBox();
    expect(() => box.enable()).not.toThrow();
    box.disable();

    const releaseAgain = manager.register(box);
    expect(() => box.enable()).toThrow(/lassoSelect is enabled/);
    releaseLasso();
    expect(() => box.enable()).not.toThrow();
    releaseAgain();
  });

  it('a handler not registered in any manager can still enable (no manager → no conflict)', () => {
    const box = new BoxSelectHandler(fakeMap());
    expect(() => box.enable()).not.toThrow();
  });
});

describe('selection overlay ownership', () => {
  it.each([
    ['emap-box-select', BoxSelectHandler, false],
    ['emap-lasso-select', LassoSelectHandler, true],
  ] as const)('removes %s when its active handler is unregistered', (className, Handler, shiftKey) => {
    const manager = new HandlerManager();
    const host = fakeMap();
    const element = host.getCanvasContainer();
    manager.attach(element);

    try {
      for (let cycle = 0; cycle < 2; cycle++) {
        const handler = new Handler(host);
        const unregister = manager.register(handler);
        handler.enable();
        element.dispatchEvent(new PointerEvent('pointerdown', { shiftKey, button: 0 }));
        expect(element.querySelectorAll(`.${className}`)).toHaveLength(1);

        unregister();
        window.dispatchEvent(new PointerEvent('pointerup'));
        expect(element.querySelectorAll(`.${className}`)).toHaveLength(0);
      }
    } finally {
      manager.detach();
    }
  });
});
