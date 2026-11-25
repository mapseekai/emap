export function projectPointOnSegment(
  p: [number, number],
  a: [number, number],
  b: [number, number],
): { point: [number, number]; dist: number } {
  const ax = a[0],
    ay = a[1];
  const bx = b[0],
    by = b[1];
  const px = p[0],
    py = p[1];
  const abx = bx - ax;
  const aby = by - ay;
  const ab2 = abx * abx + aby * aby;
  if (ab2 === 0) {
    const dx = px - ax;
    const dy = py - ay;
    return { point: [ax, ay], dist: Math.hypot(dx, dy) };
  }
  const apx = px - ax;
  const apy = py - ay;
  let t = (apx * abx + apy * aby) / ab2;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const cx = ax + t * abx;
  const cy = ay + t * aby;
  return { point: [cx, cy], dist: Math.hypot(px - cx, py - cy) };
}
