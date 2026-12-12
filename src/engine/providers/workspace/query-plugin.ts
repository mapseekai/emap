import type { Plugin } from 'cordis';
import type { CacheContract } from '../../../runtime/services/contracts/cache';
import { QueryServiceImpl } from './query';

const cacheMethods = [
  '_getLayerArcIds',
  'prebuildSpatialIndex',
  'clearSpatialIndex',
  '_clearSpatialIndexesForSources',
  '_invalidateShapeCachesForSources',
  '_invalidateAllShapeCaches',
  'dispose',
] as const satisfies readonly (keyof CacheContract)[];

const queryMethods = [
  'setFeatureMaskProvider',
  'setPointLodProvider',
  'prebuildForRendering',
  'getRenderCandidates',
  'query',
  'clear',
] as const satisfies readonly (keyof CacheContract['_featureQuery'])[];

function validateCacheProvider(cache: CacheContract): void {
  const query = cache?._featureQuery;
  const missing = [
    ...cacheMethods.filter((method) => typeof cache?.[method] !== 'function'),
    ...queryMethods
      .filter((method) => typeof query?.[method] !== 'function')
      .map((method) => `_featureQuery.${method}`),
  ];
  if (missing.length > 0)
    throw new TypeError(`provider.cache is missing CacheContract methods ${missing.join(', ')}`);
}

export const queryPlugin: Plugin.Object = {
  name: 'provider.query',
  inject: ['cache', 'document', 'layers', 'selection'],
  provide: ['query'],
  apply(ctx) {
    ctx.effect(function* () {
      const cache = ctx.cache;
      validateCacheProvider(cache);
      const value = new QueryServiceImpl({
        cache,
        document: ctx.document,
        layers: ctx.layers,
        selection: ctx.selection,
      });
      yield ctx.effect(() => () => value.dispose());
      yield ctx.provide('query', value);
    });
  },
};
