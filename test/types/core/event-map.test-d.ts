import type {
  Emap,
  Workspace,
  EmapEvents,
  WorkspaceEvents,
  Tool,
  FeatureRef,
  CommitResult,
  LayerSpecification,
  Extent,
  WorkspaceView,
} from '../../../src';
declare const map: Emap;
declare const workspace: Workspace;
declare const view: WorkspaceView;
declare const change: (row: CommitResult) => void;
declare const move: (event: EmapEvents['move']) => void;
declare const rows: (refs: readonly FeatureRef[]) => void;
const off: () => void = map.on('move', move);
map.once('move', ({ camera, extent, crs, token }) => {
  const center: [number, number] = camera.center;
  const bounds: Extent = extent;
  const scale: number = camera.scale;
  const syncToken: string | undefined = token;
  void [center, bounds, scale, syncToken, crs];
  // @ts-expect-error an extent cannot be overwritten by an observer
  extent[1] = 0;
  // @ts-expect-error a synchronization token may be absent
  const key: string = token;
  void key;
});
map.off('move', move);
off();
map.on('style', (event) => {
  const layer: LayerSpecification | undefined = event.layer;
  const id: string = event.layerId;
  void [layer, id];
  // @ts-expect-error removal carries no layer object
  event.layer.id.toUpperCase();
  // @ts-expect-error style notifications do not carry camera values
  void event.camera;
});
map.on('selection', rows);
map.on('selection', (selection) => {
  // @ts-expect-error selections are immutable snapshots
  selection.splice(0);
  // @ts-expect-error each feature address is immutable
  selection[0].featureId = 4;
});
map.on('resize', ({ width, height }) => {
  const area: number = width * height;
  void area;
});
map.on('dispose', (value) => {
  const empty: undefined = value;
  void empty;
});
map.once('render', (event) => {
  const frame: number = event.frame;
  void frame;
});
map.once('crs', move);
map.on('rastererror', (event) => {
  const reason: Error = event.error;
  const layer: string = event.layerId;
  void [reason, layer];
});
map.on('error', ({ error }) => {
  if (error instanceof Error) void error.message;
});
map.on('tool', (state) => {
  const mode: string | undefined = state.active;
  void mode;
});
workspace.on('commit', change);
map.on('commit', change);
workspace.on('commit', (result) => {
  const origin: WorkspaceEvents['commit']['origin'] = result.origin;
  const ids: readonly string[] = result.impact.sourceIds;
  void [origin, ids];
  // @ts-expect-error a commit observer cannot rewrite the affected source set
  result.impact.sourceIds.push('other');
  // @ts-expect-error a stable commit ID is immutable
  result.commitId = 'second';
});
workspace.once('access-changed', () => {});
const tool: Tool = {
  id: 'pick',
  pointerDown(event) {
    const pixel: [number, number] = event.pixel;
    const hit = event.hits[0];
    if (hit?.kind === 'vector') {
      const feature: FeatureRef = hit.feature;
      void feature;
      // @ts-expect-error vector hits have no raster samples
      void hit.samples;
    } else if (hit?.kind === 'raster') {
      // @ts-expect-error raster results have native sample addresses
      void hit.feature;
    }
    return pixel[0] > 0;
  },
};
const unmount: () => void = map.tools.register(tool);
unmount();
// @ts-expect-error a workspace cannot emit a map camera notification
workspace.on('move', move);
// @ts-expect-error selection state is map-local
workspace.on('selection', rows);
// @ts-expect-error a restricted workspace view has no raw context
void view.ctx;
// @ts-expect-error resize listeners only receive dimensions
map.on('resize', move);
// @ts-expect-error off requires the corresponding event type
map.off('selection', change);
// @ts-expect-error listeners must receive the correct feature shape
map.once('selection', (value: FeatureRef) => void value);
// @ts-expect-error map-only methods are excluded from workspace
workspace.getCamera();
// @ts-expect-error a raster diagnostic lacks a commit record
map.on('rastererror', change);
// @ts-expect-error typed callbacks cannot assume an error is always a string
map.on('error', ({ error }: { error: string }) => void error);
// @ts-expect-error invalid origin
const wrongOrigin: CommitResult['origin'] = 'gesture';
void wrongOrigin;
