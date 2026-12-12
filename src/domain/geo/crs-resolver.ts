import type { MapshaperDataset } from '../../shared/types/mapshaper-types';
import { EPSG_CODES_WITHOUT_PROJ4, EPSG_PROJ4_TABLE } from './epsg-proj4-data';
import { lookupEpsgTsv } from './epsg-table';

export const DEFAULT_CRS = 'EPSG:4326';

const EPSG_CODE_RE = /^(?:EPSG:)?(\d+)$/i;
const EPSG_URN_RE = /^urn:ogc:def:crs:epsg(?::[^:]*)?:(\d+)$/i;
const EPSG_HTTP_RE = /^https?:\/\/[^/\s?#]+\/(?:[^/\s?#]+\/)*epsg\/(?:[^/\s?#]+\/)?(\d+)\/?$/i;
const OGC_CRS84_URN_RE = /^urn:ogc:def:crs:ogc(?::[^:]*)?:crs84$/i;
const OGC_CRS84_HTTP_RE = /^https?:\/\/[^/\s?#]+\/(?:[^/\s?#]+\/)*ogc\/(?:[^/\s?#]+\/)?crs84\/?$/i;
const WEB_MERCATOR_CODES = new Set(['3857', '900913', '102100']);
const WKT1_CRS_RE = /^(?:GEOGCS|PROJCS|GEOCCS|LOCAL_CS|COMPD_CS|VERT_CS)\s*\[/i;
const WKT2_CRS_RE =
  /^(?:GEODCRS|GEOGCRS|GEOGRAPHICCRS|PROJCRS|PROJECTEDCRS|BOUNDCRS|COMPOUNDCRS|VERTCRS|ENGCRS)\s*\[/i;

/** Assign a CRS label, record an explicit unknown (null), or remove the label (undefined). */
export function setDatasetCrsMetadata(
  dataset: MapshaperDataset | undefined,
  crs: string | null | undefined,
): void {
  if (!dataset) return;
  dataset.info ??= {};
  delete dataset.info.prj;
  delete dataset.info.wkt1;
  if (crs === null) {
    delete dataset.info.crs;
    delete dataset.info.crs_string;
    dataset.info.crs_unknown = true;
    return;
  }
  delete dataset.info.crs_unknown;
  if (crs) {
    dataset.info.crs_string = crs;
  } else {
    delete dataset.info.crs_string;
  }
}

export class EpsgProjectionError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'EpsgProjectionError';
  }
}

function parseEpsgCode(crs: string): string | null {
  const trimmed = crs.trim();
  const match = trimmed.match(EPSG_CODE_RE);
  if (match) return match[1];

  const urnMatch = trimmed.match(EPSG_URN_RE);
  if (urnMatch) return urnMatch[1];

  const httpMatch = trimmed.match(EPSG_HTTP_RE);
  return httpMatch ? httpMatch[1] : null;
}
export function isWebMercatorCrs(crs: string): boolean {
  const trimmed = crs.trim().toLowerCase();
  if (trimmed === 'webmercator') return true;
  const code = parseEpsgCode(trimmed);
  return code !== null && WEB_MERCATOR_CODES.has(code);
}

function formatEpsgCode(code: string): string {
  return `EPSG:${code}`;
}

function isLongLatProj4(proj4: string): boolean {
  return /(?:^|\s)\+proj=(?:longlat|latlong)(?:\s|$)/i.test(proj4);
}

function isGeographicEpsgCode(code: string): boolean {
  if (code === '4326') return true;
  const proj4 = lookupEpsgTsv(EPSG_PROJ4_TABLE, code);
  return proj4 ? isLongLatProj4(proj4) : false;
}

function isWktCrsDefinition(wkt: string): boolean {
  return WKT1_CRS_RE.test(wkt) || WKT2_CRS_RE.test(wkt);
}

function detectTopLevelWktGeographic(wkt: string): boolean | null {
  const trimmed = wkt.trim();
  if (/^(?:GEOGCS|GEODCRS|GEOGCRS|GEOGRAPHICCRS)\s*\[/i.test(trimmed)) return true;
  if (/^(?:PROJCS|PROJCRS|PROJECTEDCRS)\s*\[/i.test(trimmed)) return false;
  return null;
}

function topLevelWktAuthority(wkt: string): readonly [string, string] | null {
  let depth = 0;
  let quoted = false;
  let authority: readonly [string, string] | null = null;

  for (let i = 0; i < wkt.length; i += 1) {
    const char = wkt[i];
    if (quoted) {
      if (char === '"') {
        if (wkt[i + 1] === '"') i += 1;
        else quoted = false;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
      continue;
    }
    if (char === '[') {
      depth += 1;
      continue;
    }
    if (char === ']') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 1) continue;

    const match = /^(?:AUTHORITY|ID)\s*\[\s*"([^"]+)"\s*,\s*(?:"([^"]+)"|([A-Za-z0-9_.:-]+))/i.exec(
      wkt.slice(i),
    );
    if (match) authority = [match[1], match[2] ?? match[3]];
  }

  return authority;
}

function canonicalWktAuthority(wkt: string): string | null {
  const authority = topLevelWktAuthority(wkt);
  if (!authority) return null;
  const [name, code] = authority;
  if (name.toUpperCase() === 'EPSG' && /^\d+$/.test(code)) return `EPSG:${code}`;
  if (name.toUpperCase() === 'OGC' && code.toUpperCase() === 'CRS84') return 'EPSG:4326';
  return null;
}

export interface ResolvedProjectCrs {
  readonly definition: string;
  readonly signature: string;
}

/** Native conversion and signature operations used for CRS definitions. */
interface CrsCodec {
  proj4FromWkt1(wkt: string): string | null;
  proj4FromWkt2(wkt: string): string | null;
  wkt1FromProj4(definition: string): string;
  resolveCrsSignature(definition: string): string;
  crsEqual(left: string, right: string): boolean;
}

/** Bind CRS resolution to a projection codec. */
export function createCrsResolver(codec: CrsCodec) {
  function resolveDatasetCRS(dataset: MapshaperDataset | undefined): string {
    return (
      resolveDatasetCRSMetadata(dataset) ?? (dataset?.info?.crs_unknown ? 'unknown' : DEFAULT_CRS)
    );
  }

  function resolveDatasetCRSMetadata(dataset: MapshaperDataset | undefined): string | undefined {
    if (!dataset) return undefined;
    const info = dataset.info;
    if (!info) return undefined;

    if (info.crs_string) return normalizeCrsString(info.crs_string);
    if (info.crs_unknown) return undefined;

    if (info.prj) {
      const fromPrj = inferFromPrj(info.prj);
      if (fromPrj) return fromPrj;
    }

    if (info.wkt1) {
      const fromWkt1 = inferFromPrj(info.wkt1);
      if (fromWkt1) return fromWkt1;
    }

    // Keep an explicit definition when its dialect has no supported conversion.
    // Source admission can then report the unsupported CRS without assuming WGS84.
    const explicitWkt = [info.prj, info.wkt1].find(
      (value) => value && isWktCrsDefinition(value.trim()),
    );
    if (explicitWkt) return explicitWkt;

    if (info.crs) {
      if (info.crs.is_latlong) return 'EPSG:4326';
      if (info.crs.projName === 'merc' && info.crs.a === 6378137) return 'EPSG:3857';
    }

    return undefined;
  }

  function normalizeCrsString(str: string): string {
    const trimmed = str.trim();

    if (isWktCrsDefinition(trimmed)) {
      return inferFromPrj(trimmed) ?? str;
    }

    const epsgCode = parseEpsgCode(trimmed);
    if (epsgCode) return formatEpsgCode(epsgCode);
    const lower = trimmed.toLowerCase();
    if (
      lower === 'wgs84' ||
      lower === 'ogc:crs84' ||
      lower === 'crs84' ||
      OGC_CRS84_URN_RE.test(trimmed) ||
      OGC_CRS84_HTTP_RE.test(trimmed)
    ) {
      return 'EPSG:4326';
    }
    if (lower === 'webmercator') return 'EPSG:3857';
    return str;
  }

  /**
   * Translate user-facing / canonical CRS labels into the aliases mapshaper's
   * browser bundle can project without trying to read EPSG init files.
   */
  function normalizeProjectCrs(crs: string): string {
    const normalized = normalizeCrsString(crs.trim());
    const lower = normalized.toLowerCase();
    if (lower === 'epsg:3857' || lower === 'epsg:900913' || lower === 'epsg:102100') {
      return 'webmercator';
    }
    if (lower === 'epsg:4326') {
      return 'wgs84';
    }
    return normalized;
  }

  function normalizeProjectCrsMetadata(crs: string): string | undefined {
    const trimmed = crs.trim();
    if (!trimmed) return undefined;

    const code = parseEpsgCode(trimmed);
    if (code) return formatEpsgCode(code);

    const lower = trimmed.toLowerCase();
    if (lower === 'wgs84' || lower === 'ogc:crs84' || lower === 'crs84') return 'EPSG:4326';
    if (lower === 'webmercator') return 'EPSG:3857';

    return normalizeCrsString(trimmed);
  }

  function isGeographicCrsString(crs: string | undefined): boolean {
    if (!crs) return false;

    const trimmed = crs.trim();
    const lower = trimmed.toLowerCase();
    if (lower === 'wgs84' || lower === 'ogc:crs84' || lower === 'crs84') return true;

    const wktType = detectTopLevelWktGeographic(trimmed);
    if (wktType !== null) return wktType;

    const code = parseEpsgCode(trimmed);
    if (code) return isGeographicEpsgCode(code);

    const inferred = inferFromPrj(trimmed);
    if (inferred) return isGeographicCrsString(inferred);

    return isLongLatProj4(trimmed);
  }

  function isGeographicCrs(dataset: MapshaperDataset | undefined): boolean {
    const info = dataset?.info;
    if (!info) return false;

    if (isGeographicCrsString(info.crs_string)) return true;
    if (isGeographicCrsString(info.prj)) return true;
    if (isGeographicCrsString(info.wkt1)) return true;

    return info.crs?.is_latlong === true;
  }

  function resolveLocalProjectCrs(crs: string): string {
    const normalized = normalizeCrsString(crs.trim());
    const code = parseEpsgCode(normalized);
    if (!code) return normalizeProjectCrs(normalized);

    if (code === '4326') return 'wgs84';
    if (WEB_MERCATOR_CODES.has(code)) return 'webmercator';

    const proj4 = lookupEpsgTsv(EPSG_PROJ4_TABLE, code);
    if (proj4) return proj4;

    if (!EPSG_CODES_WITHOUT_PROJ4.includes(`|${code}|`)) {
      throw new EpsgProjectionError(
        `Unsupported EPSG code: ${formatEpsgCode(code)}`,
        formatEpsgCode(code),
      );
    }
    throw new EpsgProjectionError(
      `${formatEpsgCode(code)} does not include a Proj.4 definition`,
      formatEpsgCode(code),
    );
  }

  async function resolveProjectCrs(crs: string): Promise<string> {
    return resolveLocalProjectCrs(crs);
  }

  function projectCrsEqual(left: string, right: string): boolean {
    return codec.crsEqual(resolveLocalProjectCrs(left), resolveLocalProjectCrs(right));
  }

  async function resolveProjectCrsDefinition(crs: string): Promise<ResolvedProjectCrs> {
    const definition = await resolveProjectCrs(crs);
    return {
      definition,
      signature: codec.resolveCrsSignature(definition),
    };
  }

  function proj4FromPrj(wkt: string): string | null {
    if (WKT2_CRS_RE.test(wkt)) return codec.proj4FromWkt2(wkt);
    if (WKT1_CRS_RE.test(wkt)) return codec.proj4FromWkt1(wkt);
    return null;
  }

  /** Resolve a Shapefile CRS and translate WKT2 to the WKT1 dialect Mapshaper imports. */
  function resolveShapefilePrj(wkt: string): { prj: string; signature: string } {
    const text = wkt.trim();
    const definition = proj4FromPrj(text);
    if (!definition) throw new Error('Cannot convert WKT to a supported CRS');
    const signature = codec.resolveCrsSignature(definition);
    if (!WKT2_CRS_RE.test(text)) return { prj: text, signature };

    const prj = codec.wkt1FromProj4(definition);
    const nativeDefinition = codec.proj4FromWkt1(prj);
    if (!nativeDefinition || codec.resolveCrsSignature(nativeDefinition) !== signature) {
      throw new Error('Cannot preserve the WKT2 CRS in a WKT1 sidecar');
    }

    const authority = canonicalWktAuthority(text);
    const code = authority && parseEpsgCode(authority);
    return {
      prj: code ? `${prj.slice(0, -1)},AUTHORITY["EPSG","${code}"]]` : prj,
      signature,
    };
  }

  function inferFromPrj(prj: string): string | null {
    const standaloneAuthority =
      /^\s*(?:AUTHORITY|ID)\s*\[\s*"EPSG"\s*,\s*(?:"(\d+)"|(\d+))\s*\]\s*$/i.exec(prj);
    if (standaloneAuthority) return `EPSG:${standaloneAuthority[1] ?? standaloneAuthority[2]}`;

    const authority = canonicalWktAuthority(prj);
    if (authority) return authority;

    if (
      /Mercator.*WGS.*84.*Pseudo/i.test(prj) ||
      /WGS.*84.*Pseudo.*Mercator/i.test(prj) ||
      /Web[_ ]Mercator/i.test(prj) ||
      /WGS.?1984.*Web.?Mercator/i.test(prj)
    ) {
      return 'EPSG:3857';
    }

    if (detectTopLevelWktGeographic(prj) === true && /DATUM\["(?:D_)?WGS_1984"/i.test(prj)) {
      return 'EPSG:4326';
    }

    return proj4FromPrj(prj.trim());
  }

  return {
    resolveDatasetCRS,
    resolveDatasetCRSMetadata,
    normalizeCrsString,
    normalizeProjectCrs,
    normalizeProjectCrsMetadata,
    isGeographicCrsString,
    isGeographicCrs,
    resolveProjectCrs,
    projectCrsEqual,
    resolveProjectCrsDefinition,
    resolveShapefilePrj,
    inferFromPrj,
  };
}
