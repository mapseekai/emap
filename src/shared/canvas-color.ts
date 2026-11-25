/** Read a CSS color using the caller's one-pixel canvas and fallback color. */
export function sampleCanvasColor(
  ctx: CanvasRenderingContext2D,
  color: string,
  fallback: string,
): [number, number, number, number] {
  ctx.clearRect(0, 0, 1, 1);
  ctx.fillStyle = fallback;
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, 1, 1);
  const rgba = ctx.getImageData(0, 0, 1, 1).data;
  return [rgba[0] / 255, rgba[1] / 255, rgba[2] / 255, rgba[3] / 255];
}
