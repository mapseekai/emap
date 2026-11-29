import { describe, it, expect } from 'vitest';
import { resolveMode } from './select-mode';
import type { ModifierCombo, SelectMode } from './select-mode';

function mods(s = false, c = false, a = false, m = false) {
  return { shift: s, ctrl: c, alt: a, meta: m };
}
const BOX_TABLE: Partial<Record<SelectMode, ModifierCombo>> = {
  replace: 'none',
  add: 'shift',
  toggle: 'shift+alt',
};
const ACTIVATED_DRAG_TABLE: Partial<Record<SelectMode, ModifierCombo>> = {
  replace: 'none',
  add: 'ctrl',
  toggle: 'alt',
};
const CLICK_TABLE: Partial<Record<SelectMode, ModifierCombo>> = {
  replace: 'none',
  add: 'shift',
  toggle: 'shift+alt',
};

describe('resolveMode', () => {
  it('clickSelect (no activator): plain → replace, shift → add, shift+alt → toggle', () => {
    expect(resolveMode(mods(), CLICK_TABLE)).toBe('replace');
    expect(resolveMode(mods(true), CLICK_TABLE)).toBe('add');
    expect(resolveMode(mods(true, false, true), CLICK_TABLE)).toBe('toggle');
  });

  it('boxSelect active-tool defaults: plain → replace, shift → add, shift+alt → toggle', () => {
    expect(resolveMode(mods(), BOX_TABLE, 'none')).toBe('replace');
    expect(resolveMode(mods(true), BOX_TABLE, 'none')).toBe('add');
    expect(resolveMode(mods(true, false, true), BOX_TABLE, 'none')).toBe('toggle');
  });

  it('activated drag table (activator=shift): strips activator before resolving mode', () => {
    expect(resolveMode(mods(true), ACTIVATED_DRAG_TABLE, 'shift')).toBe('replace');
    expect(resolveMode(mods(true, true), ACTIVATED_DRAG_TABLE, 'shift')).toBe('add');
    expect(resolveMode(mods(true, false, true), ACTIVATED_DRAG_TABLE, 'shift')).toBe('toggle');
    expect(resolveMode(mods(true, false, false, true), ACTIVATED_DRAG_TABLE, 'shift')).toBe('add');
  });

  it('prefers exact Meta chords to a Ctrl binding', () => {
    const table = { replace: 'ctrl+meta', add: 'meta', toggle: 'ctrl' } as const;
    const meta = mods(false, false, false, true);
    expect(resolveMode(meta, table)).toBe('add');
    expect(resolveMode(meta, { replace: 'ctrl', add: 'meta' })).toBe('add');
    expect(resolveMode(mods(false, true, false, true), table)).toBe('replace');
    expect(resolveMode(mods(false, true), table)).toBe('toggle');
  });

  it('falls back from Meta to Ctrl using the previous mode priority', () => {
    const table = { add: 'ctrl', toggle: 'ctrl' } as const;
    expect(resolveMode(mods(false, false, false, true), table)).toBe('add');
    expect(resolveMode(mods(false, true, false, true), table)).toBe('add');
  });

  it('matches the remaining Meta chord after stripping the drag activator', () => {
    const table = { add: 'alt+meta', toggle: 'ctrl+alt' } as const;
    expect(resolveMode(mods(true, false, true, true), table, 'shift')).toBe('add');
    expect(resolveMode(mods(true, true, true, true), table, 'shift+meta')).toBe('toggle');
  });

  it('unmatched combo falls back to replace', () => {
    expect(resolveMode(mods(false, false, false, true), CLICK_TABLE)).toBe('replace');
  });

  it('canonical combo order is shift+ctrl+alt+meta regardless of held order', () => {
    const table: Partial<Record<SelectMode, ModifierCombo>> = { add: 'shift+ctrl' };
    expect(resolveMode(mods(true, true), table)).toBe('add');
  });
});
