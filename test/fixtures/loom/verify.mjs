import { JSDOM } from 'jsdom';
import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';

const mode = process.argv[2] ?? 'react';
if (!['react', 'vanilla'].includes(mode)) throw new Error('Expected react or vanilla');
const host = new URL(`../../../.audit/emap-v114/scopes/host/${mode}/`, import.meta.url);
const { window } = new JSDOM(await readFile(new URL('index.html', host), 'utf8'), {
  pretendToBeVisual: true,
});
const { document } = window;
for (const name of [
  'window',
  'document',
  'HTMLElement',
  'HTMLCanvasElement',
  'Element',
  'Node',
  'CustomEvent',
  'Event',
  'MouseEvent',
  'AbortController',
  'AbortSignal',
]) {
  Object.defineProperty(globalThis, name, { value: window[name], configurable: true });
}
Object.defineProperties(window.HTMLElement.prototype, {
  clientWidth: {
    get() {
      return 460;
    },
  },
  clientHeight: {
    get() {
      return 260;
    },
  },
});
// These checks exercise host composition. Browser pixel checks run separately on the same bundle.
window.HTMLCanvasElement.prototype.getContext = function (type) {
  if (type !== '2d') return null;
  return new Proxy(
    { canvas: this, measureText: () => ({ width: 30 }) },
    {
      get: (target, key) => Reflect.get(target, key) ?? (() => {}),
    },
  );
};
globalThis.ResizeObserver = class {
  observe() {}
  disconnect() {}
  unobserve() {}
};
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window);
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window);
const step = async (predicate) => {
  const deadline = performance.now() + 8000;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await setImmediate();
  }
  throw new Error('Expected host transition: ' + document.querySelector('#status').textContent);
};

function verifyToolOwnership(api) {
  const tools = api.editor.interactions;
  const previous = tools.active();
  const unregisterA = tools.register({ id: 'host-a' });
  const unregisterB = tools.register({ id: 'host-b' });
  tools.activate('host-a');
  const release = api.tool();
  assert.equal(tools.active(), 'loom-inspect');
  tools.activate('host-b');
  release();
  assert.equal(tools.active(), 'host-b', 'late inspection cleanup displaced B');
  const next = api.tool();
  release();
  assert.equal(tools.active(), 'loom-inspect', 'stale release displaced the next inspection');
  next();
  assert.equal(tools.active(), 'host-b');
  next();
  assert.equal(tools.active(), 'host-b');
  unregisterB();
  unregisterA();
  if (previous) tools.activate(previous);
}

async function verifyMountedBoundary(api) {
  const { editor, viewer } = api;
  await globalThis.openBoundary();
  const access = document.querySelector('[aria-label="共享边界权限"]');
  const move = document.querySelector('#move-boundary');
  const status = document.querySelector('#boundary-status');
  const edge = editor.getSource('edges-src');
  const ref = { sourceId: edge.id, dataLayerId: edge.getLayers()[0].id, featureId: 'C' };
  const coordinate = () => viewer.features.get(ref, { geometry: true }).geometry.coordinates[1];
  const initial = editor.features.snapshot(ref);
  const change = async (role, message) => {
    access.value = role;
    access.dispatchEvent(new window.Event('change'));
    await step(() => !access.disabled && status.textContent === message);
  };
  const commits = [];
  const detach = editor.on('commit', (receipt) => commits.push(receipt));
  try {
    await change('read', '共享边界只读');
    assert.equal(move.disabled, true);
    move.click();
    await change('hidden', '部分关联数据不可读');
    assert.equal(editor.hasSource(ref.sourceId), false);
    assert.equal(viewer.hasSource(ref.sourceId), true);
    assert.throws(() => edge.getLayers(), { code: 'ACCESS_DENIED' });
    move.click();
    assert.deepEqual(coordinate(), [101, 31]);
    assert.equal(commits.length, 0);
    await change('edit', '共享边界可编辑');
    assert.deepEqual(editor.features.snapshot(ref), initial);
    assert.equal(move.disabled, false);
    move.click();
    await step(() => !access.disabled);
    assert.equal(status.textContent, '共享边界已移动');
    assert.deepEqual(coordinate(), [101.25, 31]);
    assert.equal(commits.length, 1);
    assert.equal(await editor.undoAsync(), true);
    await step(() => !access.disabled && !move.disabled);
    assert.equal(status.textContent, '共享边界可编辑');
    assert.deepEqual(coordinate(), [101, 31]);
    assert.equal(commits.length, 2);
  } finally {
    detach();
  }
}

let access = 'editor';
let pendingEdit;
globalThis.loomAuthorize = ({ instanceId, action, sourceIds }) => {
  if (instanceId !== 'loom-editor') return true;
  if (action === 'read' && access === 'hidden') return !sourceIds?.includes('stations');
  if (action === 'edit' && sourceIds?.includes('independent') && pendingEdit) {
    const decision = pendingEdit;
    pendingEdit = undefined;
    return decision;
  }
  return action !== 'edit' || access === 'editor';
};

async function verifyControls(api, selector) {
  const status = document.querySelector('#status');
  const button = (text) =>
    [...document.querySelectorAll('#tools button')].find((node) => node.textContent === text);
  const edit = button('修改客流');
  const undo = button('撤销');
  const analyze = button('加载分析');
  const sources = () => [...selector.options].map((option) => option.value);
  const panel = () => document.querySelector('#panel').textContent;
  const context = async (role) => {
    access = role;
    await api.workspace.invalidateAccess();
  };
  await step(() => !edit.disabled);
  await api.workspace.history.clear();
  await api.edit(41);
  await step(() => !undo.disabled && status.textContent.includes('客流 41'));
  assert.ok(status.textContent.includes('最近修改 stations（attributes）'));
  if (mode === 'react') await step(() => panel().includes('可编辑 · 可撤销'));
  assert.equal(api.viewer.canUndo(), false);
  assert.equal(api.current().readOnly, false);
  assert.equal(api.current().instanceId, api.editor.instanceId);
  assert.equal(api.current().viewerReadOnly, true);
  await context('reader');
  await step(() => edit.disabled && undo.disabled && status.textContent.includes('客流 41 · 只读'));
  if (mode === 'react') await step(() => panel().includes('只读 · 不可撤销'));
  assert.equal(api.current().editable, false);
  assert.equal(api.current().undo, undefined);
  assert.ok(!status.textContent.includes('最近修改'));
  assert.equal(api.current().canUndo, false);
  assert.equal(api.editor.workspace.services.has('mutation'), true);
  await assert.rejects(api.edit(42), /编辑权限/);
  await assert.rejects(api.undo(), { code: 'ACCESS_DENIED' });
  assert.equal(api.properties().passengers, 41);
  assert.equal(api.viewer.getProperties({ ...api.reference, featureId: 'station' }).passengers, 41);
  await context('hidden');
  await step(() => !sources().includes('stations'));
  assert.equal(selector.value, '');
  assert.equal(analyze.disabled, true);
  assert.equal(api.reference, undefined);
  assert.deepEqual(api.current().fields, []);
  assert.ok(!status.textContent.includes('客流 41'));
  assert.ok(!status.textContent.includes('passengers'));
  assert.equal(api.viewer.hasSource('stations'), true);
  assert.equal(api.editor.hasSource('independent'), true);
  assert.deepEqual(sources(), ['stops', 'independent']);
  if (mode === 'react') await step(() => !panel().includes('passengers'));
  await context('editor');
  await step(() => selector.value === 'stations' && !edit.disabled && !undo.disabled);
  assert.equal(analyze.disabled, false);
  if (mode === 'react') await step(() => panel().includes('passengers'));
  const shortcut = () => new window.KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true, cancelable: true });
  const passive = document.querySelector('#right');
  passive.focus();
  assert.equal(passive.dispatchEvent(shortcut()), true);
  assert.equal(api.properties().passengers, 41);
  const active = document.querySelector('#left');
  active.focus();
  const events = [];
  const off = api.editor.on('commit', (event) => events.push(event));
  assert.equal(active.dispatchEvent(shortcut()), false);
  active.dispatchEvent(shortcut());
  await step(() => undo.disabled && !edit.disabled && status.textContent.includes('客流 35'));
  off();
  assert.deepEqual(events.map(event => event.origin), ['undo']);
  const target = api.reference;
  await api.workspace.mutation.apply({
    base: [api.workspace.mutation.snapshot(target)],
    changes: [
      { type: 'field.add', target, field: { name: 'transport', type: 'string', nullable: true } },
    ],
  });
  await step(() => !undo.disabled && status.textContent.includes('transport'));
  if (mode === 'react') await step(() => panel().includes('transport'));
  await api.editor.undoAsync();
  await step(() => undo.disabled && !status.textContent.includes('transport'));
  if (mode === 'react') await step(() => !panel().includes('transport'));
  const input = {
    type: 'vector',
    readOnly: true,
    data: {
      type: 'Feature',
      id: 'station',
      properties: { passengers: 72, arrival: 'noon' },
      geometry: { type: 'Point', coordinates: [120.14, 30.24] },
    },
  };
  await api.workspace.addSource('temporary', input, { target: 'new' });
  await step(() => sources().includes('temporary'));
  const delayed = Promise.withResolvers();
  pendingEdit = delayed.promise;
  api.selectSource('independent');
  assert.equal(pendingEdit, undefined);
  api.selectSource('temporary');
  delayed.resolve(true);
  await setImmediate();
  await step(() => selector.value === 'temporary' && status.textContent.includes('arrival'));
  assert.equal(edit.disabled, true);
  assert.ok(status.textContent.includes('只读'));
  assert.equal(api.current().editable, false);
  if (mode === 'react') await step(() => panel().includes('arrival'));
  api.selectSource('stations');
  await api.workspace.history.clear();
  await api.workspace.removeSource('temporary');
  await step(() => !sources().includes('temporary') && !edit.disabled);
  if (mode === 'react') await step(() => !panel().includes('arrival'));
  const original = api.editor.getLayer('stations-dots');
  api.editor.removeLayer(original.id);
  api.editor.addLayer({
    ...original,
    source: 'stops',
    'source-layer': api.editor.getSource('stops').getLayers()[0].id,
  });
  await step(() => selector.value === 'stops' && !edit.disabled);
  if (mode === 'react') await step(() => panel().includes('stops'));
  api.editor.removeLayer(original.id);
  api.editor.addLayer(original);
  await step(() => selector.value === 'stations' && !edit.disabled);
}
try {
  await import(new URL('main.mjs', host).href);
  const api = globalThis.loomFixture;
  assert.deepEqual(api.current().fields, ['name', 'passengers']);
  const summary = await api.summarize();
  assert.equal(summary.source, api.reference.sourceId);
  assert.deepEqual(summary.fields, api.current().fields);
  assert.equal(api.workspace.services.has('loom.summary'), false);
  assert.deepEqual(
    api.editor.services.require('loom.workflow').bookmark(api.editor),
    api.editor.getCamera(),
  );
  assert.equal(api.viewer.services.has('loom.workflow'), false);
  const presentation = await api.copyPresentation();
  assert.equal(presentation.layers.length, 1);
  assert.equal(await api.verifyReadOnly(), true);
  assert.equal(api.editor.workspace.id, api.viewer.workspace.id);
  assert.equal(api.editor.getLayers().length, 1);
  assert.equal(api.viewer.getLayers().length, 1);
  assert.equal(api.current().analysis.length, 0);
  assert.equal(api.workspace.getSources().length, 3);
  assert.equal(api.properties().passengers, 35);
  const selector = document.querySelector('select[aria-label="当前图层"]');
  verifyToolOwnership(api);
  await verifyControls(api, selector);
  for (const next of ['independent', 'stops', 'stations']) {
    selector.value = next;
    selector.dispatchEvent(new window.Event('change'));
    assert.equal(api.current().sourceId, next);
    assert.equal(api.editor.getLayers()[0].source, next);
    assert.equal(api.viewer.getLayers()[0].source, next);
    await api.edit(36);
    assert.equal(api.properties().passengers, 36);
    await api.undo();
    assert.equal(api.properties().passengers, 35);
  }
  const token = api.editor.sources.getVersion(api.current().sourceId);
  api.editor.resize();
  assert.equal(api.editor.sources.isCurrent(token), true);
  const original = api.editor.interactions.active();
  const release = api.tool();
  assert.equal(api.editor.interactions.active(), 'loom-inspect');
  release();
  assert.equal(api.editor.interactions.active(), original);
  const unlink = api.link();
  const state = api.editor.getCamera();
  const changed = { ...state, center: [120.15, 30.27], scale: state.scale * 1.35 };
  api.editor.jumpTo(changed);
  assert.deepEqual(api.viewer.getCamera(), api.editor.getCamera());
  unlink();
  api.editor.resetView();
  assert.notDeepEqual(api.viewer.getCamera(), api.editor.getCamera());
  const panelOnly = await globalThis.openBorrowedHost({ right: document.createElement('div') });
  assert.equal(panelOnly.editor, api.editor);
  await panelOnly.dispose();
  const reader = await globalThis.openBorrowedHost({
    map: api.viewer,
    right: document.createElement('div'),
  });
  assert.equal(reader.editor, api.viewer);
  assert.equal(reader.current().readOnly, true);
  assert.equal(reader.current().instanceId, api.viewer.instanceId);
  assert.equal(reader.current().access, '只读');
  assert.equal(reader.current().editable, false);
  assert.equal(reader.current().canUndo, false);
  await assert.rejects(reader.edit(64), /编辑权限/);
  await reader.dispose();
  assert.equal(await api.verifyReadOnly(), true);
  assert.equal(api.properties().passengers, 35);
  if (mode === 'react') {
    const panel = () => document.querySelector('[data-testid="loom-archive"]');
    await step(panel);
    assert.match(panel().textContent, /passengers/);
    panel().querySelectorAll('[role=tab]')[1].click();
    await step(() => panel().querySelector('[data-testid="operation-result"]'));
    panel().querySelector('[role=tabpanel] button').click();
    await step(() => panel().querySelector('[data-testid="operation-result"]').textContent);
    const outcome = panel().querySelector('[data-testid="operation-result"]').textContent;
    assert.match(outcome, /安装/);
    const ids = await api.enableAnalysis();
    assert.deepEqual(ids, ['station', 'wharf']);
    assert.ok(api.current().analysis.includes('geometry.buffer'));
    panel().querySelector('[role=tabpanel] button').click();
    await step(
      () => panel().querySelector('[data-testid="operation-result"]').textContent === 'completed',
    );
    assert.equal(api.workspace.getSources().length, 5);
    globalThis.loomPanel.dispose();
    assert.equal(panel(), null);
    assert.equal(api.properties().passengers, 35);
    globalThis.loomPanel.mount();
    await step(panel);
    globalThis.loomPanel.dispose();
  }
  if (mode === 'vanilla') {
    assert.deepEqual(await Promise.all([api.enableAnalysis(), api.enableAnalysis()]), [
      ['station', 'wharf'],
      ['station', 'wharf'],
    ]);
    const ops = api.editor.workspace.services.require('operations');
    const projected = await ops.run('geometry.reproject', {
      input: { type: 'layer', ref: api.reference },
      crs: 'EPSG:3857',
    });
    const input = {
      input: { type: 'layer', ref: projected.layer },
      options: { distance: 50, units: 'meters' },
    };
    const preview = await api.preview('geometry.buffer', input);
    assert.equal(preview.layers[0].geometry_type, 'polygon');
    assert.equal(api.workspace.getSources().length, 4);
    const result = await ops.run('geometry.buffer', input);
    const info = api.workspace.features.describe(result.layer);
    assert.equal(info.geometryType, 'polygon');
    assert.equal(info.count, 2);
    assert.equal(api.workspace.getSources().length, 5);
  }
  await step(() => api.current().editable);
  await api.edit(37);
  await step(() => api.current().canUndo);
  assert.equal(api.viewer.getProperties({ ...api.reference, featureId: 'station' }).passengers, 37);
  assert.equal(api.editor.sources.isCurrent(token), false);
  await api.undo();
  assert.equal(api.properties().passengers, 35);
  assert.equal(api.editor.sources.isCurrent(token), false);
  assert.equal((await globalThis.loomEditing(api)).length, 9);
  await api.unmountViewer();
  assert.equal(api.properties().passengers, 35);
  await api.mountViewer();
  assert.equal(await api.verifyReadOnly(), true);
  const shared = await globalThis.loomShared(api);
  assert.equal(shared.released, true);
  assert.equal(shared.boundaryEdit.measuredMetres, 955);
  assert.deepEqual(shared.permissions, [
    'protected-owner',
    'edit-denied',
    'read-revoked',
    'access-restored',
  ]);
  assert.equal(shared.open.stalePlanRejected, true);
  assert.equal(shared.open.boundarySaved, true);
  assert.equal(shared.host.analysisInstalled, true);
  await verifyMountedBoundary(api);
  console.log({
    mode,
    shared,
    editor: api.current().editable,
    readonly: true,
    fields: api.current().fields,
    instances: 2,
  });
  await api.dispose();
  assert.equal(document.querySelectorAll('canvas').length, 0);
} finally {
  window.close();
}
