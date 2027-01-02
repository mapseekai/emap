import { arcIndex, moveArcVertex } from './arcs';
import type { ArcCollection, VectorDataset } from './dataset';

const DISCONNECTED = 0xffffffff;

export function endpointVertex(arcs: ArcCollection, endpoint: number): number {
  const index = Math.floor(endpoint / 2);
  if (!Number.isInteger(endpoint) || endpoint < 0 || index >= arcs.nn.length || arcs.nn[index] < 2)
    throw new RangeError('Invalid endpoint');
  return arcs.ii[index] + (endpoint % 2 === 1 ? arcs.nn[index] - 1 : 0);
}

export function buildNodeLinks(dataset: VectorDataset, usageOffsets?: Uint32Array) {
  const owner = dataset.arcs;
  const count = owner?.nn.length ?? 0;
  if (count >= 0x80000000) throw new RangeError('Endpoint address space exhausted');
  const next = new Uint32Array(count * 2).fill(DISCONNECTED);
  if (!owner || !count) return next;
  if (usageOffsets) {
    if (usageOffsets.length !== count + 1) throw new RangeError('Invalid arc usage');
    for (let i = 0; i < count; i++) if (usageOffsets[i] !== usageOffsets[i + 1]) next[i * 2] = 0;
  } else {
    for (const layer of dataset.layers) {
      if (layer.geometry_type !== 'polyline' && layer.geometry_type !== 'polygon') continue;
      const { arcIds } = layer.shapes;
      for (let i = 0; i < arcIds.length; i++) {
        const index = arcIndex(arcIds[i]);
        if (index >= count) throw new RangeError('Unknown arc');
        next[index * 2] = 0;
      }
    }
  }
  const { ii, nn, xx, yy } = owner;
  const bins = new Uint32Array(3 * count);
  const pair = new Float64Array(2);
  const words = new Uint32Array(pair.buffer);
  let overflow: Map<string, number> | undefined;
  function insert(endpoint: number, vertex: number) {
    const x = xx[vertex],
      y = yy[vertex];
    if (!Number.isFinite(x) || !Number.isFinite(y))
      throw new RangeError('Invalid endpoint coordinate');
    pair[0] = x || 0;
    pair[1] = y || 0;
    const mixed =
      Math.imul(words[0] ^ words[1], 0x9e3779b1) ^ Math.imul(words[2] ^ words[3], 0x85ebca77);
    const key = Math.imul(mixed ^ (mixed >>> 16), 0x7feb352d);
    let slot = ((key ^ (key >>> 15)) >>> 0) % bins.length;
    for (let n = 0; n < 32; n++) {
      const id = bins[slot] - 1;
      if (id < 0) {
        bins[slot] = endpoint + 1;
        return endpoint;
      }
      const arc = id >>> 1;
      const offset = ii[arc] + (id & 1 ? nn[arc] - 1 : 0);
      if (xx[offset] === x && yy[offset] === y) return id;
      if (++slot === bins.length) slot = 0;
    }
    overflow ??= new Map();
    const exact = x + ',' + y;
    const first = overflow.get(exact);
    if (first !== undefined) return first;
    overflow.set(exact, endpoint);
    return endpoint;
  }
  for (let arc = 0; arc < count; arc++) {
    const start = arc * 2;
    if (next[start] === DISCONNECTED) continue;
    if (nn[arc] < 2) {
      next[start] = DISCONNECTED;
      continue;
    }
    for (let side = 0; side < 2; side++) {
      const endpoint = start + side;
      const first = insert(endpoint, ii[arc] + (side ? nn[arc] - 1 : 0));
      next[endpoint] = next[first];
      next[first] = endpoint;
    }
  }
  return next;
}

export function visitLinkedEndpoints(
  next: Uint32Array,
  endpoint: number,
  visit: (endpoint: number) => void,
) {
  if (
    !Number.isInteger(endpoint) ||
    endpoint < 0 ||
    endpoint >= next.length ||
    next[endpoint] === DISCONNECTED
  )
    throw new RangeError('Inactive endpoint');
  let current = endpoint;
  let remaining = next.length;
  do {
    if (current >= next.length || remaining-- === 0) throw new RangeError('Corrupt endpoint cycle');
    visit(current);
    current = next[current];
  } while (current !== endpoint);
}

export function createNodeIndex(dataset: VectorDataset) {
  const owner = dataset.arcs;
  const next = buildNodeLinks(dataset);
  let valid = true;
  const forEachEndpoint = (endpoint: number, visit: (endpoint: number) => void) => {
    if (!valid || dataset.arcs !== owner) throw new Error('Stale node index');
    visitLinkedEndpoints(next, endpoint, visit);
  };
  const move = (endpoint: number, x: number, y: number) => {
    if (!owner || !Number.isFinite(x) || !Number.isFinite(y))
      throw new RangeError('Invalid node position');
    const vertices: [number, number][] = [];
    forEachEndpoint(endpoint, (member) => {
      vertices.push([Math.floor(member / 2), endpointVertex(owner, member)]);
    });
    for (const [arc, vertex] of vertices) moveArcVertex(owner, arc, vertex, x, y);
  };
  return {
    next,
    forEachEndpoint,
    move,
    invalidate() {
      valid = false;
    },
  };
}
