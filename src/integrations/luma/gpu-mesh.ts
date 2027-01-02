import type { Buffer, VertexArray } from '@luma.gl/core';
import type { GeometrySlice } from './buffer-pages';
import type { GeometryBuffer } from '../../domain/geometry/mesh';

export interface GpuMesh {
  kind: GeometryBuffer['kind'];
  buffer: Buffer;
  indices?: Buffer;
  indexBytes?: 2 | 4;
  compactStroke?: boolean;
  compactStrokeXY?: boolean;
  solidPath?: GeometryBuffer['solidPath'];
  pageSlice?: GeometrySlice;
  firstInstance?: number;
  firstIndex?: number;
  logicalCount?: number;
  polygon?: GeometryBuffer['polygon'];
  count: number;
  bytes: number;
  vertexArray?: VertexArray;
  circleVertexArray?: VertexArray;
  iconVertexArray?: VertexArray;
  pathMsaaVertexArray?: VertexArray;
  rangeVertexArrays?: Map<string, VertexArray>;
}

export const EMPTY_MESH_DRAW_COUNTS = {
  drawCalls: 0,
  pathMsaaDraws: 0,
  pathFrameCandidates: 0,
  pathFrameSubmitted: 0,
  fillFrameCandidates: 0,
  fillFrameSubmitted: 0,
  fillFramePaddingTriangles: 0,
};

export type MeshDrawCounts = typeof EMPTY_MESH_DRAW_COUNTS;
