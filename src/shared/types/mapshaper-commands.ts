import type { DataTable, DataTableRow, MapshaperDataset, MapshaperLayer } from './mapshaper-types';

/** Plain-object form produced by `exportDatasetsToPack` / consumed by `restoreSessionData`. */
export type PackedSession = Record<string, unknown> & { datasets?: unknown[] };

// Columnar session packing fills absent row keys. A field rename transports only
// the target's row data, leaving other layers and their metadata in the host.
export function packFieldRenameRows(rows: DataTableRow[]): PackedSession {
  return { datasets: [], fieldRenameRows: rows };
}

function isDataTableRow(value: unknown): value is DataTableRow {
  return value == null || (typeof value === 'object' && !Array.isArray(value));
}

export function unpackFieldRenameRows(packed: PackedSession): DataTableRow[] {
  const { fieldRenameRows: rows } = packed;
  if (!Array.isArray(rows) || !rows.every(isDataTableRow)) {
    throw new Error('Missing worker field rename rows');
  }
  return rows;
}

/**
 * One entry in a parsed mapshaper command pipeline. Equivalent to what
 * `parseCommands('-clip source=mask')` returns: a `name` (kebab-case op
 * name like `'clip'`, `'rename-layers'`, `'filter-fields'`) plus an
 * `options` bag whose keys match mapshaper's snake_case internal naming
 * (e.g. `cap_style`, `gap_fill_area`, `no_replace`).
 *
 * Hand-built ParsedCommands skip mapshaper's CLI parser entirely, which
 * removes the quoting / escaping concern that drove PR-4 phase 1: option
 * values are typed JS values (`string`, `number`, `boolean`, `string[]`)
 * rather than tokens interpolated into a shell-like grammar.
 *
 * Op modules under `src/engine/map/ops/` build these directly via
 * `OpContext.runDatasetCommand(commands, ...)`.
 */
export interface ParsedCommand {
  name: string;
  options: Record<string, unknown>;
  fieldRename?: FieldRenamePlan;
}

export interface FieldRenamePlan {
  readonly layerIndex: number;
  readonly columns: ReadonlyArray<{ readonly from: string; readonly to: string }>;
}

export function getFieldRenamePlan(
  commands: readonly ParsedCommand[],
): FieldRenamePlan | undefined {
  if (commands.length !== 2 || commands[0]?.name !== 'target') return undefined;
  const rename = commands[1];
  if (rename?.name === 'rename-fields') return rename.fieldRename;
}

/** Files injected onto a `-i` command's `input` option. */
export type RunnerInputFiles = Record<string, Uint8Array | string>;

interface MapshaperCommandTarget {
  dataset: MapshaperDataset;
  layers: MapshaperLayer[];
}

interface MapshaperCatalogLayer {
  dataset: MapshaperDataset;
  layer: MapshaperLayer;
}

export interface MapshaperCommandJob {
  readonly stopped?: boolean;
  readonly control?: { readonly stack: ReadonlyArray<{ readonly active: boolean }> };
  catalog: {
    addDataset(dataset: MapshaperDataset | undefined): void;
    getDefaultTargets(): MapshaperCommandTarget[];
    getLayers(): MapshaperCatalogLayer[];
  };
}

export interface MapshaperCommandRuntime {
  parseCommands(cmd: string): ParsedCommand[];
  runParsedCommands(
    commands: ParsedCommand[],
    job: MapshaperCommandJob,
    callback: (error: Error | null, job: MapshaperCommandJob) => void,
  ): void;
  Job: new () => MapshaperCommandJob;
  DataTable: new <Row extends DataTableRow>(records: Row[]) => DataTable<Row>;
  findMatchingLayers(
    layers: MapshaperCatalogLayer[],
    pattern: unknown,
    strict: boolean,
  ): MapshaperCatalogLayer[];
  groupLayersByDataset(layers: MapshaperCatalogLayer[]): MapshaperCommandTarget[];
  exportDatasetsToPack(
    datasets: MapshaperDataset[],
    opts: { compact?: boolean; [key: string]: unknown },
  ): Promise<PackedSession & { version: number; created: string; datasets: unknown[] }>;
  restoreSessionData(packed: PackedSession): Promise<{
    datasets: MapshaperDataset[];
    [key: string]: unknown;
  }>;
}
