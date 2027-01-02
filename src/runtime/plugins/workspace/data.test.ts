import { expect, it, vi } from 'vitest';
import * as access from '../../../engine/workspace/access';
import type { WorkspaceEvents } from '../../contracts';
import { Workspace } from '../../sdk/workspace';

it('projects workspace receipts starting with the first commit subscription', async () => {
  const workspace = new Workspace({ crs: 'EPSG:3857' });
  const project = vi.spyOn(access, 'visibleCommit');
  const add = (id: string) =>
    workspace.addSource(id, {
      type: 'vector',
      data: { type: 'Point', coordinates: [1, 2] },
    });
  try {
    await workspace.ready;
    await add('first');
    expect(project).not.toHaveBeenCalled();

    const receive = vi.fn<(event: WorkspaceEvents['commit']) => void>();
    workspace.once('commit', receive);
    await add('second');
    expect(project).toHaveBeenCalledOnce();
    expect(receive.mock.calls[0][0].impact.sourceIds).toContain('second');
    await add('third');
    expect(receive).toHaveBeenCalledOnce();

    workspace.on('commit', receive);
    await add('fourth');
    expect(receive).toHaveBeenCalledTimes(2);
    workspace.off('commit', receive);
    await add('fifth');
    expect(receive).toHaveBeenCalledTimes(2);
  } finally {
    project.mockRestore();
    await workspace.dispose();
  }
});
