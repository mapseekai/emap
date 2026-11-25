import type { GeometryJob } from '../../engine/rendering/luma/geometry-jobs';

export function sameArray(
  a: ArrayLike<number> | undefined,
  b: ArrayLike<number> | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
export function sameJob(a: GeometryJob, b: GeometryJob): boolean {
  return sameArray(a.members, b.members) && sameArray(a.components, b.components);
}
export function hashJob(job: GeometryJob): number {
  let h = 2166136261;
  for (const a of [job.members, job.components]) {
    h = Math.imul(h ^ (a?.length ?? 0), 16777619);
    if (a) for (const n of a) h = Math.imul(h ^ n, 16777619);
  }
  return h >>> 0;
}
