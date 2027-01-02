import { defineComponent } from 'cordis';
import type { FeatureRef } from '../../domain/data/references';
import type { DatasetResolver } from '../../domain/data/replacements';
import { parseCRS, type CRS } from '../../domain/geo/crs/crs';
import type { Authorize } from '../../domain/source/access';
import type { SourceAddOptions, SourceConfig, SourceEntry } from '../../domain/source/config';
import type { SpatialOptions } from '../../engine/query/spatial/dataset-index';
import type { AssetStore } from '../../engine/snapshots/assets';
import { AccessPolicy } from '../../engine/workspace/access';
import { checkId } from '../../engine/workspace/import/targets';
import { EmapError } from '../../shared/emap-error';
import type { Runtime, ScopeAPI } from '../composition/api';
import { emitLocal } from '../composition/events';
import type { PluginEntry, Preset } from '../composition/presets';
import { bindServices, createScope, leaseInstalled } from '../composition/scope';
import type { WorkspaceEvents, WorkspaceServices, WorkspaceView } from '../contracts';
import { dataPreset, type WorkspaceHost } from '../plugins/workspace/data';
import { createRuntime } from './runtime';

export interface WorkspaceOptions {
  readonly id?: string;
  readonly crs?: CRS | string;
  readonly runtime?: Runtime;
  readonly preset?: Preset;
  readonly plugins?: readonly PluginEntry[];
  readonly authorize?: Authorize;
  readonly assets?: AssetStore;
  readonly datasetResolver?: DatasetResolver;
  readonly geoPackageWasmUrl?: string;
  readonly spatial?: SpatialOptions;
  readonly limits?: { maxInputBytes?: number; maxMemoryBytes?: number };
}

type WorkspaceScope = ScopeAPI<WorkspaceServices, WorkspaceEvents>;

/** A workspace is the trusted data owner. Pass it to a map to borrow its data. */
export class Workspace implements WorkspaceScope {
  readonly id: string;
  readonly runtime: Runtime;
  readonly #scope: WorkspaceScope;
  readonly #host: WorkspaceHost;
  constructor(options: WorkspaceOptions = {}) {
    this.id = options.id ?? crypto.randomUUID();
    checkId(this.id);
    const preset: Preset = options.preset ?? dataPreset;
    const access = new AccessPolicy(options.authorize);
    const host: WorkspaceHost = {
      caller: access.attach({ readOnly: false, editing: true }),
      access,
      datasetResolver: options.datasetResolver,
      geoPackageWasmUrl: options.geoPackageWasmUrl,
      crs: options.crs ? parseCRS(options.crs) : undefined,
      assets: options.assets,
      spatial: options.spatial,
      limits: options.limits,
    };
    this.#host = host;
    this.runtime = options.runtime ?? createRuntime({ plugins: preset.runtime });
    const runtime = this.runtime;
    const dependencies = options.runtime ? (preset.runtime ?? []) : [];
    const hostPlugin = defineComponent({
      name: 'workspace.host',
      apply(ctx) {
        ctx.effect(() => () => access.dispose());
        if (dependencies.length) ctx.effect(() => leaseInstalled(runtime, dependencies));
        ctx.provide('workspaceHost', host);
      },
    });
    this.#scope = createScope<WorkspaceServices, WorkspaceEvents>({
      kind: 'workspace',
      caller: host.caller.token,
      parents: [this.runtime],
      owned: options.runtime ? [] : [this.runtime],
      plugins: [hostPlugin, ...(preset.workspace ?? []), ...(options.plugins ?? [])],
    });
  }
  get crs(): CRS | undefined {
    this.#host.caller.checkpoint();
    return structuredClone(this.ctx.get('workspaceData')?.catalog.state.crs ?? this.#host.crs);
  }
  get ctx() {
    return this.#scope.ctx;
  }
  get services() {
    return this.#scope.services;
  }
  get ready() {
    return this.#scope.ready;
  }
  get sources() {
    return this.services.require('sources');
  }
  get query() {
    return this.services.require('query');
  }
  get indexes() {
    return this.services.require('indexes');
  }
  get features() {
    return this.services.require('features');
  }
  get validators() {
    return this.services.require('validators');
  }
  get topology() {
    return this.services.require('topology');
  }
  get rasters() {
    return this.services.require('rasters');
  }
  get connections() {
    return this.services.require('connections');
  }
  get persistence() {
    return this.services.require('persistence');
  }
  get history() {
    return this.services.require('history');
  }
  get mutation() {
    return this.services.require('mutation');
  }
  get attributes() {
    return this.services.require('attributes');
  }
  get operations() {
    return this.services.require('operations');
  }
  get snapshot() {
    return this.services.require('snapshot');
  }
  addSource(id: string, input: SourceConfig, options?: SourceAddOptions) {
    return this.sources.addSource(id, input, options);
  }
  addSources(entries: readonly SourceEntry[], options?: SourceAddOptions) {
    return this.sources.addSources(entries, options);
  }
  getSource(id: string) {
    return this.sources.getSource(id);
  }
  getSources() {
    return this.sources.getSources();
  }
  hasSource(id: string) {
    return this.sources.hasSource(id);
  }
  removeSource(id: string) {
    return this.sources.removeSource(id);
  }
  getProperties(ref: FeatureRef) {
    return this.sources.getProperties(ref);
  }
  use(entry: PluginEntry) {
    return this.#scope.use(entry);
  }
  on<K extends keyof WorkspaceEvents & string>(
    name: K,
    listener: (event: WorkspaceEvents[K]) => void,
  ) {
    return this.#scope.on(name, listener);
  }
  once<K extends keyof WorkspaceEvents & string>(
    name: K,
    listener: (event: WorkspaceEvents[K]) => void,
  ) {
    return this.#scope.once(name, listener);
  }
  off<K extends keyof WorkspaceEvents & string>(
    name: K,
    listener: (event: WorkspaceEvents[K]) => void,
  ) {
    this.#scope.off(name, listener);
  }

  /** Revoke synchronously. Await the returned promise to read the refreshed catalog. */
  async invalidateAccess() {
    this.#host.caller.checkpoint();
    const ids = this.ctx.get('workspaceData')?.catalog.accessIds() ?? [];
    await this.#host.access.invalidate(ids);
    emitLocal(this.ctx, 'access-changed', undefined);
  }
  dispose() {
    return this.#scope.dispose();
  }
}

export function attachWorkspace(
  workspace: Workspace,
  instanceId: string,
  readOnly: boolean,
  editing: boolean,
) {
  const data = workspace.ctx.get('workspaceData');
  if (!data || !workspace.services.has('sources'))
    throw new EmapError('DEPENDENCY_MISSING', 'A map needs a workspace with an active directory');
  const caller = data.access.attach({ readOnly, instanceId, editing });
  const services = bindServices(workspace, {
    caller: caller.token,
    active: () => caller.active,
    allow: (key) =>
      caller.editing || !['mutation', 'history', 'attributes', 'transactions'].includes(key),
  });
  const view: WorkspaceView = Object.freeze({
    id: workspace.id,
    get crs() {
      caller.checkpoint();
      return workspace.crs;
    },
    services,
    get sources() {
      return services.require('sources');
    },
  });
  return { view, caller, data };
}
