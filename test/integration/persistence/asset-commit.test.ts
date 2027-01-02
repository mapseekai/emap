// @vitest-environment jsdom
import { expect, it, onTestFinished, vi } from 'vitest';
import { createWorkspace, editorPreset, EmapError } from '../../../src';
import {
  archivePlugin,
  MemoryAssetStore,
  snapshotPlugin,
} from '../../../src/runtime/plugins/persistence';
import { locations } from '../sdk/display-host';

it.each([
  ['cancel', 'CANCELLED'],
  ['revoke', 'ACCESS_DENIED'],
  ['dispose', 'SERVICE_DISPOSED'],
  ['reject', 'COMMIT_FAILED'],
] as const)('removes unpublished snapshot assets after %s during commit', async (action, code) => {
  const assets = new MemoryAssetStore();
  const workspace = await createWorkspace({
    preset: editorPreset,
    plugins: [archivePlugin],
    assets,
  });
  onTestFinished(() => workspace.dispose());
  const plugin = workspace.use(snapshotPlugin);
  await plugin.ready;
  await locations(workspace);
  const previous = await workspace.snapshot.capture();
  const transaction = await assets.begin();
  const written: string[] = [];
  const stored = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  vi.spyOn(assets, 'begin').mockResolvedValueOnce({
    async write(path, bytes) {
      written.push(path);
      await transaction.write(path, bytes);
    },
    async commit() {
      await transaction.commit();
      stored.resolve();
      await resume.promise;
    },
    rollback: transaction.rollback,
  });
  const signal = { aborted: false };
  const capture = workspace.snapshot.capture({ signal });
  await stored.promise;
  if (action === 'cancel') signal.aborted = true;
  if (action === 'revoke') await workspace.invalidateAccess();
  if (action === 'dispose') await plugin.dispose();
  if (action === 'reject') resume.reject(new EmapError('COMMIT_FAILED', 'Late failure'));
  else resume.resolve();
  await expect(capture).rejects.toMatchObject({ code });
  expect(written.length).toBeGreaterThan(0);
  for (const path of written)
    await expect(assets.read(path)).rejects.toMatchObject({ code: 'NOT_FOUND' });

  const restored = await createWorkspace({
    preset: editorPreset,
    plugins: [archivePlugin, snapshotPlugin],
    assets,
  });
  onTestFinished(() => restored.dispose());
  await restored.snapshot.restore(previous);
  expect(restored.getSource('cities')?.getLayers()[0].featureCount).toBe(3);
});

it('preserves a concurrent winner when rolling back a conflicting write twice', async () => {
  const assets = new MemoryAssetStore();
  const first = await assets.begin();
  const second = await assets.begin();
  await first.write('shared', Uint8Array.of(1));
  await second.write('shared', Uint8Array.of(1));
  await first.commit();
  await expect(second.commit()).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  await second.rollback();
  await second.rollback();
  await expect(assets.read('shared')).resolves.toEqual(Uint8Array.of(1));
});
