import { afterEach, expect, it, vi } from 'vitest';
import type { RenderPassStage } from '../../../src/engine/rendering/source-order';
import { GeoTIFFReader } from '../../../src/integrations/geotiff/reader';
import { rasterPlugin } from '../../../src/runtime/plugins/raster/plugin';
import type { RenderPass } from '../../../src/runtime/services/contracts/render-pass';
import { createTestMap } from '../../utils/plugin-test-map';
import { makeRasterFixture } from '../../utils/raster-fixture';

afterEach(() => vi.unstubAllGlobals());

it('keeps the raster planner registered only while the provider owns sources', async () => {
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  const map = await createTestMap();
  try {
    const passes = new Map<RenderPass, RenderPassStage>();
    vi.spyOn(map.ctx.render, 'registerPass').mockImplementation((pass, stage = 'before-layers') => {
      passes.set(pass, stage);
      return () => {
        passes.delete(pass);
      };
    });
    const stages = () => [...passes.values()];
    const provider = map.ctx.use(rasterPlugin());
    await provider;
    const raster = map.ctx.raster;
    const open = (id: string) => GeoTIFFReader.open(new File([makeRasterFixture()], `${id}.tif`));

    expect(stages()).toEqual([]);
    raster.addSource('lower', await open('lower'));
    expect(stages()).toEqual(['before-layers', { sourceId: 'lower' }]);
    raster.addSource('upper', await open('upper'));
    raster.moveLayer('lower');
    expect(stages()).toEqual(['before-layers', { sourceId: 'upper' }, { sourceId: 'lower' }]);
    raster.remove('upper');
    raster.setVisibility('lower', false);
    expect(stages()).toEqual(['before-layers', { sourceId: 'lower' }]);
    raster.remove('lower');
    expect(stages()).toEqual([]);

    const reopened = await open('lower');
    const dispose = vi.spyOn(reopened, 'dispose');
    raster.addSource('lower', reopened);
    expect(stages()).toEqual(['before-layers', { sourceId: 'lower' }]);
    await provider.dispose();
    expect(dispose).toHaveBeenCalledOnce();
    expect(stages()).toEqual([]);
  } finally {
    await map.dispose();
  }
});
