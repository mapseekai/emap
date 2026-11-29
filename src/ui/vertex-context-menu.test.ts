// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { presentVertexContextMenu } from './vertex-context-menu';

function themeHost(): HTMLElement {
  const host = document.createElement('div');
  document.body.append(host);
  return host;
}

function menu(): HTMLElement | null {
  return document.getElementById('emap-ctx-menu');
}

describe('vertex context menu', () => {
  afterEach(() => {
    document.body.click();
    document.body.replaceChildren();
  });

  it('keeps its CSS classes, theme and client position when portaled', () => {
    const host = themeHost();
    host.style.setProperty('--emap-surface-bg', 'rgb(10, 20, 30)');
    host.style.setProperty('--emap-danger', 'rgb(40, 50, 60)');
    presentVertexContextMenu(host, { clientX: 123, clientY: 456, deleteNode: vi.fn() });

    const shown = menu()!;
    expect(shown.parentElement).toBe(document.body);
    expect(shown.className).toBe('emap-ctx-menu');
    expect(shown.getAttribute('role')).toBe('menu');
    expect(shown.style.left).toBe('123px');
    expect(shown.style.top).toBe('456px');
    expect(shown.style.background).toBe('');
    expect(shown.style.getPropertyValue('--emap-surface-bg')).toBe('rgb(10, 20, 30)');
    expect(shown.style.getPropertyValue('--emap-danger')).toBe('rgb(40, 50, 60)');
  });

  it.each(['click', 'Enter', ' '])('activates an item with %j and closes immediately', (key) => {
    const remove = vi.fn();
    presentVertexContextMenu(themeHost(), { clientX: 0, clientY: 0, deleteNode: remove });
    const item = menu()!.querySelector<HTMLElement>('[role="menuitem"]')!;
    expect(item.textContent).toBe('删除节点');
    expect(item.tabIndex).toBe(0);
    if (key === 'click') item.click();
    else item.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    expect(remove).toHaveBeenCalledOnce();
    expect(menu()).toBeNull();
  });

  it('presents disabled deletion and a separate split action', () => {
    const split = vi.fn();
    presentVertexContextMenu(themeHost(), { clientX: 0, clientY: 0, splitNode: split });
    const [disabled, enabled] = menu()!.querySelectorAll<HTMLElement>('[role="menuitem"]');
    expect(disabled.textContent).toBe('共享节点无法删除');
    expect(disabled.tabIndex).toBe(-1);
    expect(disabled.getAttribute('aria-disabled')).toBe('true');
    disabled.click();
    expect(menu()).toBeTruthy();
    expect(enabled.textContent).toBe('分离共享节点');
    enabled.click();
    expect(split).toHaveBeenCalledOnce();
    expect(menu()).toBeNull();
  });

  it.each([false, true])('dismisses on Escape with outside focus %s', (focusOutside) => {
    const host = themeHost();
    host.tabIndex = 0;
    host.focus();
    const other = document.createElement('button');
    document.body.append(other);
    const onOtherKey = vi.fn();
    other.addEventListener('keydown', onOtherKey);
    presentVertexContextMenu(host, { clientX: 0, clientY: 0, deleteNode: vi.fn() });

    if (focusOutside) other.focus();
    const escape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    document.activeElement?.dispatchEvent(escape);

    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(focusOutside ? other : host);
    expect(escape.defaultPrevented).toBe(!focusOutside);
    expect(onOtherKey).toHaveBeenCalledTimes(focusOutside ? 1 : 0);
  });

  it('removes document dismissal listeners when replaced, dismissed or disposed', () => {
    const firstHost = themeHost();
    const otherHost = themeHost();
    const removeListener = vi.spyOn(document, 'removeEventListener');
    try {
      const staleClose = presentVertexContextMenu(firstHost, { clientX: 0, clientY: 0 });
      const secondClose = presentVertexContextMenu(otherHost, { clientX: 2, clientY: 5 });
      const second = menu();
      staleClose();
      expect(menu()).toBe(second);
      otherHost.click();
      expect(menu()).toBeNull();
      secondClose();
      const nextClose = presentVertexContextMenu(firstHost, { clientX: 0, clientY: 0 });
      nextClose();
      expect(menu()).toBeNull();
      for (const type of ['click', 'keydown']) {
        expect(
          removeListener.mock.calls.filter(([event, , capture]) => event === type && capture),
        ).toHaveLength(3);
      }
    } finally {
      removeListener.mockRestore();
    }
  });
});
