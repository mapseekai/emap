// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';

it('resolves backend subpaths and their shaders to the same luma release', () => {
  const coreManifest = new URL('../package.json', import.meta.resolve('@luma.gl/core'));
  for (const name of ['@luma.gl/core/webgl', '@luma.gl/core/webgpu']) {
    expect(new URL('../../package.json', import.meta.resolve(name))).toEqual(coreManifest);
  }
  const resolve = createRequire(coreManifest).resolve;
  const shadersManifest = new URL('../package.json', pathToFileURL(resolve('@luma.gl/shaders')));
  expect(JSON.parse(readFileSync(shadersManifest, 'utf8')).version).toBe(
    JSON.parse(readFileSync(coreManifest, 'utf8')).version,
  );
});

it('forwards GL state changes after creating a replacement device on the same context', async () => {
  const { WebGLStateTracker } = await import('@luma.gl/core/webgl');
  let calls = 0;
  let enabled = false;
  const gl = {
    enable: (_cap: number) => {
      calls++;
      enabled = true;
    },
    useProgram: () => {},
    deleteFramebuffer: () => {},
    deleteRenderbuffer: () => {},
    deleteVertexArray: () => {},
    getExtension: () => null,
    getParameter: () => false,
    isEnabled: (cap: number) => cap === 3042 && enabled,
  } as unknown as WebGL2RenderingContext;
  const tracker = new WebGLStateTracker(gl);
  tracker.trackState(gl, { copyState: false });
  gl.enable(3042);
  expect(calls).toBe(1);
  // Browser context restoration resets native GL state; the wrapper object survives.
  enabled = false;
  expect(WebGLStateTracker.get(gl)).toBe(tracker);
  tracker.trackState(gl, { copyState: true });
  gl.enable(3042);
  expect(calls).toBe(2);
});
