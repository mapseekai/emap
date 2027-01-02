const shell = [
  [0, 0],
  [4, 0],
  [4, 4],
  [0, 4],
  [0, 0],
];
const hole = [
  [1, 1],
  [1, 2],
  [2, 2],
  [2, 1],
  [1, 1],
];
const edge = [
  [0, 0],
  [4, 0],
];

const polygon = (id, rings) => ({
  type: 'Feature',
  id,
  properties: {},
  geometry: { type: 'Polygon', coordinates: rings },
});
const path = (id, line) => ({
  type: 'Feature',
  id,
  properties: {},
  geometry: { type: 'LineString', coordinates: line },
});
const west = polygon('west', [shell]);
const interior = polygon('west', [shell, hole]);
const east = polygon('east', [
  [
    [4, 0],
    [8, 0],
    [8, 4],
    [4, 4],
    [4, 0],
  ],
]);
const road = path('road', edge);
const edits = [
  [
    [west],
    {
      type: 'autoCompletePolygon',
      line: [
        [4, 1],
        [6, 1],
        [6, 3],
        [4, 3],
      ],
    },
  ],
  [
    [road],
    {
      type: 'reshapeSelected',
      featureIds: ['road'],
      line: [
        [1, -1],
        [1, 1],
        [3, 1],
        [3, -1],
      ],
    },
  ],
  [[west], { type: 'addRing', ring: hole }],
  [[interior], { type: 'deleteRing', point: [1.5, 1.5] }],
  [[interior], { type: 'fillRing', point: [1.5, 1.5] }],
  [
    [
      road,
      path('north', [
        [6, 1],
        [7, 1],
      ]),
    ],
    { type: 'deletePart', point: [6.5, 1.01], tolerance: 0.02 },
  ],
  [
    [road],
    {
      type: 'addPart',
      featureId: 'road',
      coordinates: [
        [0, 3],
        [4, 3],
      ],
    },
  ],
  [
    [road],
    { type: 'splitSelected', featureIds: ['road'], cutter: { type: 'point', coordinates: [2, 0] } },
  ],
  [[west, east], { type: 'mergeSelected', featureIds: ['east', 'west'], attributeSource: 'west' }],
];

function check(condition, message) {
  if (!condition) throw new Error(message);
}

async function verifyMatchingNames(workspace, editor) {
  const { readVector } = await import('@mapseekai/emap/data');
  const id = 'road-pair';
  const sample = await readVector(road, { id, name: '街道', crs: 'EPSG:4326' });
  const [main] = sample.layers;
  const other = await readVector(
    {
      type: 'FeatureCollection',
      features: [
        road,
        path('parallel', [
          [0, 2],
          [4, 2],
        ]),
      ],
    },
    { id, crs: 'EPSG:4326' },
  );
  const native = {
    ...sample,
    arcs: other.arcs,
    layers: [
      main,
      {
        ...main,
        id: 'other',
        shapes: { ...main.shapes, arcIds: Int32Array.of(1) },
      },
    ],
  };
  const load = () =>
    workspace.addSource(id, { type: 'vector', format: 'native', data: native }, { target: 'new' });
  await load();
  const [west, east] = editor.getSource(id).getLayers();
  check(
    west.name &&
      west.name === east.name &&
      west.geometry_type === 'polyline' &&
      west.geometry_type === east.geometry_type &&
      west.id !== east.id,
    'matching layer fixture',
  );
  const target = { sourceId: id, dataLayerId: west.id };
  const sibling = { ...target, dataLayerId: east.id };
  const command = {
    type: 'splitSelected',
    featureIds: ['road'],
    cutter: { type: 'point', coordinates: [2, 0] },
  };
  const count = (ref) => editor.features.describe(ref).count;
  editor.editing.setTarget(target);
  await workspace.history.clear();
  const started = [];
  const unwatch = editor.on('commit', (event) => started.push(event));
  try {
    const cancel = editor.editing.advanced({ ...command, target }).catch((error) => error.code);
    editor.editing.cancel();
    editor.editing.setTarget(sibling);
    check((await cancel) === 'CANCELLED', 'cancel reached an awaited split');
    check(
      !editor.canUndo() && !started.length && count(target) === 1 && count(sibling) === 1,
      'cancelled split was published',
    );
    editor.editing.setTarget(target);
  } finally {
    unwatch();
  }
  const rejection = await editor.editing
    .advanced({ ...command, target: sibling })
    .catch((error) => error.code);
  check(rejection === 'TARGET_OUT_OF_SCOPE', 'duplicate layer name expanded the scope');
  await editor.editing.advanced({ ...command, target });
  check(
    count(target) === 2 && count(sibling) === 1,
    'same-name same-type layers were edited together',
  );
  check(await editor.undoAsync(), 'same-name undo');
  check(count(target) === 1 && count(sibling) === 1, 'same-name undo affected the wrong layer');
  await workspace.history.clear();
  const before = editor.sources.getVersion(id);
  const removed = workspace.removeSource(id);
  const pending = editor.editing.advanced({ ...command, target }).catch((error) => error.code);
  await removed;
  await load();
  check(!editor.sources.isCurrent(before), 'same ID recovered a stale content version');
  const outcome = await pending;
  check(
    ['VERSION_CONFLICT', 'STALE_REFERENCE', 'CANCELLED', 'NOT_FOUND'].includes(outcome),
    'late split reached replaced source ' + JSON.stringify(outcome),
  );
  const next = editor.getSource(id).getLayers()[0].id;
  check(
    next !== target.dataLayerId && count({ sourceId: id, dataLayerId: next }) === 1,
    'replacement inherited the old split',
  );
  const top = await editor.history.peek('undo');
  const stale = await editor.editing.advanced({ ...command, target }).catch((error) => error.code);
  check(
    ['STALE_REFERENCE', 'NOT_FOUND', 'TARGET_OUT_OF_SCOPE', 'VERSION_CONFLICT'].includes(stale),
    'retired handle addressed the new layer',
  );
  check(
    (await editor.history.peek('undo'))?.commitId === top?.commitId,
    'retired handle displaced the replacement history',
  );
  editor.editing.setTarget(undefined);
}

export async function verifyEditScope(session) {
  const { workspace, editor } = session;
  await verifyMatchingNames(workspace, editor);
  const completed = [];
  for (const [features, change] of edits) {
    const id = 'scope-' + change.type;
    const neighbor = id + '-neighbor';
    const input = {
      type: 'vector',
      name: '产品图层',
      data: {
        type: 'FeatureCollection',
        features: [
          ...features,
          {
            type: 'Feature',
            id: 'control',
            properties: {},
            geometry: { type: 'Point', coordinates: [2, 1] },
          },
        ],
      },
      target: 'new',
    };
    await workspace.addSources([
      { ...input, id },
      { ...input, id: neighbor },
    ]);
    const [main, siblingLayer] = editor.getSource(id).getLayers();
    check(siblingLayer, change.type + ' needs another native layer');
    const dataLayerId = main.id;
    const target = { sourceId: id, dataLayerId };
    const previous = editor.sources.getVersion(neighbor);
    const otherLayer = editor.getSource(neighbor).getLayers()[0].id;
    const read = (sourceId, layer) => editor.sources.exportSource(sourceId, { layer });
    const before = await read(id, dataLayerId);
    const sibling = await read(neighbor, otherLayer);
    const sameSource = await read(id, siblingLayer.id);
    editor.editing.setTarget(target);
    for (const other of [
      { sourceId: neighbor, dataLayerId: otherLayer },
      { sourceId: id, dataLayerId: siblingLayer.id },
    ]) {
      const code = await editor.editing.advanced({ ...change, target: other }).then(
        () => undefined,
        (error) => error.code,
      );
      check(code === 'TARGET_OUT_OF_SCOPE', change.type + ' ignored the active target');
    }
    const result = await editor.editing.advanced({ ...change, target });
    check(result.changed, change.type + ' performed no edit');
    check(editor.sources.isCurrent(previous), change.type + ' changed an overlapping source');
    const after = await read(id, dataLayerId);
    check(String(after) !== String(before), change.type + ' had no materialized output');
    await editor.undoAsync();
    check(String(await read(id, dataLayerId)) === String(before), change.type + ' undo');
    await editor.redoAsync();
    check(String(await read(id, dataLayerId)) === String(after), change.type + ' redo');
    check(String(await read(neighbor, otherLayer)) === String(sibling), change.type + ' neighbor');
    check(
      String(await read(id, siblingLayer.id)) === String(sameSource),
      change.type + ' edited a different native layer',
    );
    completed.push(change.type);
  }
  editor.editing.setTarget(undefined);
  return completed;
}
