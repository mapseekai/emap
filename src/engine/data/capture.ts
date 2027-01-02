import { isBinary, isDate } from '../../domain/data/values';
import { EmapError } from '../../shared/emap-error';

function invalid(message: string): never {
  throw new EmapError('INVALID_INPUT', message);
}

function copyValue(input: unknown, ancestors: Set<object>): unknown {
  if (
    input === null ||
    input === undefined ||
    typeof input === 'string' ||
    typeof input === 'boolean' ||
    typeof input === 'bigint'
  )
    return input;
  if (typeof input === 'number' && Number.isFinite(input)) return input;
  if (Array.isArray(input) && input.length === 2) {
    const x: unknown = input[0];
    const y: unknown = input[1];
    if (Number.isFinite(x) && Number.isFinite(y)) return [x, y];
  }
  if (isDate(input) && Number.isFinite(input.getTime())) return new Date(input.getTime());
  if (isBinary(input)) return Uint8Array.from(input);
  if (typeof input !== 'object' || ancestors.has(input))
    return invalid('Expected independent scalar or nested attribute values');
  ancestors.add(input);
  try {
    if (Array.isArray(input)) return input.map((member: unknown) => copyValue(member, ancestors));
    const prototype: unknown = Object.getPrototypeOf(input);
    // A host iframe has its own Object.prototype at the root of its prototype chain.
    if (
      prototype !== null &&
      prototype !== Object.prototype &&
      Object.getPrototypeOf(prototype) !== null
    )
      invalid('Unexpected attribute instance');
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(input)) {
      const property = Object.getOwnPropertyDescriptor(input, key);
      if (!property || !('value' in property)) invalid('Expected stored attribute values');
      const value = copyValue(property.value, ancestors);
      if (key === '__proto__')
        Object.defineProperty(output, key, {
          value,
          configurable: true,
          writable: true,
          enumerable: true,
        });
      else output[key] = value;
    }
    return output;
  } finally {
    ancestors.delete(input);
  }
}

/** Capture private input. structuredClone alone shares the storage of SharedArrayBuffer views. */
export function detached<T>(value: T): T {
  return copyValue(value, new Set()) as T;
}
