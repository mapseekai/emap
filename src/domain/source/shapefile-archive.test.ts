import { describe, expect, it } from 'vitest';
import { resolveZipLimits } from './shapefile-archive';

describe('ZIP resource settings', () => {
  it('rejects invalid byte or entry budgets before reading a file', () => {
    expect(() => resolveZipLimits({ maxBytes: NaN })).toThrow(/maxBytes/);
    expect(() => resolveZipLimits({ maxCompressedBytes: Infinity })).toThrow(/maxCompressedBytes/);
    expect(() => resolveZipLimits({ maxEntries: 1.5 })).toThrow(/maxEntries/);
    expect(() => resolveZipLimits({ maxEntries: -1 })).toThrow(/maxEntries/);
    expect(() => resolveZipLimits({ maxRatio: NaN })).toThrow(/maxRatio/);
  });
  it('supports zero budgets, fractional ratios and an explicitly unlimited ratio', () => {
    expect(resolveZipLimits({ maxBytes: 0, maxRatio: 1.5 })).toMatchObject({
      maxBytes: 0,
      maxRatio: 1.5,
    });
    expect(resolveZipLimits({ maxRatio: Infinity }).maxRatio).toBe(Infinity);
    expect(resolveZipLimits({ maxBytes: undefined })).toEqual(resolveZipLimits(undefined));
  });
});
