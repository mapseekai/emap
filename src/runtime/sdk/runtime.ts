import type { Runtime, RuntimeOptions } from '../composition/api';
import { createScope } from '../composition/scope';
import type { RuntimeEvents, RuntimeServices } from '../contracts';

export { Context, defineComponent } from 'cordis';
export type { Component, Effect, Fiber } from 'cordis';
export type { PluginHandle, Runtime, RuntimeOptions, ScopeAPI } from '../composition/api';
export { emitLocal } from '../composition/events';
export { composePresets, removePlugin, replacePlugin } from '../composition/presets';
export type { Plugin, PluginEntry, Preset } from '../composition/presets';
export { publish, publishFor } from '../composition/services';

/** Creates a GIS-free root, installing only the supplied components. */
export function createRuntime(options: RuntimeOptions = {}): Runtime {
  return createScope<RuntimeServices, RuntimeEvents>({ kind: 'runtime', plugins: options.plugins });
}
