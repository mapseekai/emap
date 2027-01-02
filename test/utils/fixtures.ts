import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MapshaperDataset } from '../../src/shared/types/mapshaper-types';
import { getDefaultMapshaperAdapter } from '../../src/integrations/mapshaper/adapter';

const FIXTURES_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', 'fixtures');

export function loadFixtureBytes(name: string): Uint8Array {
  if (name.includes('..') || name.startsWith('/')) {
    throw new Error(`loadFixtureBytes: invalid name ${name}`);
  }
  const path = resolve(FIXTURES_DIR, name);
  return new Uint8Array(readFileSync(path));
}

export function loadFixtureText(name: string): string {
  return new TextDecoder().decode(loadFixtureBytes(name));
}

export async function loadFixtureDataset(name: string): Promise<MapshaperDataset> {
  const bytes = loadFixtureBytes(name);
  const inputFiles: Record<string, Uint8Array | string> = { [name]: bytes };
  return getDefaultMapshaperAdapter().runImport(`-i "${name}"`, inputFiles);
}
