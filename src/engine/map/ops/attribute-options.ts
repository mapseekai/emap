/**
 * Options for `Emap.applyExpression` — bulk attribute updates via
 * mapshaper's `-each` JS expression engine.
 *
 * SECURITY: `expression` and `where` are evaluated as JavaScript by
 * mapshaper (it builds a `Function` per record). Pass only trusted,
 * authoring-time strings — never untrusted end-user input. The same
 * applies to `where` on {@link InnerlinesOptions}, `expression` on
 * {@link FilterOptions}, and any `calc=` / `where=` arg forwarded to a
 * mapshaper command.
 */
export interface ApplyExpressionOptions {
  /** Source ID containing the target layer. */
  source: string;
  /** Layer name (or id) of the layer to update. */
  target: string;
  /**
   * JS expression evaluated per feature. Use bare field names or
   * `this.properties.<field>` to read or write record attributes. The feature
   * context also exposes `this.id`, `this.area`, and `this.bounds`. Multiple
   * comma-separated assignments are allowed: `a = 1, b = 2`.
   */
  expression: string;
  /**
   * Optional filter expression. Only records for which `where` evaluates to
   * a truthy value have `expression` applied. Same JS context as
   * `expression`. Mirrors mapshaper CLI's `-each EXPR where=...`.
   */
  where?: string;
}

/** Options for `Emap.filterFeatures`. */
export interface FilterOptions {
  /** Source ID containing the target layer. */
  source: string;
  /** Layer name (or id) of the layer to filter. */
  target: string;
  /**
   * JS expression evaluated per feature. Records that evaluate to false are
   * deleted. Read attributes through bare field names or `this.properties`;
   * `this.id` and the other mapshaper feature-context properties are available.
   */
  expression?: string;
  /** Flip the predicate (mapshaper's `invert` flag). */
  invert?: boolean;
  /** Also delete features with null geometry (mapshaper's `remove-empty`). */
  removeEmpty?: boolean;
}

/** Options for `Emap.sortFeatures`. */
export interface SortFeaturesOptions {
  /** Source ID containing the target layer. */
  source: string;
  /** Layer name (or id) whose features will be sorted in place. */
  target: string;
  /**
   * JS expression evaluated per feature to produce the sort key. Bare field
   * names (`'POP'`) work because mapshaper exposes record fields as locals.
   */
  expression: string;
  /** Sort descending. Default `false` (ascending). */
  descending?: boolean;
}

/** Options for `Emap.uniqueFeatures`. */
export interface UniqueFeaturesOptions {
  /** Source ID containing the target layer. */
  source: string;
  /** Layer name (or id) to dedupe within. */
  target: string;
  /**
   * JS expression evaluated per feature to produce the dedupe id. Forwarded
   * verbatim (a bare field name like `'STATE_FIPS'` works). For full-record
   * dedupe pass `'JSON.stringify(this.properties)'`.
   */
  expression: string;
  /**
   * Maximum features per id; default `1`. Must be a positive integer when
   * supplied (`> 0`).
   */
  maxCount?: number;
  /** Keep duplicates and drop unique features instead (mapshaper's `invert`). */
  invert?: boolean;
}

/** Options for `Emap.filterFields`. */
export interface FilterFieldsOptions {
  /** Source ID containing the target layer. */
  source: string;
  /** Layer name (or id) whose attribute schema will be slimmed. */
  target: string;
  /**
   * Field names to retain. Each entry must be a non-empty string with no
   * `,` characters. `*` is treated as a literal field name, not a wildcard.
   */
  fields: string[];
  /** Drop the listed fields and keep the rest (mapshaper's `invert` flag). */
  invert?: boolean;
}

/**
 * Options for `Emap.dataFill` — fill missing attribute values from
 * adjacent features. Useful for cleaning gappy administrative-region
 * datasets where some polygons lack a code/name field.
 *
 * Wraps mapshaper's `-data-fill`. Currently scoped to a single field
 * per call (mapshaper's API limit).
 */
export interface DataFillOptions {
  /** Source ID containing the target layer. */
  source: string;
  /** Layer name (or id). */
  target: string;
  /** Field name whose null/empty values should be back-filled. */
  field: string;
  /**
   * Weighting field for choosing which same-value contiguous group to retain
   * during `contiguous` postprocessing. Ignored when `contiguous` is false.
   */
  weightField?: string;
  /**
   * Restrict fills so a contiguous block of features can only adopt
   * one value (mapshaper's `contiguous` flag). Without it, isolated
   * pockets within a region can pick up different fill values.
   */
  contiguous?: boolean;
}

/** Source-data shape for `Emap.joinTable`. Discriminated union: */
export type JoinTableData =
  /** CSV content (string or bytes). Saved as `.emap-join.csv` in the runner cache. */
  | { csv: string | Uint8Array; json?: never; layer?: never }
  /** JSON content. Plain arrays/objects are auto-stringified before injection. */
  | { json: string | Uint8Array | unknown[] | Record<string, unknown>; csv?: never; layer?: never }
  /** Reference to another layer in the same source by name. */
  | { layer: string; csv?: never; json?: never };

/** Options for `Emap.joinTable`. */
export interface JoinTableOptions {
  /** Source ID containing the target layer. */
  source: string;
  /** Target layer name (or id) to receive joined attributes. */
  target: string;
  /** Where to read the source records from. */
  data: JoinTableData;
  /**
   * Join keys, `[targetKey, sourceKey]`. Both must be non-empty trimmed
   * strings. Forwarded as `keys=<target>,<source>`.
   */
  keys: [string, string];
  /** Fields to copy from the source. Defaults to all but the source key. */
  fields?: string[];
  /** Prefix for joined-in field names (e.g. `'p_'` → `p_pop`, `p_gdp`). */
  prefix?: string;
  /** JS expression to filter source records before join. */
  where?: string;
  /** JS expression for many-to-one aggregation. */
  calc?: string;
  /** Keep target records that didn't match any source record (mapshaper's `unjoined`). */
  unjoined?: boolean;
  /** Output unmatched source records as a separate layer (mapshaper's `unmatched`). */
  unmatched?: boolean;
}

/** Options for `Emap.ops.renameFields`. */
export interface RenameFieldsOptions {
  /** Source ID containing the target layer. */
  source: string;
  /** Layer name (or id) whose fields will be renamed. */
  target: string;
  /**
   * Map of `oldName -> newName`. Names are trimmed and must be non-empty
   * and free of commas and equals signs. Renames are simultaneous, so a
   * destination may be another source in the same batch. An occupied
   * destination outside the batch or a duplicate destination fails the batch.
   */
  mapping: Record<string, string>;
  /**
   * Set `'old-to-new'` to read keys as old names or `'new-to-old'` to read
   * values as old names. When omitted, the operation infers one direction from
   * the current fields. If both readings are possible, it uses the historical
   * `'new-to-old'` direction. Specify `'old-to-new'` for a forward cycle.
   * The historical direction uses the last destination for a repeated source.
   */
  direction?: 'old-to-new' | 'new-to-old';
}

/**
 * Options for `Emap.ops.classifyFeatures` — 属性分级烘焙。断点/类别与计数在 emap 侧计算（权威），mapshaper
 * `-classify` 只收显式 breaks/categories/colors 做逐记录映射（spec §4.1 断点权威在 emap）。
 *
 * @example
 * ```ts
 * const res = await map.ops.classifyFeatures({
 *   source: 'census', target: 'tracts', field: 'pop', method: 'quantile', classes: 5,
 *   colors: ['#eff3ff', '#bdd7e7', '#6baed6', '#2171b5', '#08306b'],
 * });
 * ```
 */
export interface ClassifyFeaturesOptions {
  /** Source id. */
  source: string;
  /** Target layer name. */
  target: string;
  /** Attribute field to classify on. */
  field: string;
  /** Break method. */
  method: 'quantile' | 'equal-interval' | 'nice' | 'categorical';
  /** Number of classes for sequential methods (default 4). */
  classes?: number;
  /** Explicit interior breaks (overrides method-computed breaks). */
  breaks?: number[];
  /** Category list for categorical method (default: distinct values in order of appearance). */
  categories?: (string | number)[];
  /** Class colors; length must equal classes (sequential) or categories.length (categorical). */
  colors: string[];
  /** Field to bake into; default 'fill'. */
  saveAs?: string;
  /** Null fill color (default: theme muted). */
  nullValue?: string;
  /** Unlisted-category color for categorical (default: nullValue). */
  otherColor?: string;
  /** Reverse color ramp order. */
  invert?: boolean;
}

/** Result of `Emap.ops.classifyFeatures` — 判别联合，回显 effective null/other 色（spec §4.1）。 */
export type ClassificationResult =
  | {
      kind: 'sequential';
      method: 'quantile' | 'equal-interval' | 'nice';
      /** Interior breaks actually used (length classes-1). */
      breaks: number[];
      colors: string[];
      /** Per-class feature counts; counts 和 + nullCount === featureCount。 */
      counts: number[];
      /** Effective null color echoed back. */
      nullColor: string;
      nullCount: number;
      saveAs: string;
      featureCount: number;
    }
  | {
      kind: 'categorical';
      categories: (string | number)[];
      colors: string[];
      /** Per-category counts; counts 和 + otherCount + nullCount === featureCount。 */
      counts: number[];
      /** Effective other color echoed back. */
      otherColor: string;
      otherCount: number;
      nullColor: string;
      nullCount: number;
      saveAs: string;
      featureCount: number;
    };
