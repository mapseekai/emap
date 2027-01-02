/** Stable ordering of unsigned spatial keys without copying the coordinates. */
export function radixOrder(keys: Uint32Array): Uint32Array {
  let order = new Uint32Array(keys.length);
  if (keys.length < 2) return order;

  // A permutation leaves byte frequencies unchanged. Count all four passes in one scan.
  const offsets = new Uint32Array(4 * 256);
  let varying = 0;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    order[i] = i;
    varying |= key ^ keys[0];
    offsets[key & 255]++;
    offsets[256 + ((key >>> 8) & 255)]++;
    offsets[512 + ((key >>> 16) & 255)]++;
    offsets[768 + (key >>> 24)]++;
  }
  if (!varying) return order;

  let scratch = new Uint32Array(keys.length);
  for (let byte = 0; byte < 4; byte++) {
    const shift = byte * 8;
    if (!((varying >>> shift) & 255)) continue;
    const base = byte * 256;
    let total = 0;
    for (let i = base; i < base + 256; i++) {
      const n = offsets[i];
      offsets[i] = total;
      total += n;
    }
    for (let i = 0; i < order.length; i++) {
      const id = order[i];
      scratch[offsets[base + ((keys[id] >>> shift) & 255)]++] = id;
    }
    const previous = order;
    order = scratch;
    scratch = previous;
  }
  return order;
}
