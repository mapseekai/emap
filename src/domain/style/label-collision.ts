import type { Box, LabelPose } from './label-frame';

export class LabelCollisionGrid {
  private cells = new Map<string, Box[]>();
  private keys(b: Box): string[] {
    const keys: string[] = [];
    for (let y = Math.floor(b[1] / 64); y <= Math.floor(b[3] / 64); y++)
      for (let x = Math.floor(b[0] / 64); x <= Math.floor(b[2] / 64); x++) keys.push(`${x}:${y}`);
    return keys;
  }
  collides(box: Box): boolean {
    return this.keys(box).some((k) =>
      this.cells
        .get(k)
        ?.some((b) => b[0] < box[2] && b[2] > box[0] && b[1] < box[3] && b[3] > box[1]),
    );
  }
  insert(box: Box): void {
    for (const k of this.keys(box)) {
      const list = this.cells.get(k) ?? [];
      list.push(box);
      this.cells.set(k, list);
    }
  }
}
export function poseBounds(pose: LabelPose, width: number, height: number, padding: number): Box {
  const c = Math.abs(Math.cos(pose.angle)),
    s = Math.abs(Math.sin(pose.angle));
  const x = (c * width + s * height) / 2 + padding,
    y = (s * width + c * height) / 2 + padding;
  return [pose.x - x, pose.y - y, pose.x + x, pose.y + y];
}
