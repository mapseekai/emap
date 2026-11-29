import type { VertexContextMenuRequest } from '../engine/core/handlers/edit-handler-host';

const CONTEXT_MENU_THEME_PROPERTIES = [
  '--popover',
  '--popover-foreground',
  '--border',
  '--destructive',
  '--accent',
  '--ring',
  '--emap-surface-bg',
  '--emap-popover-foreground',
  '--emap-surface-border',
  '--emap-danger',
  '--emap-hover-bg',
  '--emap-ring',
  '--emap-current-popover',
  '--emap-current-popover-foreground',
  '--emap-current-border',
  '--emap-current-destructive',
  '--emap-current-hover-bg',
  '--emap-current-ring',
  '--emap-radius',
  '--emap-surface-shadow',
  '--emap-font',
] as const;

const openMenus = new WeakMap<Document, () => void>();

export function presentVertexContextMenu(
  themeHost: HTMLElement,
  { clientX, clientY, deleteNode, splitNode }: VertexContextMenuRequest,
): () => void {
  const { ownerDocument } = themeHost;
  openMenus.get(ownerDocument)?.();
  const previousFocus = ownerDocument.activeElement;

  const menu = ownerDocument.createElement('div');
  menu.id = 'emap-ctx-menu';
  menu.className = 'emap-ctx-menu';
  menu.setAttribute('role', 'menu');
  menu.tabIndex = -1;
  menu.style.left = `${clientX}px`;
  menu.style.top = `${clientY}px`;

  const computed = ownerDocument.defaultView?.getComputedStyle(themeHost);
  for (const property of CONTEXT_MENU_THEME_PROPERTIES) {
    const value = computed?.getPropertyValue(property).trim();
    if (value) menu.style.setProperty(property, value);
  }

  let closed = false;
  const outsideClick = (event: MouseEvent) => {
    if (!event.composedPath().includes(menu)) close();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    if (event.composedPath().includes(menu)) {
      event.preventDefault();
      event.stopPropagation();
    }
    close();
  };
  const close = () => {
    if (closed) return;
    closed = true;
    const hadFocus = menu.contains(ownerDocument.activeElement);
    ownerDocument.removeEventListener('click', outsideClick, true);
    ownerDocument.removeEventListener('keydown', onKeyDown, true);
    menu.remove();
    if (openMenus.get(ownerDocument) === close) openMenus.delete(ownerDocument);
    const HtmlElement = ownerDocument.defaultView?.HTMLElement;
    if (
      hadFocus &&
      HtmlElement &&
      previousFocus instanceof HtmlElement &&
      previousFocus.isConnected
    ) {
      previousFocus.focus({ preventScroll: true });
    }
  };

  const appendItem = (label: string, action?: () => void) => {
    const item = ownerDocument.createElement('div');
    item.className = 'emap-ctx-menu-item';
    item.textContent = label;
    item.setAttribute('role', 'menuitem');
    item.tabIndex = action ? 0 : -1;
    if (action) {
      const activate = (event: Event) => {
        if (closed) return;
        event.stopPropagation();
        close();
        action();
      };
      item.addEventListener('click', activate);
      item.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        activate(event);
      });
    } else {
      item.classList.add('emap-ctx-menu-item--disabled');
      item.setAttribute('aria-disabled', 'true');
    }
    menu.appendChild(item);
  };
  appendItem(deleteNode ? '删除节点' : '共享节点无法删除', deleteNode);
  if (splitNode) appendItem('分离共享节点', splitNode);

  ownerDocument.body.appendChild(menu);
  ownerDocument.addEventListener('click', outsideClick, true);
  ownerDocument.addEventListener('keydown', onKeyDown, true);
  openMenus.set(ownerDocument, close);
  const firstItem = menu.querySelector<HTMLElement>('[role="menuitem"][tabindex="0"]') ?? menu;
  firstItem.focus({ preventScroll: true });
  return close;
}
