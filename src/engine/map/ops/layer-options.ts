/** Options for `Emap.renameLayer`. */
export interface RenameLayerOptions {
  /** Source ID containing the target layer. */
  source: string;
  /** Layer name (or id) to rename. */
  target: string;
  /** New layer name. Trimmed; must be non-empty and not collide with another existing layer. */
  name: string;
}

/** Options for `Emap.splitLayer`. */
export interface SplitLayerOptions {
  /** Source ID containing the target layer. */
  source: string;
  /** Layer name (or id) to partition. */
  target: string;
  /**
   * Field name (e.g. `'STATE'`) or JS expression for grouping. mapshaper
   * auto-detects: a bare field reference uses that field's value; otherwise
   * the string is evaluated per feature as JS. Forwarded verbatim.
   */
  expression: string;
  /** Keep the original layer alongside the new split outputs. */
  noReplace?: boolean;
}

/** Options for `Emap.dropLayer`. */
export interface DropLayerOptions {
  /** Source ID containing the layer to delete. */
  source: string;
  /** Layer name (or id) to remove from the source dataset. */
  target: string;
}

/** Options for `Emap.mergeLayers`. Requires `targets.length >= 2`. */
export interface MergeLayersOptions {
  /** Source ID containing every target layer. */
  source: string;
  /** Two or more layer names (or ids) to combine into one. */
  targets: string[];
  /** Optional name for the output layer. */
  name?: string;
  /**
   * Allow merging layers with different geometry types or inconsistent data
   * fields (mapshaper's `force` flag). Without this, mismatched-geometry
   * targets are rejected up-front to avoid an opaque mid-pipeline error.
   */
  force?: boolean;
  /**
   * For polygon merges: rebuild as a flat mosaic with higher-id polygons
   * winning overlaps (mapshaper's `flatten` flag). Ignored by mapshaper
   * for non-polygon inputs.
   */
  flatten?: boolean;
}
