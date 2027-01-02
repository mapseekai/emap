import type { FeatureId } from '../data/dataset';
import type { SourceLayerRef } from '../data/references';
import type { CommitOutcome, CommitResult } from '../edit/changes';

export interface FieldInput {
  readonly layer: SourceLayerRef;
  readonly field: string;
}

export interface SplitResult {
  readonly kind: 'published';
  readonly sourceId: string;
  readonly layers: readonly SourceLayerRef[];
  readonly receipt: CommitResult;
}

/** Values are literals. Only tagged tuples request evaluation. */
export type RowScalar = string | number | boolean | null;
export type RowExpression =
  | RowScalar
  | readonly ['get' | 'has', string]
  | readonly ['id' | 'row' | 'empty' | 'area' | 'length']
  | readonly ['not' | 'is-null' | 'abs' | 'round' | 'lower' | 'upper', RowExpression]
  | readonly [
      (
        | '+'
        | '-'
        | '*'
        | '/'
        | '%'
        | '=='
        | '!='
        | '>'
        | '<'
        | '>='
        | '<='
        | 'and'
        | 'or'
        | 'concat'
        | 'coalesce'
      ),
      RowExpression,
      RowExpression,
    ]
  | readonly ['case', RowExpression, RowExpression, RowExpression];

export interface CalculateInput extends FieldInput {
  readonly expression: RowExpression;
  readonly where?: RowExpression;
  /** Applied when creating a column. Omit to infer the scalar type from the results. */
  readonly type?: 'string' | 'boolean' | 'int32' | 'float64';
}

export interface RowFilter {
  readonly layer: SourceLayerRef;
  readonly where?: RowExpression;
  readonly invert?: boolean;
  readonly removeEmpty?: boolean;
}

export interface FieldFilter {
  readonly layer: SourceLayerRef;
  readonly fields: readonly string[];
  readonly invert?: boolean;
}

export type ClassificationMethod = 'quantile' | 'equal-interval' | 'nice';
export type ClassificationInput = FieldInput & {
  readonly colors: readonly string[];
  readonly saveAs?: string;
  readonly nullValue?: string;
  readonly invert?: boolean;
} & (
    | {
        readonly method: ClassificationMethod;
        readonly classes?: number;
        readonly breaks?: readonly number[];
      }
    | {
        readonly method: 'categorical';
        readonly categories?: readonly (string | number | boolean)[];
        readonly otherColor?: string;
      }
  );

export type Classification = {
  readonly colors: readonly string[];
  readonly counts: readonly number[];
  readonly nullColor: string;
  readonly nullCount: number;
  readonly saveAs: string;
  readonly featureCount: number;
} & (
  | {
      readonly kind: 'sequential';
      readonly method: ClassificationMethod;
      readonly breaks: readonly number[];
    }
  | {
      readonly kind: 'categorical';
      readonly categories: readonly (number | string | boolean)[];
      readonly otherColor: string;
      readonly otherCount: number;
    }
);

/** Group matches by the right key. Aggregations ignore missing cells, count includes every match. */
export type JoinReduction =
  | { readonly op: 'count' }
  | { readonly op: 'sum' | 'mean' | 'min' | 'max' | 'first' | 'last'; readonly field: string };

export interface JoinInput {
  readonly layer: SourceLayerRef;
  readonly from: SourceLayerRef | { readonly rows: readonly Readonly<Record<string, RowScalar>>[] };
  readonly keys: readonly [string, string];
  readonly fields?: readonly string[];
  readonly prefix?: string;
  /** Filter right-hand rows before matching. */
  readonly where?: RowExpression;
  readonly aggregate?: Readonly<Record<string, JoinReduction>>;
}

export interface JoinReport {
  readonly commit: CommitOutcome;
  readonly matched: number;
  readonly unmatchedIds: readonly FeatureId[];
  /** Offsets into the original right-hand table, including duplicate or filtered rows left out. */
  readonly unusedRows: readonly number[];
}
export interface FillInput extends FieldInput {
  readonly weightField?: string;
  readonly contiguous?: boolean;
}
/** Edits address a native layer directly. A split creates one new source in a single commit. */
export interface AttributeOperations {
  /** Evaluate a bounded field expression against the original snapshot. */
  'fields.calculate': { input: CalculateInput; output: CommitOutcome };
  /** Retain the rows satisfying a boolean predicate and any geometry constraint. */
  'features.filter': { input: RowFilter; output: CommitOutcome };
  /** Retain literal field names or remove them when invert is true. */
  'fields.keep': { input: FieldFilter; output: CommitOutcome };
  /** Materialize one color column with the exact legend used to compute it. */
  'features.classify': {
    input: ClassificationInput;
    output: { readonly commit: CommitOutcome; readonly classification: Classification };
  };
  /** Enrich the explicit target using a loaded native layer or typed in-memory records. */
  'fields.join': { input: JoinInput; output: JoinReport };
  /** Propagate labels over shared full-resolution polygon edges. */
  'fields.fill': { input: FillInput; output: CommitOutcome };
  'layers.rename': {
    input: { readonly layer: SourceLayerRef; readonly name: string };
    output: CommitOutcome;
  };
  'fields.rename': {
    input: { readonly layer: SourceLayerRef; readonly fields: Readonly<Record<string, string>> };
    output: CommitOutcome;
  };
  'features.sort': { input: FieldInput & { readonly descending?: boolean }; output: CommitOutcome };
  'features.unique': { input: FieldInput; output: CommitOutcome };
  'layers.split': { input: FieldInput; output: SplitResult };
}
