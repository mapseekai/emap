export function quantileBreaks(sorted: readonly number[], classes: number): number[] {
  const n = sorted.length;
  if (n === 0) return [];
  const out: number[] = [];
  for (let i = 1; i < classes; i++) {
    out.push(sorted[Math.floor((i * (n - 1)) / classes)]);
  }
  return out;
}

export function equalIntervalBreaks(min: number, max: number, classes: number): number[] {
  const step = (max - min) / classes;
  return Array.from({ length: classes - 1 }, (_, i) => min + step * (i + 1));
}

export function niceBreaks(min: number, max: number, classes: number): number[] {
  const rough = (max - min) / classes;
  if (!(rough > 0) || !Number.isFinite(rough)) return equalIntervalBreaks(min, max, classes);
  const mag = 10 ** Math.floor(Math.log10(rough));
  const norm = rough / mag;
  const unit = (norm >= 5 ? 5 : norm >= 2.5 ? 2.5 : norm >= 2 ? 2 : 1) * mag;
  const lo = Math.floor(min / unit) * unit;
  const hi = Math.ceil(max / unit) * unit;
  return equalIntervalBreaks(lo, hi, classes).map((v) => +v.toFixed(10));
}

export function classIndexOf(value: number, breaks: readonly number[]): number {
  let idx = 0;
  while (idx < breaks.length && value >= breaks[idx]) idx++;
  return idx;
}

export function isNullish(v: unknown): boolean {
  return v === null || v === undefined || (typeof v === 'number' && Number.isNaN(v));
}

export function summarizeSequential(
  values: readonly unknown[],
  breaks: readonly number[],
): { counts: number[]; nullCount: number } {
  const counts = new Array<number>(breaks.length + 1).fill(0);
  let nullCount = 0;
  for (const v of values) {
    if (isNullish(v)) nullCount++;
    else counts[classIndexOf(Number(v), breaks)]++;
  }
  return { counts, nullCount };
}

export function summarizeCategorical(
  values: readonly unknown[],
  categories: readonly (string | number)[],
): { counts: number[]; otherCount: number; nullCount: number } {
  const index = new Map<unknown, number>(categories.map((c, i) => [c, i]));
  const counts = new Array<number>(categories.length).fill(0);
  let otherCount = 0;
  let nullCount = 0;
  for (const v of values) {
    if (isNullish(v)) nullCount++;
    else {
      const i = index.get(v as string | number);
      if (i === undefined) otherCount++;
      else counts[i]++;
    }
  }
  return { counts, otherCount, nullCount };
}
