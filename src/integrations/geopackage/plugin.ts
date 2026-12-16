import type { Component } from 'cordis';
import type { DatasetFormatPlugin } from '../../runtime/services/formats';
import { createAbortScope } from '../../shared/abort-scope';
import { importGeoPackage } from './import';
import { importGeoPackageInWorker } from './worker';
import type { GeoPackagePluginOptions } from './types';

/** Explicit vector format registration, owned by a native Cordis Fiber. */
export function geoPackagePlugin(options: GeoPackagePluginOptions = {}): Component.Object {
  return {
    name: 'feature.format.geopackage',
    inject: ['formats'],
    apply(ctx) {
      const controller = new AbortController();
      ctx.effect(function* () {
        const scope = createAbortScope([controller.signal, options.signal]);
        yield () => {
          controller.abort(new DOMException('GeoPackage plugin unloaded', 'AbortError'));
          scope.dispose();
        };
        const codec: DatasetFormatPlugin = {
          name: 'geopackage',
          extensions: ['gpkg'],
          exportFormats: {},
          async importBinary(content, filename) {
            scope.signal.throwIfAborted();
            const config = { ...options, signal: scope.signal };
            const dataset = options.workerUrl
              ? await importGeoPackageInWorker(content, { ...config, workerUrl: options.workerUrl })
              : await importGeoPackage(content, config);
            scope.signal.throwIfAborted();
            dataset.info.input_files = [filename];
            return dataset;
          },
        };
        yield ctx.effect(() => ctx.formats.register(codec));
      });
    },
  };
}
