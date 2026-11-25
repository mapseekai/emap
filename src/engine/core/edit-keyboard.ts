interface EditorKeyScope {
  readonly canvases: Set<EventTarget>;
  readonly bindings: Map<HTMLElement, number>;
  lastActive: HTMLElement | undefined;
}

const scopes = new WeakMap<Document, EditorKeyScope>();
const activityEvents = ['focusin', 'pointerdown', 'pointermove'] as const;

export function trackEditorCanvas(canvas: HTMLElement): () => void {
  const document = canvas.ownerDocument;
  const scope = scopes.get(document) ?? {
    canvases: new Set<EventTarget>(),
    bindings: new Map<HTMLElement, number>(),
    lastActive: undefined,
  };
  scopes.set(document, scope);
  scope.canvases.add(canvas);

  const markActive = () => {
    scope.lastActive = canvas;
  };
  for (const type of activityEvents) canvas.addEventListener(type, markActive, true);

  return () => {
    for (const type of activityEvents) canvas.removeEventListener(type, markActive, true);
    scope.canvases.delete(canvas);
    if (scope.lastActive === canvas) scope.lastActive = undefined;
    if (scope.canvases.size === 0) scopes.delete(document);
  };
}

export function bindEditorKeydown(
  host: { getCanvasContainer?(): HTMLElement },
  keydown: (event: KeyboardEvent) => void,
): () => void {
  if (typeof window === 'undefined') return () => {};
  const canvas = host.getCanvasContainer?.();
  const document = canvas?.ownerDocument;
  const keys = document?.defaultView ?? window;
  const scope = document && scopes.get(document);
  if (!canvas || !scope?.canvases.has(canvas)) {
    keys.addEventListener('keydown', keydown);
    return () => keys.removeEventListener('keydown', keydown);
  }

  scope.bindings.set(canvas, (scope.bindings.get(canvas) ?? 0) + 1);
  const route = (event: KeyboardEvent) => {
    if (!scope.canvases.has(canvas)) return;
    const targetCanvas = event.composedPath().find((target) => scope.canvases.has(target));
    const owner = targetCanvas ?? scope.lastActive;
    if (owner ? owner === canvas : scope.bindings.size === 1) keydown(event);
  };
  keys.addEventListener('keydown', route);
  return () => {
    keys.removeEventListener('keydown', route);
    const remaining = (scope.bindings.get(canvas) ?? 0) - 1;
    if (remaining > 0) scope.bindings.set(canvas, remaining);
    else scope.bindings.delete(canvas);
  };
}
