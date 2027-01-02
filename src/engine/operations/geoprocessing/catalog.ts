import type { DataAdapters } from '../../../domain/data/adapters';
import { EmapError } from '../../../shared/emap-error';
import type { VectorDataset, GeometryType, DataLayer } from '../../../domain/data/dataset';
import { createCRSService, type CRS } from '../../../domain/geo/crs/crs';
import { stageGeoJSON } from '../../data/geojson';
import { buildVectorDataset } from '../../data/vector';

export type GeometryOptions = Readonly<Record<string, unknown>>;

export type GeometryLoader = () => Promise<{
  processGeometry(
    input: VectorDataset,
    command: string,
    options: GeometryOptions,
    signal?: AbortSignal,
  ): Promise<{ geometryType: GeometryType; features: unknown[] }>;
}>;

export interface GeometryOperation {
  readonly id: string;
  readonly version: 1;
  readonly title: string;
  readonly schema: Readonly<Record<string, unknown>>;
  validate(value: unknown): GeometryOptions;
  check(layer: DataLayer, crs: CRS | undefined, options: GeometryOptions, mask?: DataLayer): void;
  execute(
    dataset: VectorDataset,
    layerId: string,
    options: GeometryOptions,
    signal?: AbortSignal,
  ): Promise<VectorDataset>;
}

type Field = Readonly<Record<string, unknown>>;

function invalid(path: string, message: string): never {
  throw new EmapError('INVALID_INPUT', message, { path });
}

const positive = { type: 'number', exclusiveMinimum: 0 };
const flag = { type: 'boolean' };
const masks = {
  maskLayerId: { type: 'string' },
  bbox: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 },
};
const thresholds = {
  percentage: { type: 'number', minimum: 0, maximum: 100 },
  interval: positive,
  resolution: { type: 'string', pattern: '^[1-9][0-9]*x[1-9][0-9]*$' },
};
const pair = { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 };
const paths = ['polyline', 'polygon'] as const;
const spatial = ['point', ...paths] as const;

function operation(
  adapters: DataAdapters,
  load: GeometryLoader,
  command: string,
  title: string,
  geometry: readonly GeometryType[],
  properties: Record<string, Field> = {},
  required: string[] = [],
  exclusive: string[] = [],
): GeometryOperation {
  const schema = {
    type: 'object',
    additionalProperties: false,
    properties,
    required,
    ...(command === 'affine'
      ? { anyOf: ['shift', 'rotate', 'scale'].map((key) => ({ required: [key] })) }
      : {}),
    ...(exclusive.length ? { oneOf: exclusive.map((key) => ({ required: [key] })) } : {}),
  };
  const id = 'geometry.' + command;
  const validate = (input: unknown) => {
    if (input === undefined) input = {};
    if (!input || typeof input !== 'object' || Array.isArray(input))
      invalid('options', 'Expected an options object');
    const options = input as Record<string, unknown>;
    for (const key of Object.keys(options)) {
      if (!Object.hasOwn(properties, key)) invalid(key, 'Unsupported option ' + key);
      const field = properties[key];
      const value = options[key];
      if (field.type === 'number') {
        if (
          typeof value !== 'number' ||
          !Number.isFinite(value) ||
          (typeof field.minimum === 'number' && value < field.minimum) ||
          (typeof field.maximum === 'number' && value > field.maximum) ||
          (typeof field.exclusiveMinimum === 'number' && value <= field.exclusiveMinimum)
        )
          invalid(key, 'Invalid numeric value for ' + key);
      } else if (key === 'anchor' || key === 'shift') {
        if (
          !Array.isArray(value) ||
          value.length !== 2 ||
          !Number.isFinite(value[0]) ||
          !Number.isFinite(value[1])
        )
          invalid(key, 'Expected two finite coordinates');
      } else if (key === 'fields') {
        if (
          !Array.isArray(value) ||
          !value.length ||
          value.length > 256 ||
          value.length !== new Set(value).size ||
          value.some(
            (name) =>
              typeof name !== 'string' ||
              !name.trim() ||
              ['constructor', 'prototype', '__proto__'].includes(name) ||
              /[*,=\u0000-\u001f]/.test(name),
          )
        )
          invalid(key, 'Expected a list of distinct literal attribute names');
      } else if (key === 'bbox') {
        if (
          !Array.isArray(value) ||
          value.length !== 4 ||
          !Array.from(value).every(Number.isFinite) ||
          value[0] >= value[2] ||
          value[1] >= value[3]
        )
          invalid(key, 'Expected non-empty ordered finite bounds');
      } else if (
        typeof value !== field.type ||
        value === '' ||
        (Array.isArray(field.enum) && !field.enum.includes(value)) ||
        (typeof field.pattern === 'string' && !new RegExp(field.pattern).test(String(value)))
      )
        invalid(key, 'Invalid value for ' + key);
    }
    if (command === 'affine') {
      if (options.scale === 0) invalid('scale', 'Cannot collapse a shape to zero scale');
      if (
        (options.rotate === undefined || Number(options.rotate) % 360 === 0) &&
        (options.scale === undefined || options.scale === 1) &&
        (!Array.isArray(options.shift) || options.shift.every((n) => n === 0))
      )
        invalid('shift', 'Expected a nonidentity transform');
    }
    if (
      command === 'filter-islands' &&
      options.minVertices !== undefined &&
      !Number.isSafeInteger(options.minVertices)
    )
      invalid('minVertices', 'Expected a positive integer');
    if (command === 'mosaic' && options.noSnap && options.snapInterval !== undefined)
      invalid('snapInterval', 'An explicit snap distance conflicts with noSnap');
    for (const key of required) if (options[key] === undefined) invalid(key, 'Missing ' + key);
    if (exclusive.length && exclusive.filter((key) => options[key] !== undefined).length !== 1)
      invalid(exclusive[0], 'Expected exactly one of ' + exclusive.join(', '));
    return structuredClone(options);
  };
  function check(
    layer: DataLayer,
    crs: CRS | undefined,
    options: GeometryOptions,
    mask?: DataLayer,
  ) {
    if (!geometry.includes(layer.geometry_type) || layer.layout !== 'XY')
      invalid('input', 'Unsupported input geometry or layout');
    if (
      options.maskLayerId !== undefined &&
      (!mask || mask.id === layer.id || mask.geometry_type !== 'polygon' || mask.layout !== 'XY')
    )
      invalid('maskLayerId', 'Expected a distinct polygon layer in the same dataset');
    if (
      options.field &&
      !layer.fields?.some((field) => field.name === options.field) &&
      !layer.data?.getFields().includes(String(options.field))
    )
      invalid('field', 'Unknown aggregation field');
    if (command === 'divide' && mask) {
      const available = new Set([
        ...(mask.fields ?? []).map((f) => f.name),
        ...(mask.data?.getFields() ?? []),
      ]);
      const target = new Set([
        ...(layer.fields ?? []).map((f) => f.name),
        ...(layer.data?.getFields() ?? []),
      ]);
      const names: readonly unknown[] = Array.isArray(options.fields)
        ? options.fields
        : [...available];
      for (const name of names) {
        if (
          typeof name !== 'string' ||
          ['constructor', 'prototype', '__proto__', '*'].includes(name)
        )
          invalid('fields', 'Unsupported mask attribute');
        if (!available.has(name)) invalid('fields', 'Missing mask attribute ' + name);
        if (!options.force && target.has(name))
          invalid('fields', 'Specify force to overwrite ' + name);
      }
    }
    if (options.minArea !== undefined || command === 'buffer') {
      if (!crs || crs.type === 'unknown')
        throw new EmapError('CRS_REQUIRED', 'A measurement needs a known projected CRS');
      const service = createCRSService();
      if (!service.isProjected(crs))
        throw new EmapError('UNSUPPORTED_CRS', 'Measurements require projected coordinates');
      if (
        options.units === 'meters' &&
        !['m', 'meter', 'metre'].includes(service.getUnit(crs) ?? '')
      )
        throw new EmapError('UNSUPPORTED_CRS', 'Use meter-based projected coordinates for meters');
    }
  }
  return {
    id,
    version: 1,
    title,
    schema,
    validate,
    check,
    async execute(dataset, layerId, raw, signal) {
      signal?.throwIfAborted();
      const options = validate(raw);
      const lookup = new Map(dataset.layers.map((native) => [native.id, native]));
      const layer = lookup.get(layerId);
      if (!layer) throw new EmapError('TARGET_OUT_OF_SCOPE', 'Unknown input layer');
      const mask =
        typeof options.maskLayerId === 'string' ? lookup.get(options.maskLayerId) : undefined;
      check(layer, dataset.info.crs, options, mask);
      const worker = await load();
      signal?.throwIfAborted();
      const output = await worker.processGeometry(
        { ...dataset, layers: mask ? [layer, mask] : [layer] },
        command,
        options,
        signal,
      );
      signal?.throwIfAborted();
      const sourceId = dataset.id + '/' + command + '/' + crypto.randomUUID();
      const staged = stageGeoJSON(
        { type: 'FeatureCollection', features: output.features },
        {
          sourceId,
          adapters,
          layerId: layer.id + '/' + command,
          name: title,
          geometryType: output.geometryType,
          fields:
            command === 'affine' || command.startsWith('filter-')
              ? structuredClone(layer.fields)
              : undefined,
          featureIds: command === 'simplify' || command === 'affine' ? layer.featureIds : undefined,
          crs: dataset.info.crs,
          metadata: { inputDataset: dataset.id, inputLayer: layerId, operation: id, version: 1 },
        },
      );
      return buildVectorDataset({
        id: sourceId,
        name: title,
        info: structuredClone(dataset.info),
        staged: [staged],
        adapters,
        signal,
      });
    },
  };
}

export function createGeometryOperations(
  load: GeometryLoader,
  adapters: DataAdapters,
): readonly GeometryOperation[] {
  return [
    operation(
      adapters,
      load,
      'simplify',
      'Simplify shared topology',
      paths,
      {
        ...thresholds,
        keepShapes: flag,
        method: { type: 'string', enum: ['dp', 'weighted', 'visvalingam'] },
      },
      [],
      Object.keys(thresholds),
    ),
    operation(
      adapters,
      load,
      'clip',
      'Clip to polygon or extent',
      spatial,
      masks,
      [],
      Object.keys(masks),
    ),
    operation(
      adapters,
      load,
      'erase',
      'Erase polygon or extent',
      spatial,
      masks,
      [],
      Object.keys(masks),
    ),
    operation(
      adapters,
      load,
      'buffer',
      'Buffer features',
      spatial,
      { distance: positive, units: { type: 'string', enum: ['dataset', 'meters'] } },
      ['distance', 'units'],
    ),
    operation(adapters, load, 'dissolve', 'Dissolve by attribute', spatial, {
      field: { type: 'string' },
      multipart: flag,
    }),
    operation(adapters, load, 'mosaic', 'Build a polygon mosaic', ['polygon'], {
      maskLayerId: masks.maskLayerId,
      snapInterval: positive,
      noSnap: flag,
    }),
    operation(
      adapters,
      load,
      'union',
      'Overlay two polygon layers',
      ['polygon'],
      { maskLayerId: masks.maskLayerId },
      ['maskLayerId'],
    ),
    operation(
      adapters,
      load,
      'filter-islands',
      'Remove small isolated polygon rings',
      ['polygon'],
      {
        minArea: positive,
        minVertices: { type: 'number', minimum: 1, multipleOf: 1 },
        removeEmpty: flag,
      },
      [],
      ['minArea', 'minVertices'],
    ),
    operation(
      adapters,
      load,
      'filter-slivers',
      'Remove small or narrow polygon rings',
      ['polygon'],
      { minArea: positive, weighted: flag, removeEmpty: flag },
      ['minArea'],
    ),
    operation(
      adapters,
      load,
      'filter-bounds',
      'Retain parts intersecting an extent',
      spatial,
      { bbox: masks.bbox },
      ['bbox'],
    ),
    operation(adapters, load, 'affine', 'Transform coordinates about an anchor', spatial, {
      shift: pair,
      anchor: pair,
      rotate: { type: 'number' },
      scale: { type: 'number', not: { const: 0 } },
    }),
    operation(adapters, load, 'intersections', 'Locate segment crossings', paths, {
      tolerance: positive,
    }),
    operation(
      adapters,
      load,
      'divide',
      'Split paths by polygon boundaries',
      ['polyline'],
      {
        maskLayerId: masks.maskLayerId,
        fields: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 256,
          uniqueItems: true,
        },
        force: flag,
      },
      ['maskLayerId'],
    ),
    operation(adapters, load, 'clean', 'Repair geometry', paths),
    operation(adapters, load, 'explode', 'Explode multipart features', spatial),
    operation(adapters, load, 'lines', 'Extract polygon boundaries', ['polygon']),
    operation(adapters, load, 'innerlines', 'Extract internal boundaries', ['polygon']),
    operation(
      adapters,
      load,
      'points',
      'Extract points',
      paths,
      {
        mode: { type: 'string', enum: ['vertices', 'endpoints', 'centroid', 'inner', 'midpoints'] },
      },
      ['mode'],
    ),
    operation(adapters, load, 'polygons', 'Build polygons from linework', ['polyline']),
    operation(adapters, load, 'snap', 'Snap nearby vertices', paths, { interval: positive }, [
      'interval',
    ]),
  ];
}
