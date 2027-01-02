import { describe, it, expect } from 'vitest';
import { cloneLabelOptions, labelText, validateLabelOptions } from './label';

describe('parent-owned label configuration', () => {
  it('keeps expression and offset changes local to the cloned settings', () => {
    const source = {
      text: ['match', ['get', 'kind'], 1, '干道', '支路'],
      offset: [3, -5] as [number, number],
    };
    const copy = cloneLabelOptions(source);
    const expression = copy.text;
    if (!Array.isArray(expression) || !Array.isArray(expression[1]))
      throw new Error('Expected nested expression');
    Reflect.set(expression[1], 1, 'other');
    const coordinates = copy.offset;
    if (!Array.isArray(coordinates)) throw new Error('Expected cloned coordinate tuple');
    Reflect.set(coordinates, 0, 99);
    expect(source.text[1]).toEqual(['get', 'kind']);
    expect(source.offset).toEqual([3, -5]);
  });
  it('rejects malformed or executable configuration before mutation', () => {
    for (const value of [
      null,
      [],
      {},
      { field: 'x', text: 'x' },
      { field: '' },
      { text: ['eval', 'process.exit()'] },
      { text: 'x', fontSize: NaN },
      { text: 'x', offset: [Infinity, 0] },
      { text: 'x', maxLabels: 1.5 },
      { text: 'x', unknown: true },
    ])
      expect(() =>
        validateLabelOptions(value as Parameters<typeof validateLabelOptions>[0]),
      ).toThrow();
    expect(cloneLabelOptions({ enabled: false })).toEqual({ enabled: false });
  });
  it('bounds expression depth and converts zero/false without labelling missing objects', () => {
    let expression: unknown[] = ['get', 'x'];
    for (let i = 0; i < 20; i++) expression = ['!', expression];
    expect(() => validateLabelOptions({ text: expression })).toThrow('complexity');
    expect(labelText(0)).toBe('0');
    expect(labelText(false)).toBe('false');
    for (const v of [null, undefined, NaN, {}, () => {}]) expect(labelText(v)).toBe('');
    expect(labelText('中文\nLabel 🚉')).toBe('中文\nLabel 🚉');
    expect(labelText('a'.repeat(257))).toBe('');
  });
});
