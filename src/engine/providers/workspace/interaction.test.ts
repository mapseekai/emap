import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Handler } from '../../core/handler';
import { InteractionServiceImpl } from './interaction';

function handler(name: string): Handler {
  let enabled = true;
  return {
    name,
    enable() {
      enabled = true;
    },
    disable() {
      enabled = false;
    },
    isEnabled: () => enabled,
    setOptions() {},
    getOptions: () => ({}),
    handlePointer: () => 'passthrough',
  };
}

describe('interaction mode suspension', () => {
  let interaction: InteractionServiceImpl;
  const panOptions = { roles: ['pan'] };

  beforeEach(() => {
    interaction = new InteractionServiceImpl({
      surface: { getCanvasContainer: () => document.createElement('div') },
    });
    interaction.register(handler('edit'), { mode: 'edit', blocks: ['pan'] });
  });

  afterEach(() => interaction.dispose());

  it('does not restore a former handler after a successful same-name replacement', () => {
    const first = handler('pan');
    const second = handler('pan');
    const release = interaction.register(first, panOptions);
    interaction.syncMode('edit');
    expect(first.isEnabled()).toBe(false);

    interaction.register(second, panOptions);
    release();
    expect(interaction.get('pan')).toBe(second);
    expect(second.isEnabled()).toBe(false);
    interaction.syncMode('none');
    expect(second.isEnabled()).toBe(true);

    first.disable();
    interaction.register(first, panOptions);
    expect(interaction.get('pan')).toBe(first);
    expect(first.isEnabled()).toBe(false);
  });

  it('restores the same suspended instance after replacing its registration', () => {
    const pan = handler('pan');
    const release = interaction.register(pan, panOptions);
    interaction.syncMode('edit');

    interaction.register(pan, panOptions);
    release();
    expect(interaction.get('pan')).toBe(pan);
    expect(pan.isEnabled()).toBe(false);
    interaction.syncMode('none');
    expect(pan.isEnabled()).toBe(true);
  });

  it('restores the original suspension after rejecting a replacement', () => {
    const pan = handler('pan');
    interaction.register(pan, panOptions);
    interaction.syncMode('edit');

    expect(() =>
      interaction.register(handler('pan'), { ...panOptions, priority: Number.NaN }),
    ).toThrow(/priority must be finite/);
    expect(interaction.get('pan')).toBe(pan);
    expect(pan.isEnabled()).toBe(false);
    interaction.syncMode('none');
    expect(pan.isEnabled()).toBe(true);
  });
});
