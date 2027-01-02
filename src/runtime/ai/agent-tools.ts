import type { CancellationSignal } from '../../shared/cancellation-signal';
import type {
  OperationPlan,
  OperationRequest,
  OperationService,
  OutputPolicy,
} from '../../domain/operations/contract';
import { EmapError } from '../../shared/emap-error';
import { snapshotArguments } from './input';

export interface AgentRequest extends OperationRequest {
  readonly version: number;
}

/** Supplied by the trusted host, separately from a transport's JSON payload. */
export interface AgentOptions {
  readonly signal?: AbortSignal;
  readonly authorize?: (
    plan: OperationPlan,
    request: AgentRequest,
    signal: CancellationSignal,
  ) => boolean | Promise<boolean>;
}

const text = { type: 'string', minLength: 1 };
const target = {
  type: 'object',
  required: ['sourceId', 'dataLayerId'],
  properties: { sourceId: text, dataLayerId: text },
  additionalProperties: false,
};
const outputSchema = {
  oneOf: [
    {
      type: 'object',
      required: ['mode'],
      properties: { mode: { enum: ['return', 'preview'] } },
      additionalProperties: false,
    },
    {
      type: 'object',
      required: ['mode'],
      properties: { mode: { enum: ['create'] }, name: text },
      additionalProperties: false,
    },
    {
      type: 'object',
      required: ['mode', 'target'],
      properties: { mode: { enum: ['replace', 'update', 'append'] }, target },
      additionalProperties: false,
    },
    {
      type: 'object',
      required: ['mode', 'resource'],
      properties: { mode: { enum: ['export'] }, resource: text },
      additionalProperties: false,
    },
  ],
};

/** Enumerates only the currently visible definitions, with the active version pinned. */
export function describeAgentTools(operations: OperationService) {
  return operations.list().map(({ id, title, schema, version, effects, defaultOutput }) => ({
    name: id,
    version,
    description: title ?? id,
    inputSchema: {
      type: 'object',
      required: ['id', 'version', 'input'],
      additionalProperties: false,
      properties: {
        id: { enum: [id] },
        version: { enum: [version] },
        input: schema ?? {},
        output: structuredClone(outputSchema),
      },
    },
    annotations: {
      readOnlyHint:
        (defaultOutput ?? 'return') !== 'create' &&
        (effects ?? ['read']).every((effect) => effect === 'read'),
    },
  }));
}

function invalid(message: string): never {
  throw new EmapError('INVALID_INPUT', message);
}
function record(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !allowed.includes(key))
  )
    invalid('Invalid tool envelope');
  return value as Record<string, unknown>;
}
function nonempty(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) invalid('Expected nonempty identifier');
  return value;
}
function publication(value: unknown): OutputPolicy {
  const { mode } = record(value, ['mode', 'name', 'target', 'resource']);
  switch (mode) {
    case 'return':
    case 'preview':
      record(value, ['mode']);
      return { mode };
    case 'create': {
      const { name } = record(value, ['mode', 'name']);
      return name === undefined ? { mode } : { mode, name: nonempty(name) };
    }
    case 'append':
    case 'replace':
    case 'update': {
      const { sourceId, dataLayerId } = record(record(value, ['mode', 'target']).target, [
        'sourceId',
        'dataLayerId',
      ]);
      return { mode, target: { sourceId: nonempty(sourceId), dataLayerId: nonempty(dataLayerId) } };
    }
    case 'export':
      return { mode, resource: nonempty(record(value, ['mode', 'resource']).resource) };
    default:
      invalid('Unknown output policy');
  }
}

/** Validates the JSON boundary. The installed operation owns algorithm and resource checks. */
export function parseAgentRequest(value: unknown): AgentRequest {
  const raw = record(snapshotArguments(value), ['id', 'version', 'input', 'output']);
  const { id, version, input, output } = raw;
  if (
    typeof version !== 'number' ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    !Object.hasOwn(raw, 'input')
  )
    invalid('Expected version and input');
  const base = { id: nonempty(id), version, input };
  return output === undefined ? base : { ...base, output: publication(output) };
}

/** Exposes bounded counts only. Coordinates, identifiers and attribute values stay in the host. */
export function summarizeOperationResult(value: unknown): Readonly<Record<string, unknown>> {
  if (Array.isArray(value)) return { kind: 'array', count: value.length };
  if (ArrayBuffer.isView(value)) return { kind: 'binary', bytes: value.byteLength };
  if (typeof Blob !== 'undefined' && value instanceof Blob)
    return { kind: 'file', bytes: value.size };
  if (value && typeof value === 'object' && 'layers' in value && Array.isArray(value.layers)) {
    const layers = value.layers.slice(0, 100).map((layer: unknown) => {
      if (!layer || typeof layer !== 'object' || !('featureIds' in layer)) return {};
      const ids = layer.featureIds;
      if (Array.isArray(ids) || ids instanceof Uint32Array || ids instanceof Float64Array)
        return { features: ids.length };
      return {};
    });
    return { kind: 'dataset', layerCount: value.layers.length, layers };
  }
  return { kind: 'completed' };
}

/** One operation task and a supplementary host policy. Workspace permissions always apply. */
export async function invokeAgentTool(
  operations: OperationService,
  value: unknown,
  options: AgentOptions = {},
) {
  const request = parseAgentRequest(value);
  const { authorize, signal } = options;
  const task = operations.submit(request, {
    signal,
    approve(plan, active) {
      if (authorize) return authorize(plan, structuredClone(request), active);
      return (
        !plan.writes.length &&
        plan.effects.every((effect) => effect === 'read') &&
        (plan.output.mode === 'return' || plan.output.mode === 'preview')
      );
    },
  });
  const result = await task.result;
  return { runId: task.id, content: summarizeOperationResult(result), value: result };
}
