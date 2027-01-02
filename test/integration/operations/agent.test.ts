import { it, expect, vi } from 'vitest';
import { createWorkspace, CRSDefinitions } from '../../../src';
import { analysisPreset } from '../../../src/runtime/plugins/analysis';
import { describeAgentTools, invokeAgentTool, parseAgentRequest } from '../../../src/runtime/ai';

it('runs the same workspace definition from the SDK, UI, CLI and agent and commits at most once', async () => {
  const workspace = await createWorkspace({ crs: 'EPSG:3857', preset: analysisPreset });
  try {
    await workspace.addSource('sites', {
      type: 'vector',
      crs: CRSDefinitions.WebMercator,
      data: {
        type: 'Feature',
        id: 9,
        geometry: { type: 'Point', coordinates: [3, 4] },
        properties: { name: 'secret' },
      },
    });
    const operations = workspace.services.require('operations');
    const layer = {
      sourceId: 'sites',
      dataLayerId: workspace.getSource('sites')!.getLayers()[0]!.id,
    };
    const input = { layer, bounds: [0, 0, 5, 5] as const };
    const args = { id: 'features.range', version: 1, input };
    const ui = operations.submit(args);
    const typed = await operations.run('features.range', input);
    const cli = await operations.execute(parseAgentRequest(JSON.parse(JSON.stringify(args))));
    const agent = await invokeAgentTool(operations, args);
    expect(await ui.result).toEqual([9]);
    expect(typed).toEqual(cli);
    expect(cli).toEqual(agent.value);
    expect(agent.content).toEqual({ kind: 'array', count: 1 });
    expect(describeAgentTools(operations).map((tool) => tool.name)).toEqual(
      operations.list().map((tool) => tool.id),
    );
    const event = vi.fn();
    workspace.on('commit', event);
    const project = {
      id: 'geometry.reproject',
      version: 1,
      input: { input: { type: 'layer', ref: layer }, crs: 'EPSG:4326' },
    };
    await expect(invokeAgentTool(operations, project)).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
    });
    expect(event).not.toHaveBeenCalled();
    const result = await invokeAgentTool(operations, project, {
      authorize: (plan) => plan.effects.includes('manage'),
    });
    expect(result.value).toMatchObject({ kind: 'published', receipt: { runId: result.runId } });
    expect(event).toHaveBeenCalledOnce();
    expect(JSON.stringify(result.content)).not.toContain('secret');
  } finally {
    await workspace.dispose();
  }
});
