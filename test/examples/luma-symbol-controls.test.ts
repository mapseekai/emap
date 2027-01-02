// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { installLabelControls } from '../../packages/examples/src/symbol-controls/label-controls';
import { installIconControls } from '../../packages/examples/src/symbol-controls/icon-controls';
import {
  editText,
  editImage,
  previewSymbol,
  editProperty,
  symbolDraft,
} from '../../packages/examples/src/symbol-controls/style';
import type { VectorLayerSpecification } from '../../src/domain/style/specification';

describe('symbol controls refresh by settings revision, not every map frame', () => {
  it('edits channels independently while preserving rotation, pixel offsets, the source and declarative image IDs', () => {
    const input: VectorLayerSpecification = {
      id: 'stations',
      source: 'data',
      type: 'circle',
      label: { field: 'name', offset: [7, 14], fontSize: 14 },
      icon: { url: '/pin.svg', size: 24, rotation: 90, offset: [3, 8] },
    };
    const original = structuredClone(input),
      draft = symbolDraft(input);
    expect(draft.layout?.['text-offset']).toEqual([0.5, 1]);
    const styled = previewSymbol(input, draft);
    if (styled.type !== 'circle') throw Error('Expected a circle');
    expect(styled.icon?.offset?.[0]).toBeCloseTo(3);
    expect(styled.icon?.offset?.[1]).toBeCloseTo(8);
    const text = editText(draft, { field: 'label', fontSize: 24, color: '#123456' });
    const styledText = previewSymbol(input, text);
    expect(styledText.label).toMatchObject({ field: 'label', fontSize: 24, color: '#123456' });
    expect(styledText.symbol?.images).toEqual(draft.images);
    const clean = previewSymbol(input, editImage(text, null));
    expect(clean.label).toEqual(styledText.label);
    expect(clean).toMatchObject({ id: 'stations', source: 'data', type: 'circle' });
    expect(clean).not.toHaveProperty('icon');
    expect(() => editProperty(styled, 'layout', 'icon-image', 'unknown')).toThrow('Unknown');
    expect(input).toEqual(original);
  });
  it('enables collision avoidance by default and maps disabling it to allowOverlap', () => {
    const layers: any[] = [{ id: 'p', type: 'circle', label: { field: 'name' } }];
    const renderer: any = {
      getLayers: () => layers,
      getLabelFields: () => ['name'],
      labelControlRevision: '0',
      setLayerSymbol: vi.fn(),
    };
    const host = document.createElement('div'),
      controls = installLabelControls(host, renderer, vi.fn()),
      collision = host.querySelector<HTMLInputElement>('#label-collision')!;
    expect(collision).not.toBeNull();
    expect(collision.checked).toBe(true);
    collision.checked = false;
    collision.dispatchEvent(new Event('change', { bubbles: true }));
    expect(renderer.setLayerSymbol.mock.calls[0][1].layout['text-allow-overlap']).toBe(true);
    controls.dispose();
  });
  for (const install of [installLabelControls, installIconControls])
    it(install.name, () => {
      const layers: any[] = [
        {
          id: 'p',
          type: 'circle',
          source: 's',
          label: { field: 'name', fontSize: 14 },
          symbol: { layout: { 'text-field': ['get', 'name'], 'text-size': 14 } },
        },
      ];
      const renderer: any = {
        getLayers: vi.fn(() => layers),
        getLabelFields: () => ['name'],
        labelControlRevision: '0',
        labelStats: {},
        iconStats: { errors: [], images: 0, imageBytes: 0, instances: 0 },
      };
      const host = document.createElement('div');
      document.body.append(host);
      const control = install(host, renderer, vi.fn()),
        reads = renderer.getLayers.mock.calls.length;
      for (let i = 0; i < 20; i++) control.refresh();
      expect(renderer.getLayers.mock.calls.length).toBe(reads);
      renderer.labelControlRevision = '1';
      control.refresh();
      expect(renderer.getLayers.mock.calls.length).toBeGreaterThan(reads);
      control.dispose();
      expect(host.children).toHaveLength(0);
      host.remove();
    });
});
