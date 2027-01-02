import type { ComputeMemory } from '../../compute/memory';
import { clearUsage, retainUsage, usageBuffers, usageOf } from '../../../domain/data/arc-usage';
import type { ArcCollection, DataLayer, VectorDataset } from '../../../domain/data/dataset';
import { buildNodeLinks, endpointVertex, visitLinkedEndpoints } from '../../../domain/data/nodes';
import type { FeatureRef, NodeRef, VertexRef } from '../../../domain/data/references';
import { EmapError } from '../../../shared/emap-error';

const nodes = new WeakMap<VectorDataset, Uint32Array>();
const joins = new WeakMap<VectorDataset, { links: Uint32Array; from: number; to: number }>();

/** Delay copy-on-write until the new generation is pinned. A cold view stays lazy. */
export function stageNodeJoin(
  before: VectorDataset,
  after: VectorDataset,
  from: number,
  to: number,
) {
  const links = nodes.get(before);
  if (links && from !== to) joins.set(after, { links, from, to });
}

interface TopologyPins {
  memory: ComputeMemory;
  releaseUsage?: () => void;
  releaseNodes?: () => void;
}

const pins = new WeakMap<VectorDataset, TopologyPins>();

export function trackTopology(dataset: VectorDataset, memory?: ComputeMemory) {
  if (!memory) return;
  const state: TopologyPins = { memory };
  let links = nodes.get(dataset);
  try {
    const join = joins.get(dataset);
    if (join) {
      joins.delete(dataset);
      if (!links) {
        const release = memory.hold('index', join.links.byteLength);
        try {
          const copy = join.links.slice();
          copy[join.from] = join.links[join.to];
          copy[join.to] = join.links[join.from];
          nodes.set(dataset, copy);
          links = copy;
        } finally {
          release();
        }
      }
    }
    const columns = usageBuffers(dataset);
    if (columns.length) state.releaseUsage = memory.pin('index', columns);
    if (links) state.releaseNodes = memory.pin('index', [links]);
    pins.set(dataset, state);
  } catch (error) {
    state.releaseUsage?.();
    clearUsage(dataset);
    clearNodeLinks(dataset);
    pins.set(dataset, state);
    if (!(error instanceof RangeError)) throw error;
  }
  return () => {
    state.releaseUsage?.();
    state.releaseNodes?.();
    if (pins.get(dataset) !== state) return;
    pins.delete(dataset);
    clearUsage(dataset);
    clearNodeLinks(dataset);
  };
}

export function currentUsage(dataset: VectorDataset) {
  const state = pins.get(dataset);
  if (!state || state.releaseUsage) return usageOf(dataset);
  let bytes = 4 * ((dataset.arcs?.nn.length ?? 0) + 2);
  for (const layer of dataset.layers)
    if (layer.geometry_type === 'polyline' || layer.geometry_type === 'polygon')
      bytes += 4 * (1 + layer.shapes.arcIds.length);
  const done = state.memory.hold('index', bytes);
  try {
    const usage = usageOf(dataset);
    done();
    state.releaseUsage = state.memory.pin('index', usageBuffers(dataset));
    return usage;
  } catch (error) {
    clearUsage(dataset);
    throw error;
  } finally {
    done();
  }
}

export function nodeLinksOf(dataset: VectorDataset) {
  let links = nodes.get(dataset);
  if (!links) {
    const usage = currentUsage(dataset);
    const state = pins.get(dataset);
    const release = state?.memory.hold('index', 16 + 20 * (dataset.arcs?.nn.length ?? 0));
    try {
      links = buildNodeLinks(dataset, usage.hasOverrides ? undefined : usage.base.offsets);
    } finally {
      release?.();
    }
    if (state) state.releaseNodes = state.memory.pin('index', [links]);
    nodes.set(dataset, links);
  }
  return links;
}

export function retainTopology(before: VectorDataset, after: VectorDataset, topology = false) {
  if (before === after || !retainUsage(before, after, topology) || topology) return;
  const links = nodes.get(before);
  if (links) nodes.set(after, links);
}

export function nodeBytes(dataset: VectorDataset) {
  return nodes.get(dataset)?.byteLength ?? 0;
}
export function clearNodeLinks(dataset: VectorDataset) {
  nodes.delete(dataset);
}

function invalid(message: string): never {
  throw new EmapError('INVALID_INPUT', message);
}
function locate(arcs: ArcCollection, { arcId, offset }: VertexRef) {
  if (
    !Number.isSafeInteger(arcId) ||
    arcId < 0 ||
    arcId >= arcs.nn.length ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset >= arcs.nn[arcId]
  )
    invalid('Invalid forward vertex address');
  return arcs.ii[arcId] + offset;
}

export interface Incidence {
  readonly vertices: ReadonlyMap<number, readonly number[]>;
  readonly features: readonly FeatureRef[];
  readonly rows: ReadonlyMap<string, readonly number[]>;
}

/** A row search proves ownership. Bare arc candidates still require the global usage index. */
export type EndpointOwners = Map<number, { layer: DataLayer; row: number }[]>;
export type EndpointCandidates = (x: number, y: number) => number[] | EndpointOwners;

export function activeArcs(dataset: VectorDataset, nearby: ReturnType<EndpointCandidates>) {
  if (!Array.isArray(nearby)) return nearby.keys();
  const usage = currentUsage(dataset);
  return nearby.filter((arc) => usage.hasReferences(arc));
}

function visitNode(
  dataset: VectorDataset,
  arcs: ArcCollection,
  id: number,
  candidates: EndpointCandidates | undefined,
  visit: (member: number) => void,
) {
  if (!candidates || nodes.has(dataset)) {
    visitLinkedEndpoints(nodeLinksOf(dataset), id, visit);
    return;
  }
  const vertex = endpointVertex(arcs, id);
  const x = arcs.xx[vertex];
  const y = arcs.yy[vertex];
  const nearby = candidates(x, y);
  const matches = new Set<number>();
  for (const arc of activeArcs(dataset, nearby)) {
    if (arcs.nn[arc] < 2) continue;
    const start = arcs.ii[arc];
    const end = start + arcs.nn[arc] - 1;
    if (arcs.xx[start] === x && arcs.yy[start] === y) matches.add(arc * 2);
    if (arcs.xx[end] === x && arcs.yy[end] === y) matches.add(arc * 2 + 1);
  }
  if (!matches.has(id)) invalid('Inactive endpoint');
  // Node links insert each new member after the first. Preserve the same cyclic order.
  const members = [...matches].sort((a, b) => b - a);
  const first = members.indexOf(id);
  for (let i = 0; i < members.length; i++) visit(members[(first + i) % members.length]);
  return Array.isArray(nearby) ? undefined : nearby;
}

export function incidence(
  dataset: VectorDataset,
  target: VertexRef | NodeRef,
  { moveNode = true, candidates }: { moveNode?: boolean; candidates?: EndpointCandidates } = {},
): Incidence {
  const arcs = dataset.arcs;
  if (!arcs) invalid('Expected path geometry');
  const vertices = new Map<number, number[]>();
  const append = (id: number, index: number) => {
    const list = vertices.get(id);
    if (list) list.push(index);
    else vertices.set(id, [index]);
  };
  let owners: EndpointOwners | undefined;
  const endpoint = (id: number) => {
    owners = visitNode(dataset, arcs, id, candidates, (member) =>
      append(Math.floor(member / 2), endpointVertex(arcs, member)),
    );
  };
  if ('endpointId' in target) endpoint(target.endpointId);
  else {
    const index = locate(arcs, target);
    const { arcId, offset } = target;
    if (moveNode && (offset === 0 || offset === arcs.nn[arcId] - 1))
      endpoint(2 * arcId + Number(offset !== 0));
    else append(arcId, index);
  }
  const features: FeatureRef[] = [];
  const rows = new Map<string, number[]>();
  const seen = new Map<string, Set<number>>();
  const add = (layer: DataLayer, row: number) => {
    let known = seen.get(layer.id);
    if (!known) {
      known = new Set();
      seen.set(layer.id, known);
    }
    if (known.has(row)) return;
    known.add(row);
    const list = rows.get(layer.id);
    if (list) list.push(row);
    else rows.set(layer.id, [row]);
    features.push({
      sourceId: layer.sourceId,
      dataLayerId: layer.id,
      featureId: layer.featureIds[row],
    });
  };
  for (const arc of vertices.keys()) {
    if (owners) {
      for (const { layer, row } of owners.get(arc)!) add(layer, row);
    } else currentUsage(dataset).forEachFeature(arc, add);
  }
  if (!features.length) invalid('The arc is not referenced');
  return { vertices, features, rows };
}
