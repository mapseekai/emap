// @vitest-environment jsdom
import { duckDbToolbox } from '../../src/integrations/duckdb/toolbox';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  duckDbSpatialOperationDefinitions,
  getDuckDbSpatialOperationDefinition,
  mountDuckDbSpatialExample,
  spatialRequest,
} from '../../packages/examples/src/duckdb-spatial-example';
const operationNames = [
  'centroid',
  'envelope',
  'convexHull',
  'boundary',
  'simplify',
  'simplifyPreserveTopology',
  'repairGeometry',
  'area',
  'length',
  'perimeter',
  'geometryType',
  'isValid',
  'isEmpty',
  'isSimple',
  'x',
  'y',
  'centroidX',
  'centroidY',
  'intersects',
  'contains',
  'within',
  'touches',
  'disjoint',
  'overlaps',
  'equals',
  'crosses',
  'covers',
  'coveredBy',
  'containsProperly',
  'distance',
  'distanceWithin',
  'densify',
  'multipartToSinglepart',
  'extractVertices',
  'pointToLine',
  'lineToPolygon',
  'polygonToLine',
  'near',
  'nearest',
  'spatialFilter',
  'spatialJoin',
  'attributeJoin',
  'dissolve',
  'collect',
  'merge',
  'append',
  'reproject',
] as const;
const geometryPages = [
  ['duckdb/geometry/centroid', 'centroid'],
  ['duckdb/geometry/envelope', 'envelope'],
  ['duckdb/geometry/convex-hull', 'convexHull'],
  ['duckdb/geometry/boundary', 'boundary'],
  ['duckdb/geometry/simplify', 'simplify'],
  ['duckdb/geometry/simplify-preserve-topology', 'simplifyPreserveTopology'],
  ['duckdb/geometry/make-valid', 'repairGeometry'],
] as const;
const attributePages = [
  ['duckdb/attribute/measures', 'area'],
  ['duckdb/attribute/coordinates', 'x'],
  ['duckdb/attribute/geometry-checks', 'isValid'],
  ['duckdb/attribute/geometry-type', 'geometryType'],
] as const;
const relationPages = [['duckdb/relation/spatial-relations', 'intersects']] as const;
const densifyPage = [['duckdb/geometry/densify', 'densify']] as const;
const unaryGeometryPages = [
  ['duckdb/geometry/multipart-to-singlepart', 'multipartToSinglepart'],
  ['duckdb/geometry/extract-vertices', 'extractVertices'],
  ['duckdb/transform/line-to-polygon', 'lineToPolygon'],
  ['duckdb/transform/polygon-to-line', 'polygonToLine'],
] as const;
const fieldPages = [
  ['duckdb/transform/point-to-line', 'pointToLine'],
  ['duckdb/aggregate/dissolve', 'dissolve'],
  ['duckdb/aggregate/collect', 'collect'],
] as const;
const maskPages = [
  ['duckdb/proximity/near', 'near'],
  ['duckdb/proximity/nearest', 'nearest'],
  ['duckdb/data-management/merge', 'merge'],
  ['duckdb/data-management/append', 'append'],
] as const;
const predicatePages = [
  ['duckdb/selection/spatial-filter', 'spatialFilter'],
  ['duckdb/join/spatial-join', 'spatialJoin'],
] as const;
const joinKeyPages = [['duckdb/join/attribute-join', 'attributeJoin']] as const;
const crsPages = [['duckdb/data-management/reproject', 'reproject']] as const;
const newOperationPages = [
  ...densifyPage,
  ...unaryGeometryPages,
  ...fieldPages,
  ...maskPages,
  ...predicatePages,
  ...joinKeyPages,
  ...crsPages,
] as const;
async function executePage(id: string, mount: typeof mountDuckDbSpatialExample) {
  const html = await readFile(resolve(`packages/examples/examples/${id}/index.html`), 'utf8');
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)?.[1];
  if (!script) throw new Error(`Missing module script for ${id}`);
  const body = script.replace(
    /import\s*\{\s*mountDuckDbSpatialExample\s*\}\s*from\s*'\/src\/duckdb-spatial-example\.ts';/,
    '',
  );
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
    name: string,
    body: string,
  ) => (run: typeof mountDuckDbSpatialExample) => Promise<void>;
  await new AsyncFunction('mountDuckDbSpatialExample', body)(mount);
}
describe('DuckDB spatial example runner', () => {
  it('defines every one-operation-per-page route exactly once', () => {
    expect(duckDbSpatialOperationDefinitions.map(({ operation }) => operation)).toEqual(
      operationNames,
    );
  });
  it.each([...geometryPages, ...attributePages, ...relationPages, ...newOperationPages])(
    'mounts %s with its fixed %s operation',
    async (id, operation) => {
      const mount = vi.fn(async () => {});
      await executePage(id, mount);
      expect(mount).toHaveBeenCalledExactlyOnceWith({ id, operation });
    },
  );
  it.each(attributePages)('%s exposes only universal runner controls', async (id) => {
    const html = await readFile(resolve(`packages/examples/examples/${id}/index.html`), 'utf8');
    const page = new DOMParser().parseFromString(html, 'text/html');
    expect(page.body.classList.contains('emap-example-with-floating-header')).toBe(true);
    expect(page.querySelector('details.emap-example-workbench.panel')).not.toBeNull();
    expect(page.querySelector<HTMLInputElement>('#file')?.type).toBe('file');
    for (const selector of [
      '#relation-mode',
      '#mask-layer',
      '#distance',
      '#tolerance',
      '#allow-geographic',
    ]) {
      expect(page.querySelector(selector)).toBeNull();
    }
  });
  it('exposes every spatial predicate and the controls those predicates share', async () => {
    const html = await readFile(
      resolve('packages/examples/examples/duckdb/relation/spatial-relations/index.html'),
      'utf8',
    );
    const page = new DOMParser().parseFromString(html, 'text/html');
    expect(page.body.classList.contains('emap-example-with-floating-header')).toBe(true);
    expect(page.querySelector('details.emap-example-workbench.panel')).not.toBeNull();
    expect(
      Array.from(
        page.querySelectorAll<HTMLOptionElement>('#spatial-operation option'),
        ({ value }) => value,
      ),
    ).toEqual([
      'intersects',
      'contains',
      'within',
      'touches',
      'disjoint',
      'overlaps',
      'equals',
      'crosses',
      'covers',
      'coveredBy',
      'containsProperly',
      'distance',
      'distanceWithin',
    ]);
    for (const selector of ['#file', '#target', '#mask-layer', '#relation-mode', '#distance']) {
      expect(page.querySelector(selector)).not.toBeNull();
    }
    expect(
      Array.from(
        page.querySelectorAll<HTMLOptionElement>('#relation-mode option'),
        ({ value }) => value,
      ),
    ).toEqual(['filter', 'attribute']);
  });
  it.each([
    ...geometryPages,
    ...attributePages,
    ...relationPages,
    ...densifyPage,
    ...unaryGeometryPages,
    ...fieldPages,
    ...maskPages,
    ...predicatePages,
    ...joinKeyPages,
  ])('%s uses standard workbench sections and field spacing', async (id) => {
    const html = await readFile(resolve(`packages/examples/examples/${id}/index.html`), 'utf8');
    const page = new DOMParser().parseFromString(html, 'text/html');
    const workbench = page.querySelector<HTMLElement>('.emap-example-workbench-body');
    if (!workbench) throw new Error(`Missing workbench body for ${id}`);
    const sections = Array.from(workbench.children).filter((child) =>
      child.classList.contains('emap-example-section'),
    );
    expect(sections.length).toBeGreaterThanOrEqual(2);
    for (const controlId of [
      'file',
      'target',
      'mask-file',
      'mask-layer',
      'relation-mode',
      'distance',
      'tolerance',
      'allow-geographic',
    ]) {
      const control = page.getElementById(controlId);
      if (!control) continue;
      expect(control.closest('.emap-example-field')).not.toBeNull();
      if (controlId === 'allow-geographic') {
        expect(control.closest('label.emap-example-check')).not.toBeNull();
      } else {
        expect(page.querySelector(`label[for="${controlId}"]`)).not.toBeNull();
      }
    }
    expect(page.getElementById('crs')).toBeNull();
    const recovery = page.getElementById('crs-recovery');
    expect(recovery?.classList.contains('emap-example-field')).toBe(true);
    expect(recovery?.hasAttribute('hidden')).toBe(true);
    expect(page.querySelector('label[for="crs-recovery-input"]')?.id).toBe('crs-recovery-label');
    expect(page.getElementById('crs-recovery-input')?.closest('.emap-example-field')).toBe(
      recovery,
    );
    expect(page.getElementById('crs-recovery-apply')?.closest('.emap-example-field')).toBe(
      recovery,
    );
    expect(page.querySelector('#run')?.classList.contains('emap-example-primary-button')).toBe(
      true,
    );
    expect(page.querySelector('#status')?.classList.contains('emap-example-status')).toBe(true);
    expect(
      page.querySelector('#picked-attributes')?.closest('.emap-example-section'),
    ).not.toBeNull();
  });
  it('declares only required controls for each operation family', () => {
    expect(getDuckDbSpatialOperationDefinition('simplify').controls).toEqual({
      tolerance: true,
      geographicGuard: true,
      relationMode: false,
      distance: false,
      mask: false,
      predicate: false,
      field: false,
      joinField: false,
      crs: false,
    });
    expect(getDuckDbSpatialOperationDefinition('distance').controls).toEqual({
      tolerance: false,
      geographicGuard: false,
      relationMode: false,
      distance: true,
      mask: true,
      predicate: false,
      field: false,
      joinField: false,
      crs: false,
    });
    expect(getDuckDbSpatialOperationDefinition('distanceWithin').controls).toEqual({
      tolerance: false,
      geographicGuard: false,
      relationMode: true,
      distance: true,
      mask: true,
      predicate: false,
      field: false,
      joinField: false,
      crs: false,
    });
    expect(getDuckDbSpatialOperationDefinition('densify').controls).toEqual({
      tolerance: true,
      geographicGuard: false,
      relationMode: false,
      distance: false,
      mask: false,
      predicate: false,
      field: false,
      joinField: false,
      crs: false,
    });
    expect(getDuckDbSpatialOperationDefinition('near').controls).toEqual({
      tolerance: false,
      geographicGuard: false,
      relationMode: false,
      distance: false,
      mask: true,
      predicate: false,
      field: false,
      joinField: false,
      crs: false,
    });
    expect(getDuckDbSpatialOperationDefinition('spatialFilter').controls).toEqual({
      tolerance: false,
      geographicGuard: false,
      relationMode: false,
      distance: false,
      mask: true,
      predicate: true,
      field: false,
      joinField: false,
      crs: false,
    });
    expect(getDuckDbSpatialOperationDefinition('attributeJoin').controls).toEqual({
      tolerance: false,
      geographicGuard: false,
      relationMode: false,
      distance: false,
      mask: true,
      predicate: false,
      field: true,
      joinField: true,
      crs: false,
    });
    expect(getDuckDbSpatialOperationDefinition('dissolve').controls).toEqual({
      tolerance: false,
      geographicGuard: false,
      relationMode: false,
      distance: false,
      mask: false,
      predicate: false,
      field: true,
      joinField: false,
      crs: false,
    });
    expect(getDuckDbSpatialOperationDefinition('reproject').controls).toEqual({
      tolerance: false,
      geographicGuard: false,
      relationMode: false,
      distance: false,
      mask: false,
      predicate: false,
      field: false,
      joinField: false,
      crs: true,
    });
  });
  it.each(maskPages)('%s exposes mask controls without relation extras', async (id) => {
    const html = await readFile(resolve(`packages/examples/examples/${id}/index.html`), 'utf8');
    const page = new DOMParser().parseFromString(html, 'text/html');
    expect(page.querySelector('#mask-file')).not.toBeNull();
    expect(page.querySelector('#mask-layer')).not.toBeNull();
    for (const selector of ['#relation-mode', '#distance', '#tolerance', '#predicate', '#field']) {
      expect(page.querySelector(selector)).toBeNull();
    }
  });
  it.each(predicatePages)('%s exposes mask and predicate controls', async (id) => {
    const html = await readFile(resolve(`packages/examples/examples/${id}/index.html`), 'utf8');
    const page = new DOMParser().parseFromString(html, 'text/html');
    expect(page.querySelector('#mask-layer')).not.toBeNull();
    expect(
      Array.from(
        page.querySelectorAll<HTMLOptionElement>('#predicate option'),
        ({ value }) => value,
      ),
    ).toEqual([
      'intersects',
      'contains',
      'within',
      'touches',
      'disjoint',
      'overlaps',
      'equals',
      'crosses',
      'covers',
      'coveredBy',
      'containsProperly',
    ]);
  });
  it.each(fieldPages)('%s exposes a group field without mask controls', async (id) => {
    const html = await readFile(resolve(`packages/examples/examples/${id}/index.html`), 'utf8');
    const page = new DOMParser().parseFromString(html, 'text/html');
    expect(page.querySelector('#field')).not.toBeNull();
    expect(page.querySelector('#mask-layer')).toBeNull();
  });
  it.each(joinKeyPages)('%s exposes both join key fields and mask controls', async (id) => {
    const html = await readFile(resolve(`packages/examples/examples/${id}/index.html`), 'utf8');
    const page = new DOMParser().parseFromString(html, 'text/html');
    expect(page.querySelector('#mask-layer')).not.toBeNull();
    expect(page.querySelector('#field')).not.toBeNull();
    expect(page.querySelector('#join-field')).not.toBeNull();
  });
  it.each(densifyPage)('%s exposes a segment length without the geographic guard', async (id) => {
    const html = await readFile(resolve(`packages/examples/examples/${id}/index.html`), 'utf8');
    const page = new DOMParser().parseFromString(html, 'text/html');
    expect(page.querySelector('#tolerance')).not.toBeNull();
    expect(page.querySelector('#allow-geographic')).toBeNull();
  });
  it.each(crsPages)('%s exposes a labelled target CRS input', async (id) => {
    const html = await readFile(resolve(`packages/examples/examples/${id}/index.html`), 'utf8');
    const page = new DOMParser().parseFromString(html, 'text/html');
    expect(page.querySelector('#crs')).not.toBeNull();
    expect(page.querySelector('label[for="crs"]')).not.toBeNull();
    expect(page.querySelector('#mask-layer')).toBeNull();
  });

  it.each(duckDbSpatialOperationDefinitions)(
    '$operation maps to the registered tool with compatible parameters',
    (definition) => {
      const request = spatialRequest(definition, {
        mode: 'attribute',
        distance: 30,
        field: 'key',
        joinField: 'other',
        predicate: 'intersects',
        crs: 'EPSG:3857',
        tolerance: 1,
      });
      const tool = duckDbToolbox.require(request.tool);
      expect(tool.inputs).toHaveLength(definition.controls.mask ? 2 : 1);
      expect(
        Object.keys(request.params ?? {}).every((key) =>
          tool.parameters.some((param) => param.name === key),
        ),
      ).toBe(true);
      for (const p of tool.parameters)
        if (p.required) expect(request.params?.[p.name]).toBeDefined();
      if (definition.controls.relationMode || definition.operation === 'distance')
        expect(request.params?.predicate).toBe(definition.operation);
      else expect(request.tool).toBe(definition.operation);
    },
  );
});
