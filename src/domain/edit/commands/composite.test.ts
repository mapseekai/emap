import { describe, expect, it, vi } from 'vitest';
import { CompositeCommand } from './composite';
import type { EditCommand, EditCompensation } from '../edit-command';
import { EditHistory } from '../edit-history';

function makeCmd(label?: string): EditCommand & {
  do: ReturnType<typeof vi.fn<() => void>>;
  undo: ReturnType<typeof vi.fn<() => void>>;
} {
  return {
    do: vi.fn(),
    undo: vi.fn(),
    label,
  };
}

describe('CompositeCommand', () => {
  it('do() invokes children in declared order', () => {
    const order: string[] = [];
    const a = { do: () => order.push('a'), undo: () => {} };
    const b = { do: () => order.push('b'), undo: () => {} };
    const c = { do: () => order.push('c'), undo: () => {} };
    new CompositeCommand([a, b, c]).do();
    expect(order).toEqual(['a', 'b', 'c']);
  });

  it('undo() invokes children in reverse order', () => {
    const order: string[] = [];
    const a = { do: () => {}, undo: () => order.push('a') };
    const b = { do: () => {}, undo: () => order.push('b') };
    const c = { do: () => {}, undo: () => order.push('c') };
    new CompositeCommand([a, b, c]).undo();
    expect(order).toEqual(['c', 'b', 'a']);
  });

  it('forwards calls to spies on each child exactly once per pass', () => {
    const cmds = [makeCmd(), makeCmd(), makeCmd()];
    const composite = new CompositeCommand(cmds);
    composite.do();
    composite.undo();
    for (const c of cmds) {
      expect(c.do).toHaveBeenCalledTimes(1);
      expect(c.undo).toHaveBeenCalledTimes(1);
    }
  });

  it('label propagates from constructor', () => {
    const composite = new CompositeCommand([], 'Delete 3 features');
    expect(composite.label).toBe('Delete 3 features');
  });

  it('empty children list is a no-op', () => {
    const composite = new CompositeCommand([]);
    expect(() => composite.do()).not.toThrow();
    expect(() => composite.undo()).not.toThrow();
  });
});

describe('CompositeCommand history compensation', () => {
  it('restores the applied state after a failed undo and allows a retry', () => {
    const history = new EditHistory();
    const state = { first: 1, second: 1 };
    let failUndo = true;
    history.push(
      new CompositeCommand([
        {
          do() {
            state.first = 1;
          },
          undo(onFailure?: EditCompensation) {
            const before = state.first;
            onFailure?.(() => {
              state.first = before;
            });
            state.first = 0;
            if (failUndo) throw new Error('undo failed');
          },
        },
        {
          do() {
            state.second = 1;
          },
          undo() {
            state.second = 0;
          },
        },
      ]),
    );

    expect(() => history.undo()).toThrow('undo failed');
    expect(state).toEqual({ first: 1, second: 1 });
    expect(history.canUndo()).toBe(true);
    expect(history.canRedo()).toBe(false);
    failUndo = false;
    history.undo();
    expect(state).toEqual({ first: 0, second: 0 });
  });

  it('leaves state unchanged when redo rejects before changing an additive command', () => {
    const history = new EditHistory();
    let x = 1;
    history.push(
      new CompositeCommand([
        {
          do() {
            throw new Error('redo failed before editing');
          },
          undo() {
            x--;
          },
        },
      ]),
    );
    history.undo();
    expect(x).toBe(0);

    expect(() => history.redo()).toThrow('redo failed before editing');
    expect(x).toBe(0);
    expect(history.canUndo()).toBe(false);
    expect(history.canRedo()).toBe(true);
  });

  it('restores the undone state after a redo fails part way through a child', () => {
    const history = new EditHistory();
    const state = { first: 1, second: 1 };
    let failRedo = true;
    history.push(
      new CompositeCommand([
        {
          do() {
            state.first = 1;
          },
          undo() {
            state.first = 0;
          },
        },
        {
          do(onFailure) {
            const before = state.second;
            onFailure?.(() => {
              state.second = before;
            });
            state.second = 1;
            if (failRedo) throw new Error('redo failed');
          },
          undo() {
            state.second = 0;
          },
        },
      ]),
    );
    history.undo();

    expect(() => history.redo()).toThrow('redo failed');
    expect(state).toEqual({ first: 0, second: 0 });
    expect(history.canUndo()).toBe(false);
    expect(history.canRedo()).toBe(true);
    failRedo = false;
    history.redo();
    expect(state).toEqual({ first: 1, second: 1 });
  });

  it('reports both the original error and any failed compensation', () => {
    const history = new EditHistory();
    const original = new Error('undo failed');
    const compensation = new Error('redo failed');
    history.push(
      new CompositeCommand([
        {
          do() {},
          undo() {
            throw original;
          },
        },
        {
          do() {
            throw compensation;
          },
          undo() {},
        },
      ]),
    );

    expect(() => history.undo()).toThrow(
      expect.objectContaining({ cause: original, errors: [original, compensation] }),
    );
    expect(history.canUndo()).toBe(true);
    expect(history.canRedo()).toBe(false);
  });
});
