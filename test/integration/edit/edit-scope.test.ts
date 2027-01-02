// @vitest-environment jsdom
import { expect, it, onTestFinished } from 'vitest';
import { verifyEditScope } from '../../fixtures/loom/edit-cases.mjs';
import { createWorkspace, editorPreset } from '../../../src';
import { mount } from '../sdk/display-host';

it('runs all scoped Loom edits through a mounted editor, including conflicts and history', async () => {
  const workspace = await createWorkspace({ preset: editorPreset });
  onTestFinished(() => workspace.dispose());
  const editor = await mount({ workspace }, true);
  await expect(verifyEditScope({ editor, workspace })).resolves.toEqual([
    'autoCompletePolygon',
    'reshapeSelected',
    'addRing',
    'deleteRing',
    'fillRing',
    'deletePart',
    'addPart',
    'splitSelected',
    'mergeSelected',
  ]);
  expect(editor.editing.getTarget()).toBeUndefined();
});
