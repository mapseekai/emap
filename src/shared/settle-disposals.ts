export function disposeResources(work: Iterable<() => void>): void {
  const errors: unknown[] = [];
  for (const dispose of work) {
    try {
      dispose();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'Resource disposal failed');
}

export async function settleDisposals(work: readonly (void | PromiseLike<void>)[]): Promise<void> {
  const results = await Promise.allSettled(work);
  const errors = results.flatMap((result) =>
    result.status === 'rejected' ? [result.reason as unknown] : [],
  );
  if (errors.length) throw new AggregateError(errors, 'Resource disposal failed; retry disposal.');
}
