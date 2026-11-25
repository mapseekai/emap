export function listenForPopupDismissal(
  container: HTMLElement,
  keyTarget: HTMLElement | Document,
  close: (restoreFocus: boolean) => void,
): () => void {
  const doc = container.ownerDocument;
  const mouseDown = (event: MouseEvent) => {
    if (!event.composedPath().includes(container)) close(false);
  };
  const keyDown: EventListener = (event) => {
    if ((event as KeyboardEvent).key === 'Escape' && !event.defaultPrevented) {
      event.preventDefault();
      close(true);
    }
  };
  doc.addEventListener('mousedown', mouseDown);
  keyTarget.addEventListener('keydown', keyDown);
  return () => {
    doc.removeEventListener('mousedown', mouseDown);
    keyTarget.removeEventListener('keydown', keyDown);
  };
}
