import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initParquetWasm, setParquetWasm } from './parquet-wasm-loader';

vi.mock('parquet-wasm', async () => {
  const mod = await import('parquet-wasm/esm');
  return { ...mod, default: vi.fn(mod.default) };
});

describe('initParquetWasm', () => {
  afterEach(() => setParquetWasm(null));

  it('retries after an invalid binary and shares the next initialization', async () => {
    const require = createRequire(import.meta.url);
    const wasmInput = await readFile(require.resolve('parquet-wasm/esm/parquet_wasm_bg.wasm'));
    const { default: wasmInit } = await import('parquet-wasm');

    await expect(initParquetWasm({ wasmInput: Uint8Array.of(0) })).rejects.toBeInstanceOf(
      WebAssembly.CompileError,
    );
    const [first, second] = await Promise.all([
      initParquetWasm({ wasmInput }),
      initParquetWasm({ wasmInput: Uint8Array.of(0) }),
    ]);
    expect(first).toBe(second);
    expect(first.readParquet).toBeTypeOf('function');
    expect(wasmInit).toHaveBeenCalledTimes(2);
    expect(await initParquetWasm()).toBe(first);
    expect(wasmInit).toHaveBeenCalledTimes(2);
  });
});
