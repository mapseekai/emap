import type { Workspace, Source, SourceConfig, SourceEntry } from '../../../src';
declare const w: Workspace;
const file = { type: 'vector', data: new Uint8Array([1, 2]) } satisfies SourceConfig;
const item = { ...file, id: 'roads', target: 'new' } satisfies SourceEntry;
const remote = { connectionId: 'disk', resourceId: 'part', mode: 'linked' } as const;
void w.sources.addSource('roads', file);
void w.sources.addSources([item, { id: 'linked', type: 'table', resources: [remote] }]);
const current: Source | undefined = w.sources.getSource('roads');
const version = w.sources.getVersion('roads');
const valid: boolean = w.sources.isCurrent(version);
void [current, valid];
// @ts-expect-error each entry owns an explicit ID
void w.sources.addSources([file]);
// @ts-expect-error inline and linked inputs are mutually exclusive
void w.sources.addSource('roads', { ...file, resources: [remote] });
void w.sources.addSource('roads', {
  type: 'vector',
  // @ts-expect-error dynamic content requires a resource mode
  resources: [{ connectionId: 'a', resourceId: 'x' }],
});
// @ts-expect-error a receipt belongs to a specific generation
void w.sources.isCurrent({ sourceId: 'roads', contentRevision: 5 });
// @ts-expect-error destructive confirmation must choose layer ownership
void w.sources.confirmRemoveSource({ planId: 'p', sourceId: 'roads', visibleReferences: [] }, {});
