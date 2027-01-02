import { expect, it } from 'vitest';
import { createWorkspace, Workspace } from '../../../src/runtime/presets/headless';
import { createRuntime, defineComponent } from '../../../src/runtime/sdk/runtime';

it('recognizes Topology payloads supplied as JSON files, bytes, objects or explicit TopoJSON', async () => {
  const value = {
    type: 'Topology',
    objects: {
      roads: {
        type: 'GeometryCollection',
        geometries: [{ type: 'LineString', arcs: [0], properties: { route: 27 } }],
      },
    },
    arcs: [
      [
        [0, 0],
        [2, 3],
      ],
    ],
  };
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const w = await createWorkspace();
  try {
    const inputs = [
      new File([bytes], 'roads.topo.json'),
      bytes,
      value,
      new File([bytes], 'roads.topojson'),
    ];
    for (const [index, data] of inputs.entries()) {
      const id = 'source-' + index;
      await w.addSource(id, { type: 'vector', data }, { target: 'new' });
      const layer = w.getSource(id)!.getLayers()[0];
      expect(layer).toMatchObject({ geometry_type: 'polyline', featureCount: 1 });
      expect(w.getSource(id)?.getBounds()).toEqual([0, 0, 2, 3]);
      expect(w.getSource(id)?.getCRS()).toMatchObject({ coordinateSystem: 'EPSG:4326' });
    }
  } finally {
    await w.dispose();
  }
});

it('creates a data workspace without a map, worker or editor, using one host-owned runtime', async () => {
  const runtime = createRuntime();
  const a = await createWorkspace({ runtime });
  const b = await createWorkspace({ runtime });
  try {
    expect(a.services.has('sources')).toBe(true);
    expect(a.services.has('snapshot')).toBe(false);
    expect('document' in globalThis).toBe(false);
    await a.addSource('addresses', {
      type: 'vector',
      data: {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [10, 10] },
        properties: { road: 'street' },
        id: 10,
      },
    });
    expect(a.getSource('addresses')?.getLayers()[0].featureCount).toBe(1);
    expect(b.hasSource('addresses')).toBe(false);
    await expect(runtime.dispose()).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
    const held = a.sources;
    await a.dispose();
    expect(() => held.getSources()).toThrowError(
      expect.objectContaining({ code: 'SERVICE_DISPOSED' }),
    );
    expect(b.getSources()).toEqual([]);
  } finally {
    await a.dispose();
    await b.dispose();
    await runtime.dispose();
  }
});
it('can assemble a minimal workspace and does not silently install data APIs', async () => {
  const workspace = new Workspace({ preset: {} });
  await workspace.ready;
  expect(workspace.services.list()).toEqual([]);
  expect(() => workspace.sources).toThrowError(
    expect.objectContaining({ code: 'SERVICE_UNAVAILABLE' }),
  );
  await workspace.dispose();
});
it('releases a failed installation without disposing an external runtime', async () => {
  const runtime = createRuntime();
  const bad = defineComponent({
    name: 'broken',
    apply() {
      throw new Error('test startup failure');
    },
  });
  await expect(createWorkspace({ runtime, plugins: [bad] })).rejects.toThrow();
  await runtime.dispose();
});
