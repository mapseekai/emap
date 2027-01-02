export interface IconMetrics {
  rect: readonly [number, number, number, number];
  size: readonly [number, number];
  anchor: readonly [number, number];
  offset: readonly [number, number];
  angle: number;
  bounds: [number, number, number, number];
  radius: number;
}

export interface IconAsset {
  image: CanvasImageSource;
  width: number;
  height: number;
  bytes: number;
  close(): void;
}
export interface PointIcon extends IconMetrics {
  asset: IconAsset;
  color: [number, number, number, number];
  tint?: string;
}
