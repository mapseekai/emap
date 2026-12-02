import { describe, expect, it } from 'vitest';
import { FormatRegistry, type DatasetFormatPlugin } from './format-registry';
const dataset = { layers: [], info: { crs_string: 'EPSG:4326' } };
function codec(name = 'custom'): DatasetFormatPlugin {
  return {
    name,
    extensions: ['custom'],
    importBinary: async () => dataset,
    exportFormats: {
      custom: async () => [{ filename: 'result.custom', content: new Uint8Array([1]) }],
    },
    mimeTypes: { custom: 'application/x-custom' },
  };
}
describe('scoped format registry', () => {
  it('rejects all collisions before installing anything', () => {
    const formats = new FormatRegistry();
    formats.register(codec());
    expect(() => formats.register(codec())).toThrow('already registered');
    expect(() => formats.register(codec('second'))).toThrow('extension already registered');
    expect(() => formats.register({ ...codec('third'), extensions: ['third'] })).toThrow(
      'Export format already registered',
    );
    expect(formats.list()).toHaveLength(1);
    expect(formats.getFormatForExtension('third')).toBeUndefined();
  });
  it('freezes metadata and keeps old disposers from removing replacements', () => {
    const formats = new FormatRegistry();
    const release = formats.register(codec());
    release();
    formats.register(codec());
    release();
    expect(formats.list()).toHaveLength(1);
    expect(Object.isFrozen(formats.list()[0].extensions)).toBe(true);
    formats.dispose();
    expect(() => formats.register(codec())).toThrow('disposed');
  });
  it('revokes captured export functions and pending exports with their owner', async () => {
    const formats = new FormatRegistry();
    let finish!: (value: []) => void;
    const release = formats.register({
      ...codec(),
      exportFormats: {
        custom: () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      },
    });
    const exportFile = formats.getExportHandler('custom')!;
    const result = exportFile(dataset);
    const rejection = expect(result).rejects.toMatchObject({ name: 'AbortError' });
    release();
    await rejection;
    await expect(exportFile(dataset)).rejects.toMatchObject({ name: 'AbortError' });
    finish([]);
  });
  it('rejects a codec that unloads itself before throwing with the unload error', async () => {
    const formats = new FormatRegistry();
    const release = formats.register({
      ...codec(),
      importBinary() {
        release();
        throw new Error('codec failed');
      },
    });
    const registered = formats.getFormatForExtension('custom')!;

    await expect(registered.importBinary(new Uint8Array(), 'test.custom')).rejects.toMatchObject({
      name: 'AbortError',
      message: 'Format registration has been unloaded',
    });
  });
});
