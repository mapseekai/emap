import { describe, expect, it, vi } from 'vitest';
import { EventDispatcher } from './events';

it('delivers a custom payload type to the listeners registered for the dispatched name', () => {
  const dispatcher = new EventDispatcher();
  const job = vi.fn<(event: { type: 'finished'; count: number }) => void>();
  const finished = vi.fn();
  dispatcher.on('job', job).on('finished', finished);

  dispatcher.fire('job', { type: 'finished', count: 1 });

  expect(job).toHaveBeenCalledExactlyOnceWith({ type: 'finished', count: 1 });
  expect(finished).not.toHaveBeenCalled();
});

describe('EventDispatcher once subscriptions', () => {
  it('delivers a one-time registration once even when an earlier listener reenters', () => {
    const dispatcher = new EventDispatcher();
    const calls: string[] = [];
    dispatcher.on<{ nested: boolean }>('change', ({ nested }) => {
      calls.push(nested ? 'on inner' : 'on outer');
      if (!nested) dispatcher.fire('change', { nested: true });
    });
    dispatcher.once('change', () => {
      calls.push('once');
    });
    dispatcher.on<{ nested: boolean }>('change', ({ nested }) => {
      calls.push(nested ? 'last inner' : 'last outer');
    });

    dispatcher.fire('change', { nested: false });

    expect(calls).toEqual(['on outer', 'on inner', 'once', 'last inner', 'last outer']);
  });

  it.each(['on/once', 'once/on', 'once/once'] as const)(
    'delivers each registration independently for %s',
    (order) => {
      const dispatcher = new EventDispatcher();
      const listener = vi.fn();
      if (order === 'on/once') dispatcher.on('change', listener);
      dispatcher.once('change', listener);
      if (order === 'once/on') dispatcher.on('change', listener);
      if (order === 'once/once') dispatcher.once('change', listener);

      dispatcher.fire('change');
      expect(listener).toHaveBeenCalledTimes(2);
      dispatcher.fire('change');
      expect(listener).toHaveBeenCalledTimes(order === 'once/once' ? 2 : 3);
    },
  );
});

describe('EventDispatcher listener failures', () => {
  it('reports a listener failure and continues the original event delivery', () => {
    const dispatcher = new EventDispatcher();
    const failure = new Error('listener failed');
    const delivered = vi.fn();
    const reported = vi.fn();
    dispatcher.on('change', () => {
      throw failure;
    });
    dispatcher.on('change', delivered);
    dispatcher.on<{ error: unknown }>('error', reported);

    expect(() => dispatcher.fire('change')).not.toThrow();

    expect(delivered).toHaveBeenCalledTimes(1);
    expect(reported).toHaveBeenCalledWith({ type: 'error', error: failure });
  });

  it('continues error delivery when an error listener also throws', () => {
    const dispatcher = new EventDispatcher();
    const delivered = vi.fn();
    dispatcher.on<{ error: unknown }>('error', () => {
      throw new Error('error listener failed');
    });
    dispatcher.on<{ error: unknown }>('error', delivered);

    expect(() => dispatcher.fire('error', { error: new Error('reported failure') })).not.toThrow();

    expect(delivered).toHaveBeenCalledTimes(1);
  });
});

describe('event names are own dictionary keys', () => {
  it.each(['constructor', 'toString', 'hasOwnProperty', '__proto__'])(
    '%s supports on/off/once',
    (name) => {
      const events = new EventDispatcher();
      const listener = vi.fn();
      expect(() => events.fire(name).off(name, listener)).not.toThrow();
      events.on(name, listener).fire(name, { value: 1 });
      expect(listener).toHaveBeenCalledWith({ type: name, value: 1 });
      events.off(name, listener).fire(name);
      expect(listener).toHaveBeenCalledTimes(1);
      const once = vi.fn(() => events.fire(name));
      events.once(name, once).fire(name).fire(name);
      expect(once).toHaveBeenCalledTimes(1);
    },
  );
});
