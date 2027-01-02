import type { Workspace, Source, FeatureRef, SourceLayerRef, ArcRef } from '../../../src';
declare const workspace: Workspace;
declare const source: Source;
declare const feature: FeatureRef;
declare const ref: SourceLayerRef;
declare const arc: ArcRef;
const description = workspace.features.describe(ref);
const layers = source.getLayers();
const value = workspace.features.get(feature);
const neighbors = workspace.topology.owners(arc);
const paths = workspace.topology.parts(feature);
const vertex = workspace.topology.vertex(arc, 0);
const inspected = workspace.topology.inspect(vertex);
const fields = workspace.sources.getFields(ref);
const attributes = workspace.sources.getProperties(feature);
void [description, value, neighbors, paths, inspected, fields, attributes];
// @ts-expect-error source identity belongs to the catalog
source.id = 'other';
// @ts-expect-error management owns write access
source.readOnly = false;
// @ts-expect-error runtime access cannot be reassigned
source.capabilities.edit = true;
// @ts-expect-error native layer summaries are immutable
layers[0].featureCount = 42;
// @ts-expect-error a lease cannot delete a native layer
layers.pop();
// @ts-expect-error a source configuration lacks raw live objects
source.config.data;
// @ts-expect-error an owner reference is immutable
neighbors[0].sourceId = 'other';
// @ts-expect-error owners are returned as a readonly collection
neighbors.pop();
// @ts-expect-error the direction and identity of an arc are bound together
paths[0][0].arcId = 1;
// @ts-expect-error parts cannot accept new paths
paths[0].push(arc);
// @ts-expect-error topology addresses are immutable
vertex.offset = 4;
// @ts-expect-error a sealed snapshot keeps its generation
description.snapshot.generation = 'other';
// @ts-expect-error detached observations expose immutable properties
value.properties!.active = true;
// @ts-expect-error an attribute edit requires a mutation
attributes.visible = true;
// @ts-expect-error a lookup result cannot replace a field definition
fields[0] = { name: 'name', type: 'string' };
// @ts-expect-error external callers cannot change a feature's owner
feature.dataLayerId = 'other';
