// @vitest-environment jsdom
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
interface Sketch {
  click(event: { coordinate: number[]; pixel: number[] }): void;
  key(key: string): boolean;
}
async function executeExample() {
  const html = await readFile(
    resolve('packages/examples/examples/reshape-ring-part/index.html'),
    'utf8',
  );
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  const moduleScript = parsed.querySelector<HTMLScriptElement>('script[type="module"]');
  if (!moduleScript?.textContent) throw new Error('reshape-ring-part module script is missing');
  const script = moduleScript.textContent.replace(
    /^\s*import\s+\{[^}]+\}\s+from\s+['"][^'"]+['"];\s*$/gm,
    '',
  );
  const originalHead = document.head.innerHTML;
  const originalBody = document.body.innerHTML;
  document.head.innerHTML = parsed.head.innerHTML;
  document.body.innerHTML = parsed.body.innerHTML;
  let tool!: Sketch;
  const activate = vi.fn<(id: string) => void>();
  const advanced = vi.fn(async () => ({ changed: true }));
  const errorListeners: Array<(event: { error: Error }) => void> = [];
  const canvas = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    scale: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    clearRect: vi.fn(),
    setTransform: vi.fn(),
  } as never);
  const map = {
    tools: {
      activate,
      register: (target: Sketch) => {
        tool = target;
      },
    },
    getContainer: () => document.getElementById('map')!,
    getDisplayCRS: () => ({ type: 'geographic' }),
    getSource: () => ({ getCRS: () => ({ type: 'geographic' }) }),
    project: (x: number, y: number) => [x, y],
    editing: { advanced, nearestVertex: vi.fn() },
    selection: { getAll: () => [{ featureId: 7 }] },
    on: (type: string, listener: (event: { error: Error }) => void) => {
      if (type === 'error') errorListeners.push(listener);
    },
  };
  const autoLoadExampleFixtures = vi.fn();
  try {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    await new AsyncFunction(
      'dataEditor',
      'report',
      'selectedLayer',
      'autoLoadExampleFixtures',
      script,
    )(
      async () => ({ map, emap: { equalsCRS: () => true } }),
      (error: Error) => {
        document.getElementById('status')!.textContent = error.message;
      },
      () => ({ sourceId: 'reshape-source', dataLayerId: 'polygons' }),
      autoLoadExampleFixtures,
    );
  } catch (error) {
    document.head.innerHTML = originalHead;
    document.body.innerHTML = originalBody;
    throw error;
  }
  return {
    tool,
    activate,
    advanced,
    autoLoadExampleFixtures,
    emitError(error: Error) {
      for (const listener of errorListeners) listener({ error });
    },
    dispose() {
      canvas.mockRestore();
      document.head.innerHTML = originalHead;
      document.body.innerHTML = originalBody;
    },
  };
}
describe('reshape-ring-part example', () => {
  it('toggles advanced handlers, switches shared modes, and surfaces errors', async () => {
    const result = await executeExample();
    try {
      const reshape = document.querySelector<HTMLButtonElement>('#reshape')!;
      const addRing = document.querySelector<HTMLButtonElement>('#add-ring')!;
      const deleteRing = document.querySelector<HTMLButtonElement>('#delete-ring')!;
      const addPart = document.querySelector<HTMLButtonElement>('#add-part')!;
      const deletePart = document.querySelector<HTMLButtonElement>('#delete-part')!;
      const status = document.querySelector<HTMLElement>('#status')!;
      expect(result.autoLoadExampleFixtures).toHaveBeenCalledWith('reshape-ring-part');
      reshape.click();
      expect(result.activate).toHaveBeenLastCalledWith('sketch');
      expect(reshape.getAttribute('aria-pressed')).toBe('true');
      reshape.click();
      expect(result.activate).toHaveBeenLastCalledWith('select');
      expect(reshape.getAttribute('aria-pressed')).toBe('false');
      addRing.click();
      expect(addRing.classList).toContain('emap-example-primary-button');
      expect(deleteRing.classList).not.toContain('emap-example-primary-button');
      deleteRing.click();
      expect(addRing.classList).not.toContain('emap-example-primary-button');
      expect(deleteRing.classList).toContain('emap-example-primary-button');
      result.tool.click({ coordinate: [3, 4], pixel: [8, 9] });
      await vi.waitFor(() =>
        expect(result.advanced).toHaveBeenCalledWith({
          type: 'deleteRing',
          target: { sourceId: 'reshape-source', dataLayerId: 'polygons' },
          point: [3, 4],
        }),
      );
      expect(deleteRing.getAttribute('aria-pressed')).toBe('false');
      addPart.click();
      expect(addPart.getAttribute('aria-pressed')).toBe('true');
      deletePart.click();
      expect(addPart.getAttribute('aria-pressed')).toBe('false');
      expect(deletePart.getAttribute('aria-pressed')).toBe('true');
      expect(result.activate.mock.calls.map(([id]) => id)).toEqual([
        'select',
        'select',
        'sketch',
        'select',
        'select',
        'sketch',
        'select',
        'sketch',
        'select',
        'select',
        'sketch',
        'select',
        'sketch',
      ]);
      addRing.click();
      for (const coordinate of [
        [0, 0],
        [1, 1],
        [2, 0],
      ])
        result.tool.click({ coordinate, pixel: coordinate });
      result.tool.key('Enter');
      await vi.waitFor(() =>
        expect(result.advanced).toHaveBeenLastCalledWith(
          expect.objectContaining({
            type: 'addRing',
            ring: [
              [0, 0],
              [1, 1],
              [2, 0],
            ],
          }),
        ),
      );
      expect(addRing.classList).not.toContain('emap-example-primary-button');
      result.emitError(new Error('operation failed'));
      expect(status.textContent).toContain('operation failed');
    } finally {
      result.dispose();
    }
  });
});
