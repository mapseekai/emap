export function isBinary(value: unknown): value is Uint8Array {
  return (
    value instanceof Uint8Array ||
    (ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Uint8Array]')
  );
}

export function isDate(value: unknown): value is Date {
  return (
    value instanceof Date ||
    (value !== null &&
      typeof value === 'object' &&
      Object.prototype.toString.call(value) === '[object Date]')
  );
}

export function sameValue(a: unknown, b: unknown, parents?: WeakMap<object, object>): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (isDate(a) || isDate(b)) return isDate(a) && isDate(b) && Object.is(a.getTime(), b.getTime());
  if (ArrayBuffer.isView(a) || ArrayBuffer.isView(b)) {
    if (
      !ArrayBuffer.isView(a) ||
      !ArrayBuffer.isView(b) ||
      Object.prototype.toString.call(a) !== Object.prototype.toString.call(b) ||
      a.byteLength !== b.byteLength
    )
      return false;
    return sameColumn(
      new Uint8Array(a.buffer, a.byteOffset, a.byteLength),
      new Uint8Array(b.buffer, b.byteOffset, b.byteLength),
    );
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  } else if (
    Object.prototype.toString.call(a) !== '[object Object]' ||
    Object.prototype.toString.call(b) !== '[object Object]'
  )
    return false;
  const previous = parents?.get(a);
  if (previous) return previous === b;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  const chain = parents ?? new WeakMap<object, object>();
  chain.set(a, b);
  const equal = keys.every(
    (key) => Object.hasOwn(b, key) && sameValue(Reflect.get(a, key), Reflect.get(b, key), chain),
  );
  chain.delete(a);
  return equal;
}

export function sameColumn(a: ArrayLike<unknown>, b: ArrayLike<unknown>): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
