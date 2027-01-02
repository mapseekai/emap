function assertJson(
  value: unknown,
  depth: number,
  seen: Set<object>,
  budget: { nodes: number; characters: number },
): void {
  if (++budget.nodes > 20000 || depth > 32)
    throw new TypeError('Tool arguments exceed the structural budget');
  if (typeof value === 'string' && (budget.characters += value.length) > 1000000)
    throw new TypeError('Tool argument exceeds text budget');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (!value || typeof value !== 'object')
    throw new TypeError('Tool arguments must contain finite JSON values');
  if (seen.has(value)) throw new TypeError('Tool arguments must not contain cycles');
  const prototype: unknown = Object.getPrototypeOf(value);
  const array = Array.isArray(value);
  if (!array && prototype !== Object.prototype && prototype !== null)
    throw new TypeError('Tool arguments must be plain objects');
  seen.add(value);
  const keys = Reflect.ownKeys(value);
  if (array && keys.length !== value.length + 1)
    throw new TypeError('Tool arguments must contain dense JSON arrays');
  for (const key of keys) {
    if (typeof key !== 'string') throw new TypeError('Tool arguments cannot contain symbol keys');
    if ((budget.characters += key.length) > 1000000)
      throw new TypeError('Tool argument exceeds text budget');
    if (array) {
      if (key === 'length') continue;
      const index = Number(key);
      if (!Number.isInteger(index) || index < 0 || index >= value.length || String(index) !== key)
        throw new TypeError('Tool arguments must contain dense JSON arrays');
    }
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (!property || !('value' in property))
      throw new TypeError('Tool arguments cannot contain accessors');
    if (!property.enumerable)
      throw new TypeError('Tool arguments must contain enumerable JSON properties');
    assertJson(property.value, depth + 1, seen, budget);
  }
  seen.delete(value);
}

export function snapshotArguments<T>(input: T): T {
  assertJson(input, 0, new Set(), { nodes: 0, characters: 0 });
  return structuredClone(input);
}
