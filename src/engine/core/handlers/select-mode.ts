import type { PointerModifiers } from '../handler';

/** How a selection gesture combines with the existing selection. */
export type SelectMode = 'replace' | 'add' | 'toggle';

/** A canonical chord of modifier keys, '+'-joined in shift+ctrl+alt+meta order. */
export type ModifierCombo =
  | 'none'
  | 'shift'
  | 'ctrl'
  | 'alt'
  | 'meta'
  | 'shift+ctrl'
  | 'shift+alt'
  | 'shift+meta'
  | 'ctrl+alt'
  | 'ctrl+meta'
  | 'alt+meta'
  | 'shift+ctrl+alt'
  | 'shift+ctrl+meta'
  | 'shift+alt+meta'
  | 'ctrl+alt+meta'
  | 'shift+ctrl+alt+meta';

const ORDER = ['shift', 'ctrl', 'alt', 'meta'] as const;
type Key = (typeof ORDER)[number];

function comboOf(m: Pick<PointerModifiers, Key>): string {
  const held = ORDER.filter((k) => m[k]);
  return held.length === 0 ? 'none' : held.join('+');
}

function keysOf(combo: ModifierCombo): Set<Key> {
  if (combo === 'none') return new Set();
  return new Set(combo.split('+') as Key[]);
}

/**
 * Resolve a {@link SelectMode} from held modifiers.
 *
 * Strip any box/lasso drag activator keys before matching. If the remaining
 * chord has no exact match, try treating Meta as Ctrl. If neither matches,
 * return `'replace'`.
 */
export function resolveMode(
  modifiers: PointerModifiers,
  table: Partial<Record<SelectMode, ModifierCombo>>,
  activator?: ModifierCombo,
): SelectMode {
  const strip = activator ? keysOf(activator) : new Set<Key>();
  const remaining = {
    shift: modifiers.shift && !strip.has('shift'),
    ctrl: modifiers.ctrl && !strip.has('ctrl'),
    alt: modifiers.alt && !strip.has('alt'),
    meta: modifiers.meta && !strip.has('meta'),
  };
  const modes = ['replace', 'add', 'toggle'] as const;
  const combo = comboOf(remaining);
  const exact = modes.find((mode) => table[mode] === combo);
  if (exact) return exact;
  if (!remaining.meta) return 'replace';

  const ctrlCombo = comboOf({ ...remaining, ctrl: true, meta: false });
  return modes.find((mode) => table[mode] === ctrlCombo) ?? 'replace';
}

export function comboHeld(m: PointerModifiers, combo: ModifierCombo): boolean {
  if (combo === 'none') return true;
  return combo.split('+').every((k) => (m as unknown as Record<string, unknown>)[k] === true);
}
