import type { ValidatorRegistry } from '../../../engine/map/validation/registry';

export interface ValidationContract {
  readonly validators: ValidatorRegistry;
  /** @internal */
  _runAfterCommitValidators(): void;
  dispose(): void;
}
