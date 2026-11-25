/**
 * Expose `globalThis.mapshaper` for the main and worker bundles.
 * Load browser-shim first because Mapshaper resolves `window.modules`
 * polyfills during module evaluation.
 */
import './browser-shim';
import 'mapshaper';
import mapshaper from 'mapshaper';

(globalThis as unknown as { mapshaper: unknown }).mapshaper = mapshaper;
