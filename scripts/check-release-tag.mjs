#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const tag = process.argv[2];
if (tag !== `v${version}`) {
  throw new Error(`Release tag must match package version v${version}`);
}

const commit = (ref) => execFileSync('git', ['rev-parse', '--verify', ref], { encoding: 'utf8' }).trim();
if (commit('HEAD') !== commit(`refs/tags/${tag}^{commit}`)) {
  throw new Error(`The checkout does not match the release tag ${tag}`);
}
