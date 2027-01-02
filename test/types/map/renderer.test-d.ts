import { Emap, type EmapOptions, type Renderer } from '../../../src';
declare const map: Emap;
const backend: Renderer = map.getRenderer();
for (const renderer of ['canvas2d', 'webgl2', 'webgpu'] as const) {
  const options = { container: 'map', renderer, gpuMeshBudgetBytes: 0 } satisfies EmapOptions;
  void Emap.create(options);
}
const stats = map.rendering.stats();
const submit: number | undefined = stats.cpuSubmitMs;
const gpu: readonly number[] | undefined = stats.gpuTimings;
const evictions: number | undefined = stats.evictions;
map.rendering.enableTiming(true);
void [backend, submit, gpu, evictions];
// @ts-expect-error GPU cache budgets are byte counts
void Emap.create({ container: 'map', gpuMeshBudgetBytes: '32MiB' });
void Emap.create({ container: 'map', limits: { maxInputBytes: 2 ** 33 } });
// @ts-expect-error import limits use byte counts
void Emap.create({ container: 'map', limits: { maxInputBytes: '8GiB' } });
// @ts-expect-error a renderer is a declared backend identifier
void Emap.create({ container: 'map', renderer: 'webgl' });
// @ts-expect-error CPU submission time can be unavailable
const elapsed: number = stats.cpuSubmitMs;
void elapsed;
// @ts-expect-error counters are read-only
stats.frames++;
