import { describe, expect, it } from 'vitest';
import {
  createStyleRequestResourceOwners,
  findStyleResourceOwner,
  wrapStyleTransformRequest,
} from './style-resource-owners';

function tileRequest() {
  const resourceOwners = createStyleRequestResourceOwners();
  resourceOwners.resourceUrls.set('https://tiles.example.test/{z}/{x}/{y}.pbf', 'roads');
  return { resourceOwners };
}

function tileUrl(x: number): string {
  return `https://tiles.example.test/13/${x}/0.pbf`;
}

describe('MapLibre style resource owners', () => {
  it('attributes unchanged tiles from the template without retaining request URLs', () => {
    const request = tileRequest();
    const plain = wrapStyleTransformRequest(undefined, () => [request]);
    const withHeaders = wrapStyleTransformRequest(
      (url) => ({ url, headers: { 'X-Test': 'test' } }),
      () => [request],
    );
    for (let tile = 0; tile < 512; tile++) {
      void plain(tileUrl(tile), 'Tile');
      void withHeaders(tileUrl(tile), 'Tile');
    }

    expect(request.resourceOwners.runtimeUrls.size).toBe(0);
    expect(findStyleResourceOwner(request.resourceOwners, { url: tileUrl(511) }, new Error())).toBe(
      'roads',
    );
  });

  it('bounds transformed aliases while keeping recent requests attributed', () => {
    const request = tileRequest();
    const rewriteUrl = (url: string) => `${url}?token=example`;
    const transform = wrapStyleTransformRequest(
      (url) => ({ url: rewriteUrl(url) }),
      () => [request],
    );
    for (let tile = 0; tile < 4_100; tile++) void transform(tileUrl(tile), 'Tile');

    expect(request.resourceOwners.runtimeUrls.size).toBe(4_096);
    const ownerForTile = (x: number) =>
      findStyleResourceOwner(request.resourceOwners, { url: rewriteUrl(tileUrl(x)) }, new Error());
    expect(ownerForTile(0)).toBeUndefined();
    expect(ownerForTile(4_099)).toBe('roads');
  });

  it('does not retain a transformed alias after its style request is replaced', async () => {
    const original = tileRequest();
    const replacement = tileRequest();
    let current = original;
    const pending = Promise.withResolvers<{ url: string }>();
    const transform = wrapStyleTransformRequest(
      () => pending.promise,
      () => [current],
    );
    const result = transform(tileUrl(0), 'Tile');
    current = replacement;
    pending.resolve({ url: `${tileUrl(0)}?token=example` });
    await result;

    expect(original.resourceOwners.runtimeUrls.size).toBe(0);
    expect(replacement.resourceOwners.runtimeUrls.size).toBe(0);
  });
});
