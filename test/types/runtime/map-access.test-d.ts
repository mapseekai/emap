import { expectTypeOf } from 'vitest';
import type { Emap } from '../../../src';
import type {
  CancellationSignal,
  Dataset,
  MapAccess,
  RasterDataset,
  ReplacementRequest,
  RunOptions,
  VectorDataset,
} from '../../../src/runtime/contracts';

expectTypeOf<Emap>().toMatchTypeOf<MapAccess>();
expectTypeOf<Dataset>().toEqualTypeOf<VectorDataset | RasterDataset>();
expectTypeOf<AbortSignal>().toMatchTypeOf<CancellationSignal>();
expectTypeOf<AbortSignal>().toMatchTypeOf<NonNullable<RunOptions['signal']>>();
expectTypeOf<AbortSignal>().toMatchTypeOf<NonNullable<ReplacementRequest['signal']>>();
