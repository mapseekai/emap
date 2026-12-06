/** Identifies one feature within a source and layer. */
export interface FeatureRef {
  id: number;
  source: string;
  /** Native layer UUID. Lookup inputs also accept a unique name that is not UUID-shaped. */
  layer: string;
}

/** Diff produced by a selection mutation. */
export interface SelectionDiff {
  /** Refs newly present after the mutation. */
  added: FeatureRef[];
  /** Refs newly absent after the mutation. */
  removed: FeatureRef[];
  /** True when at least one of `added` or `removed` is non-empty. */
  changed: boolean;
}

/** Opaque snapshot for restoring a feature selection. */
export type SelectionSnapshot = ReadonlySet<string>;
