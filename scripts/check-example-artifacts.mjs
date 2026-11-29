#!/usr/bin/env node
import { lstat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import manifest from '../package.json' with { type: 'json' };
import { checkMapLibreWorkerArtifacts, parseRootArg } from './api-example-utils.mjs';

const dist = resolve(parseRootArg(), 'packages/examples/dist');
await checkMapLibreWorkerArtifacts(dist);

for (const path of manifest.files) {
  if (!/^dist\/emap(?:-[^/]+)?-worker\.js$/.test(path)) continue;
  const name = basename(path);
  const file = await lstat(resolve(dist, name));
  if (!file.isFile() || file.size === 0) {
    throw new Error(`Built eMAP Worker must be a non-empty file: ${name}`);
  }
}
