const metrics = ['moduleMs', 'readyMs', 'importMs', 'usableMs', 'queryMs', 'totalMs'];
const order = (index) => (index % 2 ? ['after', 'before'] : ['before', 'after']);

function distribution(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const rank = (fraction) => sorted[Math.ceil(sorted.length * fraction) - 1];
  return {
    min: sorted[0],
    p50: rank(0.5),
    p95: rank(0.95),
    max: sorted.at(-1),
    iqr: rank(0.75) - rank(0.25),
  };
}

function validate(sample, side, mode, renderer, reference) {
  const headless = mode === 'headless';
  if (
    sample.side !== side ||
    sample.mode !== mode ||
    sample.renderer !== renderer ||
    !Array.isArray(sample.errors) ||
    sample.errors.length ||
    !Object.hasOwn(sample, 'closedBytes')
  ) {
    throw new Error('Incomplete or unexpected run for ' + side + ' ' + mode + '/' + renderer);
  }
  if (
    !sample.browser ||
    sample.browser !== reference.browser ||
    !(sample.dpr > 0) ||
    sample.dpr !== reference.dpr ||
    sample.viewport.join() !== '960,640'
  ) {
    throw new Error('Browser, device scale or viewport changed');
  }
  if (
    sample.count !== 100000 ||
    sample.featureCount !== sample.count ||
    sample.bytes !== (headless ? 12614995 : 18631309) ||
    sample.points !== headless ||
    sample.queries !== (headless ? 5000 : 503) ||
    sample.checksum !== (headless ? 249507500 : 25043101)
  ) {
    throw new Error('Input size, feature count or query result changed');
  }
  if (
    !headless &&
    (sample.backend !== renderer ||
      !(sample.colored >= 6000) ||
      sample.colored !== reference.colored)
  )
    throw new Error('Renderer or grid coverage changed');
  if (side === 'after') {
    const vendor = 'mapshaper-vendor.mjs';
    if (
      sample.beforeDataRequests.includes(vendor) ||
      sample.requests.filter((item) => item.name === vendor).length !== 1
    ) {
      throw new Error('Unexpected Mapshaper vendor requests for native tables or topology');
    }
  }
  if (
    metrics.some((key) => !Number.isFinite(sample[key]) || sample[key] < 0) ||
    sample.readyMs < sample.moduleMs ||
    sample.usableMs < sample.readyMs + sample.importMs ||
    sample.totalMs < sample.usableMs + sample.queryMs ||
    sample.totalMs === 0
  ) {
    throw new Error('Missing or inconsistent timings');
  }
}

export function compareRuns(runs, mode, renderer, pairs) {
  if (
    !['viewer', 'editor', 'headless'].includes(mode) ||
    !['canvas2d', 'webgl2', 'webgpu'].includes(renderer)
  )
    throw new Error('Unknown workload');
  if (!Number.isInteger(pairs) || pairs < 5 || pairs % 2 !== 1 || runs.length !== pairs * 2)
    throw new Error('Supply an odd number of complete pairs, at least five');
  const samples = { before: [], after: [] };
  for (let i = 0; i < pairs; i++) {
    for (const [j, side] of order(i).entries()) {
      const sample = runs[i * 2 + j];
      validate(sample, side, mode, renderer, runs[0]);
      samples[side].push(sample);
    }
  }
  const timings = Object.fromEntries(
    metrics.map((key) => {
      const before = distribution(samples.before.map((sample) => sample[key]));
      const after = distribution(samples.after.map((sample) => sample[key]));
      const reduction = before.p50 ? 1 - after.p50 / before.p50 : null;
      return [key, { before, after, reduction }];
    }),
  );
  const { before, after } = timings.totalMs;
  const changes = samples.before.map((sample, i) => 1 - samples.after[i].totalMs / sample.totalMs);
  const faster = changes.filter((change) => change > 0).length;
  const consistent = faster > pairs / 2 && before.p50 - after.p50 > Math.max(before.iqr, after.iqr);
  return {
    mode,
    renderer,
    pairs,
    timings,
    faster,
    pairedReductions: changes,
    passed: consistent,
  };
}

async function measure(host, options) {
  const frame = document.createElement('iframe');
  frame.style.cssText = 'width:960px;height:640px;border:none;display:block';
  frame.src = '/?' + new URLSearchParams(options);
  const deadline = performance.now() + 90000;
  host.append(frame);
  try {
    while (!frame.contentWindow.sample) {
      if (performance.now() > deadline) throw new Error('No result from ' + frame.src);
      await new Promise(requestAnimationFrame);
    }
    return structuredClone(frame.contentWindow.sample);
  } finally {
    frame.remove();
  }
}

async function runComparison() {
  const query = new URLSearchParams(location.search);
  const mode = query.get('mode') ?? 'viewer';
  const renderer = query.get('renderer') ?? 'canvas2d';
  const pairs = 7;
  const runs = [];
  const result = document.querySelector('#result');
  try {
    const artifacts = await (await fetch('/artifacts')).json();
    for (let i = 0; i < pairs; i++) {
      for (const side of order(i)) {
        result.textContent = 'Pair ' + (i + 1) + ' of ' + pairs + ' • ' + side;
        const sample = await measure(document.querySelector('#map'), { side, mode, renderer });
        runs.push(sample);
        if (sample.errors.length) throw new Error(sample.errors.join(', '));
      }
    }
    const final = await (await fetch('/artifacts')).json();
    if (JSON.stringify(artifacts) !== JSON.stringify(final))
      throw new Error('Builds changed during the run');
    window.comparison = { artifacts, summary: compareRuns(runs, mode, renderer, pairs), runs };
  } catch (error) {
    window.comparison = { error: String(error), runs };
  }
  result.textContent = JSON.stringify(window.comparison, null, 2);
}

if (typeof document !== 'undefined' && location.pathname === '/compare') void runComparison();
