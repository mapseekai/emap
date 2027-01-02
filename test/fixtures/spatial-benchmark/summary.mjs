import assert from 'node:assert/strict';

/** Computes nearest-rank latency across every measured operation, plus between-trial variation. */
function aggregate(samples) {
  const all = samples.flat().sort((a, b) => a - b);
  assert.ok(all.length && all.every((value) => Number.isFinite(value) && value >= 0));
  const medians = samples.map((values) => {
    assert.ok(values.length > 0);
    return values.toSorted((a, b) => a - b)[Math.ceil(values.length / 2) - 1];
  });
  const median = medians.toSorted((a, b) => a - b)[Math.ceil(samples.length / 2) - 1];
  return {
    n: all.length,
    min: all[0],
    p50: all[Math.ceil(all.length / 2) - 1],
    p95: all[Math.ceil(all.length * 0.95) - 1],
    max: all.at(-1),
    trialMedians: medians,
    medianTrialMedian: median,
    minTrialMedian: Math.min(...medians),
    maxTrialMedian: Math.max(...medians),
  };
}

/** Requires a complete, balanced run. Every worker checks each native ID before emitting JSON. */
export function summarize(metadata, trials) {
  const { variants, runs, smoke } = metadata;
  assert.equal(runs, smoke ? 1 : 5);
  assert.equal(trials.length, variants.length * runs);
  const metrics = {};
  for (const variant of variants) {
    const rows = trials.filter((row) => row.variant === variant);
    assert.deepEqual(
      rows.map((row) => row.trial),
      Array.from({ length: runs }, (_, i) => i),
    );
    for (const row of rows) {
      assert.equal(row.rows, smoke ? 1000 : 100000);
      assert.equal(row.arcSlots, row.rows * 10 + 3);
      if (variant === 'reverse') {
        assert.equal(row.probes.mapshaperEndpoints, 8);
        assert.equal(row.probes.geometryModes, 4);
        assert.deepEqual(row.probes.csrOffsets, [0, 2, 4]);
        assert.equal(row.checked, 400);
      } else if (variant === 'edit') {
        assert.equal(row.checked, 80);
        assert.equal(row.disposed.bytes, 0);
      } else {
        assert.ok(row.matched > 0);
        const reference = ['tree', 'ordered', 'span', 'cells', 'rowScan'].includes(variant)
          ? 'rowScan'
          : 'scan';
        const scan = trials.find((item) => item.variant === reference && item.trial === row.trial);
        assert.equal(row.matched, scan.matched);
        assert.equal(row.checked, 81);
        assert.equal(row.times.viewsMs.raw.length, 40);
      }
    }
    metrics[variant] = {};
    for (const name of Object.keys(rows[0].times)) {
      metrics[variant][name] = aggregate(rows.map((row) => row.times[name].raw));
    }
  }
  const old = metrics.grid.viewsMs;
  const current = metrics.grouped.viewsMs;
  const reduction = 1 - current.medianTrialMedian / old.medianTrialMedian;
  const spread = Math.max(
    old.maxTrialMedian - old.minTrialMedian,
    current.maxTrialMedian - current.minTrialMedian,
  );
  const verdict = smoke
    ? 'smoke'
    : Math.abs(old.medianTrialMedian - current.medianTrialMedian) <= spread
      ? 'inconclusive'
      : reduction > 0
        ? 'met'
        : 'below-target';
  const coverage = {
    scope: 'Synthetic Node CPU only',
    passed: smoke ? [] : ['native ID equality', 'direct fallbacks', 'edits', 'CSR', 'nodes'],
    unverified: [
      'browser pixels',
      'GPU timing and uploads',
      'device loss',
      'editor history integration',
    ],
  };
  const views = {
    reductionByTrialMedian: reduction,
    pooledReduction: 1 - current.p50 / old.p50,
    spread,
    verdict,
  };
  return { metadata, coverage, metrics, views, trials };
}
