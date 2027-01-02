/** Machine-readable outcomes shared by the SDK, plugins and worker requests. */
export type ErrorCode =
  | 'INVALID_INPUT'
  | 'VALIDATION_FAILED'
  | 'CRS_REQUIRED'
  | 'UNSUPPORTED_CRS'
  | 'CRS_CONFLICT'
  | 'CAPABILITY_UNAVAILABLE'
  | 'BACKEND_UNAVAILABLE'
  | 'SERVICE_UNAVAILABLE'
  | 'SERVICE_DISPOSED'
  | 'PLUGIN_FAILED'
  | 'DEPENDENCY_MISSING'
  | 'READ_ONLY_DATASET'
  | 'ACCESS_DENIED'
  | 'TARGET_OUT_OF_SCOPE'
  | 'RESOURCE_IN_USE'
  | 'RESOURCE_LIMIT'
  | 'RESOURCE_UNAVAILABLE'
  | 'NOT_FOUND'
  | 'AMBIGUOUS_LAYER'
  | 'STALE_REFERENCE'
  | 'VERSION_CONFLICT'
  | 'CANCELLED'
  | 'COMMIT_FAILED'
  | 'UNSUPPORTED_VERSION'
  | 'LOSSY_CONVERSION'
  | 'CONNECTION_CLOSED'
  | 'WRITE_CONFLICT';

/** A diagnostic safe to send to callers without retaining the thrown object or stack. */
export interface ErrorReport {
  readonly code: ErrorCode;
  readonly message: string;
  readonly retryable: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
}

/** Retryable requests must be replanned against the current state before retrying. */
export class EmapError extends Error implements ErrorReport {
  readonly retryable: boolean;

  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = 'EmapError';
    this.retryable =
      code === 'RESOURCE_IN_USE' || code === 'VERSION_CONFLICT' || code === 'STALE_REFERENCE';
  }

  toJSON(): ErrorReport {
    const { code, message, retryable, details } = this;
    return { code, message, retryable, details };
  }
}
