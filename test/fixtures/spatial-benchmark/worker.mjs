import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';
import { edits, queries } from './queries.mjs';
import { probes, reverseLookup } from './topology.mjs';

const [variant, size, trial] = process.argv.slice(2);
const times = {};
const memory = {};
const record = {
  variant,
  trial: Number(trial),
  ids: 0,
  checked: 0,
  memory,
  times,
  time(name, elapsed) {
    (times[name] ??= []).push(elapsed);
  },
};
function checkpoint(name) {
  const live = process.memoryUsage();
  global.gc();
  global.gc();
  const retained = process.memoryUsage();
  memory[name] = {
    rss: live.rss,
    heap: live.heapUsed,
    buffers: live.arrayBuffers,
    maxRssBytes: process.resourceUsage().maxRSS * 1024,
    gcRss: retained.rss,
    gcHeap: retained.heapUsed,
    gcBuffers: retained.arrayBuffers,
  };
}

let input = fixture(Number(size));
record.rows = input.area.featureIds.length;
record.arcSlots = input.data.arcs.nn.length;
if (variant === 'reverse') {
  record.probes = await probes();
  reverseLookup(input, record, checkpoint);
} else if (variant === 'edit') {
  edits(input, record, checkpoint);
} else {
  await queries(variant, input, record, checkpoint);
}
checkpoint('afterScope');
input = undefined;
checkpoint('datasetReleased');
record.maxRssBytes = process.resourceUsage().maxRSS * 1024;
assert.ok(record.maxRssBytes < 4 * 1024 ** 3);
assert.ok(record.checked > 0 && record.ids > 0);
for (const [name, values] of Object.entries(times)) {
  const ordered = values.toSorted((a, b) => a - b);
  const quantile = (p) => ordered[Math.ceil(ordered.length * p) - 1];
  times[name] = { n: values.length, p50: quantile(0.5), p95: quantile(0.95), raw: values };
}
console.log(JSON.stringify(record));
