import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TopologySource } from '../../src/domain/source/topology-source';
import type { MapshaperDataset } from '../../src/shared/types/mapshaper-types';
import {
  DefaultMapshaperAdapter,
  getDefaultMapshaperAdapter,
  type MapshaperAdapter,
} from '../../src/integrations/mapshaper/adapter';

const FIXTURES_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', 'fixtures');

export function createTestAdapter(overrides: Partial<MapshaperAdapter>): MapshaperAdapter {
  return Object.assign(new DefaultMapshaperAdapter(), overrides);
}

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

export async function buildFixtureSource(
  fixtureName: string,
  sourceId = 'fixture',
): Promise<TopologySource> {
  const source = new TopologySource(sourceId);
  return new Promise<TopologySource>((resolveCb, reject) => {
    const cleanup = () => {
      source.off('data', onData);
      source.off('error', onError);
    };
    const onData = () => {
      cleanup();
      resolveCb(source);
    };
    const onError = (e: { error?: unknown }) => {
      cleanup();
      reject(e?.error ?? e);
    };
    source.on('data', onData);
    source.on('error', onError);
    void source.setData({ filename: fixtureName, content: loadFixtureBytes(fixtureName) });
  });
}
