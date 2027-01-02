import { expect, it } from 'vitest';
import { ComputeMemory } from '../../compute/memory';
import { captureRequest } from './decode';

it('counts a windowed raster file against import limits without reserving a full heap copy', () => {
  const file = new File([], 'large.tif');
  const size = 2 ** 31 + 1;
  Object.defineProperty(file, 'size', { value: size });
  const memory = new ComputeMemory(1024);
  const request = { entry: { id: 'large', type: 'raster' as const, data: file } };
  expect(() => captureRequest(request, memory, size - 1)).toThrow(/import budget/);
  const captured = captureRequest(request, memory, size);
  expect(captured.sizes).toEqual([size]);
  captured.release();
  expect(memory.stats.used).toBe(0);
});
