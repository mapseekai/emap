// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { FeatureEventDispatcher } from './feature-event-dispatcher';
import type { NormalizedPointerEvent } from './handler';

function ev(kind: 'move' | 'click', x: number, y: number): NormalizedPointerEvent {
  return {
    kind,
    point: { x, y },
    modifiers: { shift: false, ctrl: false, alt: false, meta: false },
    button: 0,
    originalEvent: new Event(kind),
  };
}

function stubMap(script: Array<Array<{ source: string; layer: string; id: number }>>) {
  let i = 0;
  return {
    queryFeatures: vi.fn(() => script[Math.min(i++, script.length - 1)]),
    unproject: (x: number, y: number) => [x / 10, y / 10] as [number, number],
    features: {
      get: (ref: any) => ({ ref, geometry: null, properties: Object.freeze({ k: ref.id }) }),
    },
  };
}

describe('FeatureEventDispatcher', () => {
  it('hasListeners() false until a feature:* listener is added', () => {
    const d = new FeatureEventDispatcher(stubMap([[]]) as any);
    expect(d.hasListeners()).toBe(false);
    d.on('feature:click', undefined, () => {});
    expect(d.hasListeners()).toBe(true);
  });

  it('feature:click fires with ref + frozen feature + lngLat for the topmost hit', () => {
    const map = stubMap([
      [
        { source: 's', layer: 'l', id: 9 },
        { source: 's', layer: 'l', id: 9 },
      ],
    ]);
    const d = new FeatureEventDispatcher(map as any);
    const cb = vi.fn();
    d.on('feature:click', undefined, cb);
    d.dispatch(ev('click', 30, 40));
    expect(cb).toHaveBeenCalledTimes(1);
    const e = cb.mock.calls[0][0];
    expect(e).toMatchObject({
      type: 'feature:click',
      ref: { source: 's', layer: 'l', id: 9 },
      point: { x: 30, y: 40 },
      lngLat: [3, 4],
    });
    expect(e.feature.properties).toEqual({ k: 9 });
    expect(Object.isFrozen(e.feature.properties)).toBe(true);
  });

  it('enter/leave/hover state machine across moves', () => {
    const map = stubMap([
      [{ source: 's', layer: 'l', id: 1 }],
      [{ source: 's', layer: 'l', id: 1 }],
      [{ source: 's', layer: 'l', id: 2 }],
      [],
    ]);
    const d = new FeatureEventDispatcher(map as any);
    const enter = vi.fn(),
      leave = vi.fn(),
      hover = vi.fn();
    d.on('feature:enter', undefined, enter);
    d.on('feature:leave', undefined, leave);
    d.on('feature:hover', undefined, hover);
    d.dispatch(ev('move', 0, 0));
    d.dispatch(ev('move', 1, 1));
    d.dispatch(ev('move', 2, 2));
    d.dispatch(ev('move', 3, 3));
    expect(enter.mock.calls.map((c) => c[0].ref.id)).toEqual([1, 2]);
    expect(leave.mock.calls.map((c) => c[0].ref.id)).toEqual([1, 2]);
    expect(hover.mock.calls.map((c) => c[0].ref.id)).toEqual([1, 1, 2]);
  });

  it('distinguishes hover refs whose pipe-joined forms collide', () => {
    const first = { source: 'a|b', layer: 'c', id: 1 };
    const second = { source: 'a', layer: 'b|c', id: 1 };
    const d = new FeatureEventDispatcher(stubMap([[first], [second]]) as any);
    const enter = vi.fn();
    const leave = vi.fn();
    d.on('feature:enter', undefined, enter);
    d.on('feature:leave', undefined, leave);

    d.dispatch(ev('move', 0, 0));
    d.dispatch(ev('move', 1, 1));

    expect(enter.mock.calls.map((call) => call[0].ref)).toEqual([first, second]);
    expect(leave.mock.calls.map((call) => call[0].ref)).toEqual([first]);
  });

  it('per-listener {layers} filter: only matching refs delivered', () => {
    const map = stubMap([[{ source: 's', layer: 'roads', id: 5 }]]);
    const d = new FeatureEventDispatcher(map as any);
    const roads = vi.fn(),
      water = vi.fn();
    d.on('feature:click', { layers: ['roads'] }, roads);
    d.on('feature:click', { layers: ['water'] }, water);
    d.dispatch(ev('click', 0, 0));
    expect(roads).toHaveBeenCalledTimes(1);
    expect(water).not.toHaveBeenCalled();
    expect(map.queryFeatures).toHaveBeenCalled();
  });

  it('off removes by listener reference (filter stored alongside)', () => {
    const map = stubMap([[{ source: 's', layer: 'l', id: 1 }]]);
    const d = new FeatureEventDispatcher(map as any);
    const cb = vi.fn();
    d.on('feature:click', { layers: ['l'] }, cb);
    d.off('feature:click', cb);
    d.dispatch(ev('click', 0, 0));
    expect(cb).not.toHaveBeenCalled();
    expect(d.hasListeners()).toBe(false);
  });

  it('clears hover state when the last listener is removed', () => {
    const map = stubMap([[{ source: 's', layer: 'l', id: 1 }], []]);
    const d = new FeatureEventDispatcher(map as any);
    const hover = vi.fn();
    const leave = vi.fn();
    d.on('feature:hover', undefined, hover);
    d.dispatch(ev('move', 0, 0));
    d.off('feature:hover', hover);

    d.on('feature:leave', undefined, leave);
    d.dispatch(ev('move', 1, 1));

    expect(leave).not.toHaveBeenCalled();
  });

  it('empty registry → dispatch is a no-op (no queryFeatures call)', () => {
    const map = stubMap([[{ source: 's', layer: 'l', id: 1 }]]);
    const d = new FeatureEventDispatcher(map as any);
    d.dispatch(ev('click', 0, 0));
    d.dispatch(ev('move', 0, 0));
    expect(map.queryFeatures).not.toHaveBeenCalled();
  });

  it('skips move picking with only a one-time click listener and still delivers the click', () => {
    const ref = { source: 's', layer: 'l', id: 1 };
    const map = stubMap([[ref]]);
    const dispatcher = new FeatureEventDispatcher(map);
    const click = vi.fn();
    dispatcher.once('feature:click', undefined, click);

    dispatcher.dispatch(ev('move', 0, 0));
    expect(map.queryFeatures).not.toHaveBeenCalled();

    dispatcher.dispatch(ev('click', 1, 1));
    dispatcher.dispatch(ev('click', 2, 2));
    expect(click).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ref }));
    expect(map.queryFeatures).toHaveBeenCalledExactlyOnceWith([1, 1], undefined);
  });

  it('skips click picking with only a leave listener and still tracks movement', () => {
    const ref = { source: 's', layer: 'l', id: 1 };
    const map = stubMap([[ref], []]);
    const dispatcher = new FeatureEventDispatcher(map);
    const leave = vi.fn();
    dispatcher.on('feature:leave', undefined, leave);

    dispatcher.dispatch(ev('move', 0, 0));
    dispatcher.dispatch(ev('click', 1, 1));
    expect(map.queryFeatures).toHaveBeenCalledExactlyOnceWith([0, 0], undefined);
    expect(leave).not.toHaveBeenCalled();

    dispatcher.dispatch(ev('move', 2, 2));
    expect(map.queryFeatures).toHaveBeenCalledTimes(2);
    expect(leave).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ref }));
  });

  describe('once', () => {
    it('delivers a one-time registration once even when an earlier listener reenters', () => {
      const d = new FeatureEventDispatcher(stubMap([[{ source: 's', layer: 'l', id: 1 }]]));
      const calls: string[] = [];
      d.on('feature:click', undefined, ({ point }) => {
        calls.push(point.x === 0 ? 'on outer' : 'on inner');
        if (point.x === 0) d.dispatch(ev('click', 1, 0));
      });
      d.once('feature:click', undefined, () => {
        calls.push('once');
      });
      d.on('feature:click', undefined, ({ point }) => {
        calls.push(point.x === 0 ? 'last outer' : 'last inner');
      });

      d.dispatch(ev('click', 0, 0));

      expect(calls).toEqual(['on outer', 'on inner', 'once', 'last inner', 'last outer']);
    });

    it.each([
      'on/once',
      'once/on',
      'once/once',
    ] as const)('delivers and removes each registration independently for %s', (order) => {
      const d = new FeatureEventDispatcher(stubMap([[{ source: 's', layer: 'l', id: 1 }]]));
      const listener = vi.fn();
      if (order === 'on/once') d.on('feature:click', undefined, listener);
      d.once('feature:click', { layers: ['l'] }, listener);
      if (order === 'once/on') d.on('feature:click', undefined, listener);
      if (order === 'once/once') d.once('feature:click', undefined, listener);

      d.dispatch(ev('click', 0, 0));
      expect(listener).toHaveBeenCalledTimes(2);
      d.dispatch(ev('click', 1, 0));
      expect(listener).toHaveBeenCalledTimes(order === 'once/once' ? 2 : 3);
      expect(d.hasListeners()).toBe(order !== 'once/once');
    });

    it('fires exactly once then auto-removes (dispatch twice → cb called once)', () => {
      const map = stubMap([
        [{ source: 's', layer: 'l', id: 1 }],
        [{ source: 's', layer: 'l', id: 1 }],
      ]);
      const d = new FeatureEventDispatcher(map as any);
      const cb = vi.fn();
      d.once('feature:click', undefined, cb);
      d.dispatch(ev('click', 0, 0));
      d.dispatch(ev('click', 0, 0));
      expect(cb).toHaveBeenCalledTimes(1);
      expect(d.hasListeners()).toBe(false);
    });

    it('off(type, cb) cancels a once(type, undefined, cb) before it fires', () => {
      const map = stubMap([[{ source: 's', layer: 'l', id: 1 }]]);
      const d = new FeatureEventDispatcher(map as any);
      const cb = vi.fn();
      d.once('feature:click', undefined, cb);
      d.off('feature:click', cb);
      d.dispatch(ev('click', 0, 0));
      expect(cb).not.toHaveBeenCalled();
      expect(d.hasListeners()).toBe(false);
    });

    it('setOnChange is invoked on on(), on off(), and after a once auto-fires', () => {
      const map = stubMap([
        [{ source: 's', layer: 'l', id: 1 }],
        [{ source: 's', layer: 'l', id: 1 }],
      ]);
      const d = new FeatureEventDispatcher(map as any);
      let changes = 0;
      d.setOnChange(() => {
        changes++;
      });

      d.on('feature:click', undefined, () => {});
      expect(changes).toBe(1);

      const cb2 = () => {};
      d.on('feature:click', undefined, cb2);
      changes = 0;
      d.off('feature:click', cb2);
      expect(changes).toBe(1);

      changes = 0;
      const onceCb = vi.fn();
      d.once('feature:click', undefined, onceCb);
      expect(changes).toBe(1);
      changes = 0;
      d.dispatch(ev('click', 0, 0));
      expect(onceCb).toHaveBeenCalledTimes(1);
      expect(changes).toBe(1);
    });
  });
});
