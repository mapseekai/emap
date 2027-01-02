import { expect, it } from 'vitest';
import { EmapError } from './emap-error';

it('sends just the diagnostic across a message boundary', () => {
  const failure = new EmapError('VERSION_CONFLICT', 'Stale input', { expected: 2, actual: 3 });
  expect(failure.retryable).toBe(true);
  expect(JSON.parse(JSON.stringify(failure))).toEqual({
    code: 'VERSION_CONFLICT',
    message: 'Stale input',
    retryable: true,
    details: { expected: 2, actual: 3 },
  });
  expect(new EmapError('ACCESS_DENIED', 'Denied').retryable).toBe(false);
});

it.each([
  ['STALE_REFERENCE', true],
  ['VERSION_CONFLICT', true],
  ['RESOURCE_IN_USE', true],
  ['ACCESS_DENIED', false],
  ['READ_ONLY_DATASET', false],
  ['CANCELLED', false],
  ['COMMIT_FAILED', false],
  ['WRITE_CONFLICT', false],
] as const)('preserves %s recovery policy across a worker boundary', (code, retryable) => {
  const diagnostic = new EmapError(code, 'Check revision', {
    ref: { datasetId: 'towns', generation: 'generation-3', revision: 4 },
    expected: 4,
    actual: 5,
  });
  const report = structuredClone(diagnostic.toJSON());
  expect(report).toEqual({
    code,
    message: 'Check revision',
    retryable,
    details: diagnostic.details,
  });
  expect(report.details).not.toBe(diagnostic.details);
  expect(JSON.parse(JSON.stringify(diagnostic))).toEqual(report);
});
