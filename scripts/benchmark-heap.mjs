/** Read the page and its worker isolates. A missing observation invalidates the sample. */
export function createHeapSampler(cdp, origin) {
  const attached = new Map();
  return async function sample(collect = false) {
    const { targetInfos } = await cdp.send('Target.getTargets');
    const targets = targetInfos.filter(
      (t) =>
        ['page', 'worker'].includes(t.type) &&
        (t.url.startsWith(origin + '/') || t.url.startsWith('blob:' + origin + '/')),
    );
    if (!targets.some((t) => t.type === 'page')) throw Error('Missing page heap target');
    const live = new Set(targets.map((t) => t.targetId));
    for (const id of attached.keys()) if (!live.has(id)) attached.delete(id);
    const heaps = [];
    for (const { type, title, targetId } of targets) {
      try {
        if (!attached.has(targetId)) {
          const { sessionId } = await cdp.send('Target.attachToTarget', {
            targetId,
            flatten: true,
          });
          const { id } = await cdp.send('Runtime.getIsolateId', {}, sessionId);
          attached.set(targetId, { sessionId, isolateId: id });
        }
        const session = attached.get(targetId);
        if (collect) await cdp.send('HeapProfiler.collectGarbage', {}, session.sessionId);
        const heap = await cdp.send('Runtime.getHeapUsage', {}, session.sessionId);
        if (!Number.isFinite(heap.usedSize)) throw Error('Missing heap size');
        heaps.push({ kind: type, title, ...session, ...heap });
      } catch (error) {
        attached.delete(targetId);
        throw new Error(`Incomplete ${type} sample for ${targetId}: ${error}`, { cause: error });
      }
    }
    return heaps;
  };
}
