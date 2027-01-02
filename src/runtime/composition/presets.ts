import type { Component } from 'cordis';

/** Native Cordis component. A borrowed scope may satisfy the declared keys with another implementation. */
export type Plugin = Component & { readonly provides?: readonly string[] };

/** A single installation, optionally with its own configuration. */
export type PluginEntry = Plugin | readonly [Plugin, unknown];

/** An immutable assembly plan. Only newly created scopes consume their group. */
export interface Preset {
  readonly runtime?: readonly PluginEntry[];
  readonly workspace?: readonly PluginEntry[];
  readonly emap?: readonly PluginEntry[];
}

/** Concatenates explicit entries in order, without loading any plugins. */
export function composePresets(...plans: readonly Preset[]): Required<Preset> {
  return Object.freeze({
    runtime: Object.freeze(plans.flatMap((plan) => plan.runtime ?? [])),
    workspace: Object.freeze(plans.flatMap((plan) => plan.workspace ?? [])),
    emap: Object.freeze(plans.flatMap((plan) => plan.emap ?? [])),
  });
}

export function componentOf(entry: PluginEntry): Plugin {
  return isConfigured(entry) ? entry[0] : entry;
}

export function isConfigured(entry: PluginEntry): entry is readonly [Plugin, unknown] {
  return Array.isArray(entry);
}

function changeEntry(
  preset: Preset,
  target: PluginEntry,
  replacement: PluginEntry | undefined,
  scope?: keyof Preset,
): Preset {
  const plan = composePresets(preset);
  const matches = [];
  for (const kind of scope ? [scope] : (['runtime', 'workspace', 'emap'] as const)) {
    for (const [index, entry] of plan[kind].entries()) {
      if (entry === target || componentOf(entry) === target) matches.push({ kind, index });
    }
  }
  if (matches.length !== 1) {
    const reason = matches.length ? 'ambiguous' : 'missing';
    throw new Error(`${reason} plugin ${componentOf(target).name} in ${scope ?? 'preset'}`);
  }
  const { kind, index } = matches[0];
  const group = [...plan[kind]];
  if (replacement) group[index] = replacement;
  else group.splice(index, 1);
  return Object.freeze({ ...plan, [kind]: Object.freeze(group) });
}

/** Selects one installation by entry identity or an unambiguous component. */
export function replacePlugin(
  preset: Preset,
  target: PluginEntry,
  replacement: PluginEntry,
  scope?: keyof Preset,
): Preset {
  return changeEntry(preset, target, replacement, scope);
}

/** Removes one installation and preserves the original preset. */
export function removePlugin(preset: Preset, target: PluginEntry, scope?: keyof Preset): Preset {
  return changeEntry(preset, target, undefined, scope);
}
