import { Context } from 'cordis';
import { describe, expect, it } from 'vitest';
import {
  FormatRegistry,
  type DatasetFormatPlugin,
} from '../../../src/domain/source/format-registry';
import { TopologySource } from '../../../src/engine/map/topology-source';
import { settleContext } from '../../../src/runtime/context/settle';
import { formatsPlugin, formatPlugin } from '../../../src/runtime/providers/formats/plugin';
const dataset = { layers: [], info: { crs_string: 'EPSG:4326' } };
function codec(): DatasetFormatPlugin {
  return {
    name: 'custom',
    extensions: ['custom'],
    importBinary: async () => dataset,
    exportFormats: {
      custom: async () => [{ filename: 'result.custom', content: new Uint8Array([1]) }],
    },
    mimeTypes: { custom: 'application/x-custom' },
  };
}
describe('scoped format registry', () => {
  it('isolates registration between workspaces and supports codecs unknown to the core', async () => {
    const first = new FormatRegistry();
    const second = new FormatRegistry();
    const release = first.register(codec());
    expect(second.getFormatForExtension('custom')).toBeUndefined();
    const source = new TopologySource('data', { formats: first });
    await source.setData({ filename: 'test.custom', content: new Uint8Array([1]) });
    expect(source.getDataset()).toBe(dataset);
    expect((await source.export({ format: 'custom' })).type).toBe('application/x-custom');
    release();
    expect(first.list()).toEqual([]);
  });
  it('rejects pending reads on unload without waiting for the codec to finish', async () => {
    const formats = new FormatRegistry();
    let finish!: (value: typeof dataset) => void;
    const release = formats.register({
      ...codec(),
      importBinary: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    const source = new TopologySource('data', { formats });
    const read = source.setData({ filename: 'test.custom', content: new Uint8Array([1]) });
    const rejection = expect(read).rejects.toMatchObject({ name: 'AbortError' });
    release();
    await rejection;
    finish(dataset);
    await Promise.resolve();
    expect(source.getDataset()).toBeUndefined();
  });
  it('participates in the normal plugin lifecycle', async () => {
    const runtime = new Context();
    runtime.plugin(formatsPlugin);
    const feature = runtime.plugin(formatPlugin(codec()));
    await settleContext(runtime);
    expect(runtime.formats.list()).toHaveLength(1);
    await feature.dispose();
    expect(runtime.formats.list()).toEqual([]);
    await runtime.fiber.dispose();
  });
});
