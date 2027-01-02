import { it, expect } from 'vitest';
import { CRSDefinitions } from '../../domain/geo/crs/crs';
import { DisplayCamera } from './camera';

it.each([
  [0, 0],
  [0, 200],
  [200, 0],
])('fits the first observed nonzero box from a %d by %d mount', (width, height) => {
  const camera = new DisplayCamera(CRSDefinitions.WGS84, width, height);
  camera.setExtent([0, 0, 2, 2], true);
  expect(camera.resize(0, 200)).toBe(false);
  expect(camera.resize(400, 200)).toBe(true);
  expect(camera.extent).toEqual([-1, 0, 3, 2]);
  expect(camera.zoom).toBe(0);
  camera.pan(30, 30);
  camera.reset();
  expect(camera.extent).toEqual([-1, 0, 3, 2]);
  const state = camera.state;
  camera.resize(0, 0);
  camera.resize(600, 400);
  expect(camera.state).toEqual(state);
});

it('retains a newer fit or explicit camera without losing the hidden initial extent', () => {
  for (const jump of [false, true]) {
    const camera = new DisplayCamera(CRSDefinitions.WGS84, 0, 0);
    camera.setExtent([0, 0, 2, 2], true);
    camera.setExtent([10, 10, 11, 11]);
    if (jump) camera.jumpTo({ center: [1, 2], scale: 20 });
    camera.resize(200, 200);
    expect(camera.state).toEqual(
      jump ? { center: [1, 2], scale: 20 } : { center: [10.5, 10.5], scale: 200 },
    );
    camera.reset();
    expect(camera.extent).toEqual([0, 0, 2, 2]);
  }
});

it('retains center and CSS scale on resize, then rebases reset and level of detail independently', () => {
  const camera = new DisplayCamera(CRSDefinitions.WGS84, 800, 400);
  camera.setExtent([-20, -10, 20, 10], true);
  camera.zoomAt([400, 200], 2);
  expect(camera.zoom).toBeCloseTo(1);
  const before = camera.state;
  camera.resize(900, 600);
  expect(camera.state).toEqual(before);
  const newHome = camera.extent;
  camera.resetInitial();
  expect(camera.zoom).toBeCloseTo(0);
  camera.pan(20, -50);
  camera.reset();
  expect(camera.extent).toEqual(newHome);
  expect(() => camera.setExtent([0, 0, 0, 0], true)).toThrow();
  expect(camera.extent).toEqual(newHome);
});
