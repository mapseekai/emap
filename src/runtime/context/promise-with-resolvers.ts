function withResolvers<T>(this: PromiseConstructor) {
  let resolve: ((value: T | PromiseLike<T>) => void) | undefined;
  let reject: ((reason?: unknown) => void) | undefined;
  const promise = new this<T>((fulfill, fail) => {
    if (resolve !== undefined || reject !== undefined) {
      throw new TypeError('Promise capability was already initialized');
    }
    resolve = fulfill;
    reject = fail;
  });
  if (typeof resolve !== 'function' || typeof reject !== 'function') {
    throw new TypeError('Promise capability requires resolve and reject functions');
  }
  return { promise, resolve, reject };
}

// Cordis uses this static method directly, including on supported browsers that lack it.
if (typeof Reflect.get(Promise, 'withResolvers') !== 'function') {
  Object.defineProperty(Promise, 'withResolvers', {
    value: withResolvers,
    configurable: true,
    writable: true,
  });
}

export {};
