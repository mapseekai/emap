/** Runtime constants are also usable by plain JavaScript callers. */
export const CRSType = {
  EPSG: 'epsg',
  WKT1: 'wkt1',
  WKT2: 'wkt2',
  ESRI_WKT: 'esri-wkt',
  PROJ4: 'proj4',
  PROJJSON: 'projjson',
  UNKNOWN: 'unknown',
} as const;
/** Discriminates serialized definitions and explicit unknown. */
export type CRSType = (typeof CRSType)[keyof typeof CRSType];
/** A single authoritative definition; file aliases are only display metadata. */
export type CRS =
  | { type: 'epsg'; coordinateSystem: `EPSG:${number}`; aliases?: string[] }
  | { type: 'wkt1' | 'wkt2' | 'esri-wkt' | 'proj4'; coordinateSystem: string; aliases?: string[] }
  | { type: 'projjson'; coordinateSystem: Record<string, unknown>; aliases?: string[] }
  | { type: 'unknown'; coordinateSystem: null; aliases?: never };

/** Scoped CRS registry and lossless definition operations. */
export interface CRSService {
  parse(input: unknown): CRS;
  resolve(alias: string): CRS | undefined;
  register(crs: CRS): () => void;
  equals(a: CRS, b: CRS): boolean;
  isGeographic(crs: CRS): boolean;
  isProjected(crs: CRS): boolean;
  getUnit(crs: CRS): string | undefined;
  convert(crs: CRS, target: Exclude<CRSType, 'unknown'>): CRS;
}

export class CRSError extends Error {
  constructor(
    readonly code:
      | 'INVALID_CRS'
      | 'CRS_ALIAS_CONFLICT'
      | 'LOSSY_CONVERSION'
      | 'UNSUPPORTED_CRS'
      | 'UNKNOWN_CRS'
      | 'CRS_MISMATCH',
    message: string,
  ) {
    super(message);
    this.name = 'CRSError';
  }
}

/** Built-in definitions are copied into each service scope. */
export const CRSDefinitions = {
  WGS84: { type: 'epsg', coordinateSystem: 'EPSG:4326', aliases: ['WGS84', 'WGS 84'] },
  CGCS2000: {
    type: 'epsg',
    coordinateSystem: 'EPSG:4490',
    aliases: ['CGCS2000', '2000国家大地坐标系'],
  },
  WebMercator: {
    type: 'epsg',
    coordinateSystem: 'EPSG:3857',
    aliases: ['WebMercator', 'Web Mercator', 'EPSG:900913', 'ESRI:102100'],
  },
} satisfies Record<string, CRS>;

function geographicJSON(longitudeFirst: boolean): Record<string, unknown> {
  const latitude = {
    name: 'Geodetic latitude',
    abbreviation: 'Lat',
    direction: 'north',
    unit: 'degree',
  };
  const longitude = {
    name: 'Geodetic longitude',
    abbreviation: 'Lon',
    direction: 'east',
    unit: 'degree',
  };
  return {
    type: 'GeographicCRS',
    name: longitudeFirst ? 'WGS 84 (CRS84)' : 'WGS 84',
    datum: {
      type: 'GeodeticReferenceFrame',
      name: 'World Geodetic System 1984',
      ellipsoid: { name: 'WGS 84', semi_major_axis: 6378137, inverse_flattening: 298.257223563 },
    },
    coordinate_system: {
      subtype: 'ellipsoidal',
      axis: longitudeFirst ? [longitude, latitude] : [latitude, longitude],
    },
    id: longitudeFirst ? { authority: 'OGC', code: 'CRS84' } : { authority: 'EPSG', code: 4326 },
  };
}

function invalid(message: string): never {
  throw new CRSError('INVALID_CRS', message);
}
function object(input: unknown): input is Record<string, unknown> {
  return input !== null && typeof input === 'object' && !Array.isArray(input);
}
function normalize(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function authority(value: string): CRS | undefined {
  const code =
    /^(?:EPSG\s*:\s*|urn:ogc:def:crs:EPSG:(?:[^:]*:)?|https?:\/\/www\.opengis\.net\/def\/crs\/EPSG\/[^/]+\/)?([1-9]\d*)\/?$/i.exec(
      value,
    )?.[1];
  if (code) {
    if (!Number.isSafeInteger(Number(code))) invalid('Invalid EPSG code');
    return { type: 'epsg', coordinateSystem: `EPSG:${Number(code)}` };
  }
  if (
    /^(?:OGC:|urn:ogc:def:crs:OGC:(?:[^:]*:)?|https?:\/\/www\.opengis\.net\/def\/crs\/OGC\/[^/]+\/)CRS84\/?$/i.test(
      value,
    )
  )
    return { type: 'projjson', coordinateSystem: geographicJSON(true) };
  return undefined;
}

function checkWKT(value: string): 'wkt1' | 'wkt2' | 'esri-wkt' {
  const root = /^([A-Z_]+)\s*\[\s*"[^"]+"\s*,/i.exec(value)?.[1]?.toUpperCase();
  if (!root) invalid('Invalid WKT root');
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === '"') quoted = !quoted;
    if (quoted) continue;
    if (char === '[') depth++;
    if (char === ']' && (--depth < 0 || (depth === 0 && i !== value.length - 1)))
      invalid('Unexpected WKT suffix');
  }
  if (depth !== 0 || quoted || !value.includes(',') || !value.includes('[', value.indexOf('[') + 1))
    invalid('Incomplete WKT');
  if (/^(GEOGCS|PROJCS|GEOCCS|LOCAL_CS|COMPD_CS|VERT_CS)$/.test(root)) {
    if (!/(DATUM|GEOGCS|VERT_DATUM|LOCAL_DATUM)\s*\[/i.test(value)) invalid('Missing WKT datum');
    if (root === 'PROJCS' && !/PROJECTION\s*\[/i.test(value)) invalid('Missing WKT projection');
    return /\[\s*"(?:GCS_|D_|ESRI:)|AUTHORITY\s*\[\s*"ESRI"/i.test(value) ? 'esri-wkt' : 'wkt1';
  }
  if (
    /^(GEODCRS|GEOGCRS|GEOGRAPHICCRS|PROJCRS|PROJECTEDCRS|BOUNDCRS|COMPOUNDCRS|VERTCRS|ENGCRS|GEODETICCRS)$/.test(
      root,
    )
  )
    return 'wkt2';
  return invalid('Unsupported WKT root');
}

function checkJSON(input: Record<string, unknown>): CRS {
  const type = input.type;
  if (typeof input.name !== 'string' || !input.name.trim()) invalid('Missing PROJJSON name');
  if (type === 'ProjectedCRS') {
    if (!object(input.base_crs) || !object(input.conversion)) invalid('Invalid projected PROJJSON');
  } else if (
    type === 'GeographicCRS' ||
    type === 'GeodeticCRS' ||
    type === 'VerticalCRS' ||
    type === 'EngineeringCRS'
  ) {
    if (!object(input.datum) && !object(input.datum_ensemble)) invalid('Missing PROJJSON datum');
  } else if (type === 'CompoundCRS') {
    if (!Array.isArray(input.components) || input.components.length < 2)
      invalid('Invalid compound CRS');
  } else if (type === 'BoundCRS') {
    if (!object(input.source_crs) || !object(input.target_crs) || !object(input.transformation))
      invalid('Invalid bound CRS');
  } else invalid('Expected PROJJSON CRS');
  if (
    type !== 'CompoundCRS' &&
    type !== 'BoundCRS' &&
    (!object(input.coordinate_system) ||
      !Array.isArray(input.coordinate_system.axis) ||
      input.coordinate_system.axis.length === 0)
  )
    invalid('Missing coordinate system axes');
  const serialized = JSON.stringify(input, (_key, value: unknown) => {
    if (
      value === undefined ||
      typeof value === 'function' ||
      typeof value === 'symbol' ||
      typeof value === 'bigint' ||
      (typeof value === 'number' && !Number.isFinite(value))
    )
      invalid('Expected serializable PROJJSON');
    return value;
  });
  const definition: unknown = JSON.parse(serialized);
  if (!object(definition)) invalid('Invalid PROJJSON object');
  return { type: 'projjson', coordinateSystem: definition };
}

function definition(input: unknown, expected?: unknown): CRS {
  if (expected === 'unknown' && input === null) return { type: 'unknown', coordinateSystem: null };
  if (object(input)) return checkJSON(input);
  if (typeof input !== 'number' && typeof input !== 'string') invalid('Missing CRS definition');
  const value = String(input).trim();
  const code = authority(value);
  if (code) return code;
  if (value.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      invalid('Invalid PROJJSON text');
    }
    if (!object(parsed)) invalid('Expected PROJJSON object');
    return checkJSON(parsed);
  }
  if (value.startsWith('+')) {
    if (
      !/(?:^|\s)\+proj=[\w]+(?:\s|$)/i.test(value) ||
      /(?:^|\s)\+(?:proj=pipeline|step)(?:\s|$)/i.test(value)
    )
      invalid('Expected a PROJ CRS definition');
    return { type: 'proj4', coordinateSystem: value };
  }
  const type = checkWKT(value);
  if (expected === 'esri-wkt' && type === 'wkt1')
    return { type: expected, coordinateSystem: value };
  return { type, coordinateSystem: value };
}

function canonicalJSON(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map((entry) => canonicalJSON(entry)).join(',') + ']';
  if (object(value))
    return (
      '{' +
      Object.keys(value)
        .sort()
        .map((key) => JSON.stringify(key) + '=' + canonicalJSON(value[key]))
        .join(',') +
      '}'
    );
  return JSON.stringify(value);
}

const wgs84JSON = canonicalJSON(geographicJSON(false));

export function crsKey(crs: CRS): string {
  if (crs.type !== 'projjson') return crs.type + ':' + crs.coordinateSystem;
  const key = canonicalJSON(crs.coordinateSystem);
  return key === wgs84JSON ? 'epsg:EPSG:4326' : 'projjson:' + key;
}

/** Unknowns can never authorize a skipped transform. */
export function equalsCRS(a: CRS, b: CRS): boolean {
  return a.type !== 'unknown' && b.type !== 'unknown' && crsKey(a) === crsKey(b);
}

/** For matching declarations, retain the full definition over an authority shorthand. */
export function preferDefinition(first: CRS, second: CRS): CRS {
  if (first.type === 'epsg' && second.type === 'projjson') return second;
  if (first.type === second.type && !first.aliases && second.aliases) return second;
  return first;
}

function classification(crs: CRS): 'geographic' | 'projected' | undefined {
  switch (crs.type) {
    case 'epsg': {
      const code = Number(crs.coordinateSystem.slice(5));
      if (code === 4326 || code === 4490 || code === 4269 || code === 4979) return 'geographic';
      if (code === 3857 || (code >= 32601 && code <= 32660) || (code >= 32701 && code <= 32760))
        return 'projected';
      break;
    }
    case 'projjson':
      if (crs.coordinateSystem.type === 'ProjectedCRS') return 'projected';
      if (crs.coordinateSystem.type === 'GeographicCRS') return 'geographic';
      break;
    case 'proj4':
      return /\+proj=(?:longlat|latlong|lonlat|latlon)\b/.test(crs.coordinateSystem)
        ? 'geographic'
        : 'projected';
    case 'wkt1':
    case 'esri-wkt':
    case 'wkt2':
      if (/^PROJ/i.test(crs.coordinateSystem)) return 'projected';
      if (/^GEOG/i.test(crs.coordinateSystem)) return 'geographic';
      break;
    case 'unknown':
      return undefined;
    default:
      break;
  }
  throw new CRSError('UNSUPPORTED_CRS', 'CRS classification requires an external catalog');
}

function unit(crs: CRS): string | undefined {
  if (crs.type === 'unknown') return undefined;
  if (crs.type === 'projjson') {
    const system = crs.coordinateSystem.coordinate_system;
    if (object(system) && Array.isArray(system.axis) && object(system.axis[0])) {
      const unit = system.axis[0].unit;
      if (typeof unit === 'string') return unit;
      if (object(unit) && typeof unit.name === 'string') return unit.name;
    }
    return undefined;
  }
  if (crs.type === 'epsg') return classification(crs) === 'geographic' ? 'degree' : 'metre';
  if (crs.type === 'proj4')
    return (
      /\+units=(\S+)/.exec(crs.coordinateSystem)?.[1] ??
      (classification(crs) === 'geographic' ? 'degree' : undefined)
    );
  const matches = [
    ...crs.coordinateSystem.matchAll(/(?:ANGLEUNIT|LENGTHUNIT|UNIT)\s*\[\s*"([^"]+)"/gi),
  ];
  return matches.at(-1)?.[1];
}

function convert(crs: CRS, target: Exclude<CRSType, 'unknown'>): CRS {
  if (crs.type === target) return structuredClone(crs);
  if (target === 'projjson' && crs.type === 'epsg' && crs.coordinateSystem === 'EPSG:4326')
    return { type: 'projjson', coordinateSystem: geographicJSON(false) };
  if (target === 'epsg' && crs.type === 'projjson' && equalsCRS(crs, CRSDefinitions.WGS84))
    return { type: 'epsg', coordinateSystem: 'EPSG:4326' };
  throw new CRSError('LOSSY_CONVERSION', 'Target cannot preserve the complete input definition');
}

/** Installs aliases only in this registry and returns a registration-specific disposer. */
export function createCRSService(): CRSService {
  const registry = new Map<string, Set<CRS>>();
  const resolve = (alias: string): CRS | undefined => {
    const value = alias.trim();
    const match = registry.get(normalize(value))?.values().next().value;
    return match ? structuredClone(match) : authority(value);
  };
  const parse = (input: unknown): CRS => {
    if (typeof input === 'string') {
      const resolved = resolve(input);
      if (resolved) return resolved;
    }
    if (!object(input) || (!('coordinateSystem' in input) && !('value' in input)))
      return definition(input);
    const result = definition(
      input.coordinateSystem === undefined ? input.value : input.coordinateSystem,
      input.type,
    );
    if (input.type !== undefined && result.type !== input.type)
      invalid('CRS representation mismatch');
    if (input.coordinateSystem !== undefined && input.value !== undefined) {
      const other = definition(input.value, input.type);
      if (!equalsCRS(result, other) && !(result.type === 'unknown' && other.type === 'unknown'))
        invalid('Conflicting CRS definitions');
    }
    if (input.aliases !== undefined) {
      if (
        result.type === 'unknown' ||
        !Array.isArray(input.aliases) ||
        !input.aliases.every((v: unknown) => typeof v === 'string' && v.trim())
      )
        invalid('Invalid CRS aliases');
      result.aliases = [...new Set<string>(input.aliases)];
    }
    return result;
  };
  const register = (input: CRS) => {
    const crs = parse(input);
    const names = (crs.aliases ?? []).map((value) => normalize(value));
    for (const name of names) {
      const existing = resolve(name);
      if (existing && !equalsCRS(existing, crs))
        throw new CRSError('CRS_ALIAS_CONFLICT', `Alias conflict: ${name}`);
    }
    for (const name of names) {
      let entries = registry.get(name);
      if (!entries) {
        entries = new Set();
        registry.set(name, entries);
      }
      entries.add(crs);
    }
    return () => {
      for (const name of names) {
        const entries = registry.get(name);
        entries?.delete(crs);
        if (!entries?.size) registry.delete(name);
      }
    };
  };
  for (const crs of Object.values(CRSDefinitions)) {
    const builtin: CRS = structuredClone(crs);
    for (const alias of crs.aliases) registry.set(normalize(alias), new Set([builtin]));
  }
  return {
    parse,
    resolve,
    register,
    equals: equalsCRS,
    isGeographic: (crs) => classification(crs) === 'geographic',
    isProjected: (crs) => classification(crs) === 'projected',
    getUnit: unit,
    convert,
  };
}

const defaults = createCRSService();

/** Parses without mutating a plugin's scoped alias registry. */
export function parseCRS(input: unknown): CRS {
  return defaults.parse(input);
}

export function parseCRSMetadata(info: Record<string, unknown>): CRS | undefined {
  let current: CRS | undefined;
  for (const key of ['crs', 'crs_string', 'prj', 'wkt1', 'wkt2', 'projjson']) {
    if (!Object.hasOwn(info, key) || info[key] === undefined) continue;
    const value = info[key];
    const crs: CRS = value === null ? { type: 'unknown', coordinateSystem: null } : parseCRS(value);
    if (
      current &&
      !equalsCRS(current, crs) &&
      !(current.type === 'unknown' && crs.type === 'unknown')
    )
      invalid('Conflicting storage CRS metadata');
    current = current ? preferDefinition(current, crs) : crs;
  }
  if (info.crs_unknown === true) {
    if (current && current.type !== 'unknown') invalid('Conflicting unknown storage CRS');
    return { type: 'unknown', coordinateSystem: null };
  }
  return current;
}
