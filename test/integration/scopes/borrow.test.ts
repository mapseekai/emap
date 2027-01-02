// @vitest-environment jsdom
import { installCanvas } from '../sdk/display-host';
import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  createViewer,
  createPainterPlugin,
  viewerPreset,
} from '../../../src/runtime/presets/viewer';
import { createWorkspace, dataPlugin } from '../../../src/runtime/presets/headless';
import { createRuntime, type PluginEntry } from '../../../src/runtime/sdk/runtime';
import type { Workspace } from '../../../src/runtime/sdk/workspace';

function open(workspace: Workspace, id: string, dependencies: readonly PluginEntry[] = []) {
  return createViewer({
    workspace,
    instanceId: id,
    preset: { emap: [], workspace: dependencies },
    container: document.body.appendChild(document.createElement('div')),
    autoResize: false,
  });
}
afterEach(() => {
  document.body.replaceChildren();
});

describe('explicit borrowers', () => {
  it('leases an independently constructed painter by service and refuses a missing one', async () => {
    const runtime = createRuntime();
    await runtime.ready;
    try {
      await expect(createWorkspace({ runtime, preset: viewerPreset })).rejects.toMatchObject({
        code: 'DEPENDENCY_MISSING',
      });
      const owner = runtime.use(createPainterPlugin('webgl2'));
      await owner.ready;
      const workspace = await createWorkspace({ runtime, preset: viewerPreset });
      try {
        await expect(owner.dispose()).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
      } finally {
        await workspace.dispose();
      }
      await owner.dispose();
    } finally {
      await runtime.dispose();
    }
  });
  it('retains the actual painter when the borrowing plan also asks for an unrelated service', async () => {
    installCanvas();
    const extra = { name: 'extra', apply() {} };
    const runtime = createRuntime({ plugins: [extra] });
    await runtime.ready;
    const owner = runtime.use(createPainterPlugin('canvas2d'));
    await owner.ready;
    const workspace = await createWorkspace({ runtime });
    try {
      const map = await createViewer({
        workspace,
        container: document.body.appendChild(document.createElement('div')),
        preset: { ...viewerPreset, runtime: [extra] },
      });
      try {
        expect(map.rendering.renderer).toBe('canvas2d');
        await expect(owner.dispose()).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
      } finally {
        await map.dispose();
      }
      await owner.dispose();
    } finally {
      await workspace.dispose();
      await runtime.dispose();
    }
  });
  it('accepts an alternate implementation by its declared keys, retaining its lease without re-installation', async () => {
    const workspace = await createWorkspace();
    try {
      const onInstall = vi.fn();
      const provider = workspace.use((ctx) => {
        ctx.provide('routing', { name: 'alternative' });
      });
      await provider.ready;
      const map = await open(workspace, 'host', [
        { apply: onInstall, name: 'expected', provides: ['routing'] },
      ]);
      try {
        expect(onInstall).not.toHaveBeenCalled();
        await expect(provider.dispose()).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
      } finally {
        await map.dispose();
      }
      await provider.dispose();
    } finally {
      await workspace.dispose();
    }
  });
  it('never runs a missing parent contribution and releases all earlier leases on failed setup', async () => {
    const runtime = createRuntime();
    await runtime.ready;
    const apply = vi.fn();
    const plugin = { name: 'absent', apply };
    await expect(createWorkspace({ runtime, preset: { runtime: [plugin] } })).rejects.toMatchObject(
      { code: 'DEPENDENCY_MISSING' },
    );
    const workspace = await createWorkspace({ runtime });
    try {
      await expect(open(workspace, 'same', [dataPlugin, plugin])).rejects.toMatchObject({
        code: 'DEPENDENCY_MISSING',
      });
      expect(apply).not.toHaveBeenCalled();
      const replacement = await open(workspace, 'same', [dataPlugin]);
      await replacement.dispose();
    } finally {
      await workspace.dispose();
      await runtime.dispose();
    }
  });
  it('keeps the directory available until its last client closes, then permits a fresh installation', async () => {
    const workspace = await createWorkspace({ preset: {} });
    try {
      const data = workspace.use(dataPlugin);
      await data.ready;
      const a = await open(workspace, 'a');
      const b = await open(workspace, 'b');
      try {
        await expect(data.dispose()).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
        const read = a.sources.getSources;
        const dispose = vi.fn();
        a.on('dispose', dispose);
        const closing = a.dispose();
        expect(a.dispose()).toBe(closing);
        expect(() => read()).toThrow(expect.objectContaining({ code: 'SERVICE_DISPOSED' }));
        expect(() => a.getCamera()).toThrow(expect.objectContaining({ code: 'SERVICE_DISPOSED' }));
        expect(b.getSources()).toEqual([]);
        await closing;
        expect(dispose).toHaveBeenCalledOnce();
        await expect(data.dispose()).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
      } finally {
        await a.dispose();
        await b.dispose();
      }
      await data.dispose();
      expect(workspace.services.has('sources')).toBe(false);
      await workspace.use(dataPlugin).ready;
      expect(workspace.getSources()).toEqual([]);
    } finally {
      await workspace.dispose();
    }
  });
});
