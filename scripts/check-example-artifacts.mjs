#!/usr/bin/env node
import { resolve } from 'node:path';
import { checkMapLibreWorkerArtifacts, parseRootArg } from './api-example-utils.mjs';

await checkMapLibreWorkerArtifacts(resolve(parseRootArg(), 'packages/examples/dist'));
