import type { ExpressionEvaluationPolicy } from '../../../engine/map/types';

export interface PolicyContract {
  /** @internal */
  _expressionPolicy: ExpressionEvaluationPolicy;
  setExpressionPolicy(policy: ExpressionEvaluationPolicy): void;
  getExpressionPolicy(): ExpressionEvaluationPolicy;
  /** @internal */
  _allowExpressionEvaluation(values: Array<string | undefined>, operation: string): boolean;
}
