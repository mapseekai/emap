import { build } from 'esbuild';
import { installCanvasReadback } from './fixtures/canvas-readback.mjs';
import { join } from 'node:path';
import { stat } from 'node:fs/promises';
import { test, expect } from '@playwright/test';
const deviceFixture = (
  await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
    import { GpuRenderer } from './src/integrations/luma/gpu-renderer';
    import { AffineTransform } from './src/domain/geo/transform';
    window.makePixelFixture=async backend=>{
      const canvas=document.body.appendChild(document.createElement('canvas'));
      const errors=window.pixelErrors=[];
      const gpu=await GpuRenderer.create(canvas,()=>{},error=>errors.push(error.message),backend==='webgl2'?'webgl':'webgpu');
      gpu.resize(256,192,1);
      window.pixelTransform=new AffineTransform(32,-32,0,192);
      window.pixelRenderer=gpu;
      window.pixelInput={
        rawPixels:true,
        prepareRasterImage(bytes,width,height,opaque=false){
          const image=new ImageData(bytes.slice(),width,height);
          if(this.rawPixels&&(opaque||bytes.every((value,i)=>i%4!==3||value===0||value===255))){
            if(!opaque)for(let i=3;i<image.data.length;i+=4)if(!image.data[i])image.data[i-1]=image.data[i-2]=image.data[i-3]=0;
            return image;
          }
          const backing=document.createElement('canvas');backing.width=width;backing.height=height;
          backing.getContext('2d').putImageData(image,0,0);return backing;
        }
      };
    };
  `,
    },
    bundle: true,
    format: 'iife',
    platform: 'browser',
    write: false,
  })
).outputFiles[0].text;
for (const renderer of ['webgl2', 'webgpu'])
  test(`${renderer}: direct RGBA and alpha compatibility preserve Canvas pixels with odd row widths`, async ({
    page,
  }, info) => {
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });
    await page.route('**/native-pixel.html', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }),
    );
    await page.goto('/native-pixel.html');
    await page.addScriptTag({ content: deviceFixture });
    await page.evaluate((renderer) => makePixelFixture(renderer), renderer);
    const result = await page.evaluate(async () => {
      const g = pixelRenderer,
        raster = pixelInput;
      raster.rawPixels = true;
      const initialPixels = g.stats.pixelTextureUploads;
      const comparisons = [],
        representations = [],
        textureComparisons = [];
      for (const continuous of [false, true]) {
        const rgba = new Uint8ClampedArray(5 * 3 * 4);
        for (let y = 0; y < 3; y++)
          for (let x = 0; x < 5; x++)
            rgba.set(
              [
                40 + x * 35,
                20 + y * 75,
                210 - x * 20,
                x === 2 && y === 1 ? 0 : continuous && x === 1 ? 128 : 255,
              ],
              (y * 5 + x) * 4,
            );
        const reference = new ImageData(rgba, 5, 3),
          canvas = document.createElement('canvas');
        canvas.width = 5;
        canvas.height = 3;
        canvas.getContext('2d').putImageData(reference, 0, 0);
        const image = raster.prepareRasterImage(rgba, 5, 3);
        representations.push({ continuous, pixels: 'data' in image });
        async function capture(pixels, smoothing, opacity) {
          g.begin(pixelTransform);
          g.drawImage(
            pixels ? image : canvas,
            [1, 1, 7, 5],
            opacity,
            smoothing,
            [1.3, 1.1, 6.7, 4.9],
            true,
          );
          g.end();
          const bitmap = await createImageBitmap(g.canvas),
            copy = document.createElement('canvas');
          copy.width = bitmap.width;
          copy.height = bitmap.height;
          const ctx = copy.getContext('2d');
          ctx.drawImage(bitmap, 0, 0);
          bitmap.close();
          return ctx.getImageData(0, 0, copy.width, copy.height).data;
        }
        for (const smoothing of [false, true])
          for (const opacity of [1, 0.55]) {
            const a = await capture(false, smoothing, opacity),
              b = await capture(true, smoothing, opacity);
            let max = 0,
              alphaMax = 0,
              changed = 0;
            for (let i = 0; i < a.length; i++) {
              const d = Math.abs(a[i] - b[i]);
              if (i % 4 === 3) alphaMax = Math.max(alphaMax, d);
              else max = Math.max(max, d);
              if (d) changed++;
            }
            comparisons.push({ continuous, smoothing, opacity, max, alphaMax, changed });
          }
        if (g.backend === 'webgl') {
          const gl = g.device.gl,
            previous = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING),
            framebuffer = gl.createFramebuffer(),
            texels = [];
          try {
            gl.bindFramebuffer(gl.READ_FRAMEBUFFER, framebuffer);
            for (const source of [canvas, image]) {
              gl.framebufferTexture2D(
                gl.READ_FRAMEBUFFER,
                gl.COLOR_ATTACHMENT0,
                gl.TEXTURE_2D,
                g.images.get(source).texture.handle,
                0,
              );
              if (gl.checkFramebufferStatus(gl.READ_FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
                throw new Error('Unreadable image texture');
              const bytes = new Uint8Array(5 * 3 * 4);
              gl.readPixels(0, 0, 5, 3, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
              texels.push(bytes);
            }
            textureComparisons.push({
              continuous,
              equal: texels[0].every((value, i) => value === texels[1][i]),
            });
          } finally {
            gl.bindFramebuffer(gl.READ_FRAMEBUFFER, previous);
            gl.deleteFramebuffer(framebuffer);
          }
        }
        const warm = g.stats.textureUploads;
        await capture(true, false, 1);
        if (g.stats.textureUploads !== warm) throw new Error('Immutable pixels were reuploaded');
        g.forgetImage(image);
        g.forgetImage(canvas);
        canvas.width = canvas.height = 0;
        if (!('data' in image)) image.width = image.height = 0;
      }
      const bytes = new Uint8ClampedArray(256 * 256 * 4);
      for (let i = 0; i < bytes.length; i += 4) bytes.set([180, 70, 30, 255], i);
      const preparation = [];
      for (const direct of [false, true, true, false]) {
        raster.rawPixels = direct;
        const start = performance.now();
        for (let i = 0; i < 100; i++) {
          const image = raster.prepareRasterImage(bytes, 256, 256, true);
          if (!('data' in image)) image.width = image.height = 0;
        }
        preparation.push({
          direct,
          preclassified: true,
          iterations: 100,
          totalMs: performance.now() - start,
        });
      }
      const pixelUploads = g.stats.pixelTextureUploads - initialPixels;
      const uploadBurst = [];
      for (const direct of [false, true, true, false]) {
        raster.rawPixels = direct;
        await g.waitForIdle();
        const start = performance.now();
        for (let i = 0; i < 60; i++) {
          const image = raster.prepareRasterImage(bytes, 256, 256, true);
          g.begin(pixelTransform);
          g.drawImage(image, [1, 1, 7, 5], 1, false, undefined, true);
          g.end();
          g.forgetImage(image);
          if (!('data' in image)) image.width = image.height = 0;
        }
        const cpuMs = performance.now() - start;
        await g.waitForIdle();
        uploadBurst.push({
          direct,
          preclassified: true,
          iterations: 60,
          cpuMs,
          completedMs: performance.now() - start,
        });
      }
      return {
        comparisons,
        representations,
        textureComparisons,
        preparation,
        uploadBurst,
        pixelUploads,
        pipelines: g.memoryStats.pipelines,
      };
    });
    console.log('PIXEL_UPLOAD', renderer, JSON.stringify(result));
    for (const c of result.textureComparisons) expect(c.equal, JSON.stringify(c)).toBe(true);
    for (const c of result.comparisons) {
      // WebGL linear filtering may round imported Canvas textures one RGBA8 step
      // differently from typed-array textures. Uploaded texels remain byte-identical.
      const tolerance = renderer === 'webgl2' && c.smoothing ? 1 : 0;
      expect(c.alphaMax, JSON.stringify(c)).toBeLessThanOrEqual(tolerance);
      expect(c.max, JSON.stringify(c)).toBeLessThanOrEqual(tolerance);
    }
    expect(result.representations).toEqual([
      { continuous: false, pixels: true },
      { continuous: true, pixels: false },
    ]);
    expect(result.pixelUploads).toBe(1);
    expect(result.pipelines).toBe(15);
    await page.screenshot({ path: info.outputPath('pixel-upload.png') });
    const released = await page.evaluate(async () => {
      const g = pixelRenderer;
      await g.dispose();
      return g.memoryStats;
    });
    expect(released.nominalKnownGpuBytes).toBe(0);
    expect(errors).toEqual([]);
    expect(await page.evaluate(() => pixelErrors)).toEqual([]);
    await info.attach('pixel-upload', {
      body: JSON.stringify(result, null, 2),
      contentType: 'application/json',
    });
  });

const realDirectory = process.env.EMAP_BENCHMARK_DATA_DIR;
for (const renderer of ['webgl2', 'webgpu'])
  for (const name of [
    'GJ_COG_zip.tif',
    'SVN3-01_20250814_L2D0000203064_01_6112500050210001/SVN3-01_20250814_L2D0000203064_01_6112500050210001-FUS.tiff',
  ])
    test(`${renderer}: formal native raster cache preserves uploaded pixels on replay for ${name}`, async ({
      page,
    }, info) => {
      test.skip(!realDirectory, 'Requires authorized original TIFF files.');
      test.setTimeout(180000);
      const file = join(realDirectory, name),
        before = await stat(file),
        errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('console', (m) => {
        if (m.type() === 'error') errors.push(m.text());
      });
      await installCanvasReadback(page);
      await page.goto(
        '/mapseekai/emap/examples/geotiff-viewer/?parameters=open&renderer=' + renderer,
      );
      await expect(page.locator('#levels')).toHaveText('4');
      await page.locator('#file-input').setInputFiles(file);
      try {
        await stat(file + '.ovr');
        await page.locator('#overview-input').setInputFiles(file + '.ovr');
      } catch {}
      await page.locator('#load').click();
      await expect
        .poll(() => page.evaluate(() => geotiffDemo.loading), { timeout: 120000 })
        .toBe(false);
      expect(await page.evaluate(() => geotiffDemo.error)).toBeNull();
      await expect
        .poll(() => page.evaluate(() => geotiffDemo.processing()?.renderedTiles ?? 0), {
          timeout: 120000,
        })
        .toBeGreaterThan(0);
      await expect
        .poll(
          () =>
            page.evaluate(() => {
              const s = geotiffDemo.stats();
              return s.activeReads + s.queuedReads + s.pendingFrames;
            }),
          { timeout: 120000 },
        )
        .toBe(0);
      const result = await page.evaluate(async () => {
        const map = geotiffDemo.map,
          r = map.raster;
        const snapshot = () => ({
          gpu: map.rendering.stats(),
          raster: r.getStats(),
          processing: r.getProcessingStats(geotiffDemo.currentId),
        });
        async function capture() {
          map.rendering.requestRender();
          await new Promise((resolve) => map.once('render', resolve));
          return readCanvasPixels(map.getContainer().querySelector('canvas[data-renderer]'));
        }
        const reference = await capture();
        const before = snapshot();
        let painted = 0;
        for (let i = 3; i < reference.length; i += 4) if (reference[i]) painted++;
        const control = await capture();
        let changed = 0;
        for (let i = 0; i < reference.length; i++) if (reference[i] !== control[i]) changed++;
        return {
          filename: geotiffDemo.metadata.filename,
          rawTiles: before.raster.presentedTiles,
          painted,
          changed,
          before,
          after: snapshot(),
        };
      });
      expect(result.filename).toBe(name.split('/').at(-1));
      expect(result.rawTiles).toBeGreaterThan(0);
      expect(result.painted).toBeGreaterThan(1000);
      expect(result.changed).toBe(0);
      expect(result.before.processing.renderedTiles).toBeGreaterThan(0);
      expect(result.before.raster.readRequests).toBe(result.after.raster.readRequests);
      await page.screenshot({ path: info.outputPath('formal-real-pixels.png') });
      const released = await page.evaluate(async () => {
        const { map } = geotiffDemo,
          rendering = map.rendering,
          canvas = map.getContainer().querySelector('canvas[data-renderer]');
        await map.dispose();
        let reason;
        try {
          rendering.stats();
        } catch (error) {
          reason = error.code;
        }
        return { reason, attached: canvas.isConnected, size: [canvas.width, canvas.height] };
      });
      expect(released.reason).toMatch(/^(?:SERVICE|SCOPE)_DISPOSED$/);
      expect(released).toMatchObject({ attached: false, size: [0, 0] });
      await expect.poll(() => page.workers().length).toBe(0);
      expect(errors).toEqual([]);
      const after = await stat(file);
      expect(after.size).toBe(before.size);
      expect(after.mtimeMs).toBe(before.mtimeMs);
      await info.attach('formal-real-pixels', {
        body: JSON.stringify(result, null, 2),
        contentType: 'application/json',
      });
    });
