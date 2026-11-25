import { describe, expect, it } from 'vitest';
import { operationSchemas } from './generated-schemas';

describe('JSON capability schemas', () => {
  it('never serializes compiler-generated Symbol property identifiers', () => {
    const json = JSON.stringify(operationSchemas);
    expect(json).not.toMatch(/__@[^"\s]+@\d+/);
  });
});

describe('generated boolean schemas', () => {
  it('represents unrestricted boolean options with a single boolean schema', () => {
    const { inputSchema } = operationSchemas.ViewServiceImpl.setScreenPathFiltering;
    expect(inputSchema.properties.enabled).toEqual({ type: 'boolean' });
    expect(inputSchema.required).not.toContain('enabled');
  });

  it('retains a single boolean literal in an object union', () => {
    const { options } = operationSchemas.ViewServiceImpl.setGeometryLod.inputSchema.properties;
    expect(options.anyOf).toHaveLength(2);
    expect(options.anyOf).toContainEqual({ type: 'boolean', enum: [false] });
  });

  it('collapses both boolean literals within a larger union', () => {
    const { defaultValue } =
      operationSchemas.SourceServiceImpl.createLayer.inputSchema.properties.options.properties
        .fields.items.properties;
    expect(defaultValue.anyOf).toHaveLength(4);
    expect(defaultValue.anyOf).toEqual(
      expect.arrayContaining([
        { type: 'boolean' },
        { type: 'null' },
        { type: 'number' },
        { type: 'string' },
      ]),
    );
  });
});
