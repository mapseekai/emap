export function collectTransferables(root: unknown): Transferable[] {
  const spans = new Map<ArrayBuffer, Array<[number, number]>>();
  const visited = new WeakSet<object>();
  const visit = (val: unknown): void => {
    if (!val || typeof val !== 'object') return;
    if (visited.has(val)) return;
    visited.add(val);
    if (ArrayBuffer.isView(val) || val instanceof ArrayBuffer) {
      const buffer = val instanceof ArrayBuffer ? val : val.buffer;
      if (!(buffer instanceof ArrayBuffer)) return;
      const start = val instanceof ArrayBuffer ? 0 : val.byteOffset;
      let ranges = spans.get(buffer);
      if (!ranges) {
        ranges = [];
        spans.set(buffer, ranges);
      }
      ranges.push([start, start + val.byteLength]);
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) visit(item);
      return;
    }
    for (const key of Object.keys(val)) {
      visit((val as Record<string, unknown>)[key]);
    }
  };
  visit(root);
  const owned: ArrayBuffer[] = [];
  for (const [buffer, ranges] of spans) {
    const full = ranges.filter(([start, end]) => start === 0 && end === buffer.byteLength);
    if (full.length) {
      if (full.length === ranges.length) owned.push(buffer);
      continue;
    }
    let covered = 0;
    for (const [start, end] of ranges.sort((a, b) => a[0] - b[0])) {
      if (start > covered) break;
      covered = Math.max(covered, end);
    }
    if (covered === buffer.byteLength) owned.push(buffer);
  }
  return owned;
}
