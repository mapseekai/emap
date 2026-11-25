import { type Handler, isHandler, type NormalizedPointerEvent } from './handler';

export interface HandlerRegistration {
  priority?: number;
  before?: readonly string[];
  after?: readonly string[];
  group?: string;
}

interface RegisteredHandler {
  handler: Handler;
  options: HandlerRegistration;
  sequence: number;
}

const handlerOwners = new WeakMap<Handler, HandlerManager>();

/** @internal */
export function getHandlerManager(handler: Handler): HandlerManager | undefined {
  return handlerOwners.get(handler);
}

export class HandlerManager {
  private _registrations = new Map<string, RegisteredHandler>();
  private _order: string[] = [];
  private _sequence = 0;
  private updatingRegistrations = false;
  private _element: HTMLElement | null = null;
  private _exclusive: Handler | null = null;
  private _pointerSink: ((ev: NormalizedPointerEvent) => void) | null = null;
  private _suppressNextClick = false;
  private _exclusiveGestureMoved = false;
  private _onDown = (e: PointerEvent) => {
    this._suppressNextClick = false;
    this._exclusiveGestureMoved = false;
    this._dispatch(this._norm(e, 'down'));
  };
  private _onMove = (e: PointerEvent) => this._dispatch(this._norm(e, 'move'));
  private _onUp = (e: PointerEvent) => this._dispatch(this._norm(e, 'up'));
  private _onClick = (e: MouseEvent) => this._dispatch(this._norm(e, 'click'));
  private _onContextMenu = (e: MouseEvent) => this._dispatch(this._norm(e, 'contextmenu'));
  private _onDblClick = (e: MouseEvent) => this._dispatch(this._norm(e, 'dblclick'));

  /** Register a handler with configuration-time ordering and owner-safe removal. */
  register(handler: Handler, options: HandlerRegistration = {}): () => void {
    return this.updateRegistrations(() => {
      if (!isHandler(handler))
        throw new Error('HandlerManager.register: argument is not a valid Handler');
      this.assertHandlerAvailable(handler);
      const priority = options.priority ?? 0;
      if (!Number.isFinite(priority)) throw new Error('Handler priority must be finite');
      const { name } = handler;
      const record: RegisteredHandler = {
        handler,
        options: {
          ...options,
          priority,
          before: [...(options.before ?? [])],
          after: [...(options.after ?? [])],
        },
        sequence: this._sequence,
      };
      const next = new Map(this._registrations);
      next.set(name, record);
      const order = this._resolveOrder(next);
      const previous = this.get(name);
      const replaced = previous !== handler ? previous : undefined;
      const readCursor = () => {
        const exclusive = replaced === this._exclusive ? null : this._exclusive;
        const cursor = this._element ? this.resolveCursor(next, order, exclusive) : undefined;
        this.assertHandlerAvailable(handler);
        return cursor;
      };
      // Validate the candidate before touching the previous handler. Cleanup can enable siblings.
      let cursor = readCursor();
      if (replaced) {
        cursor = this.prepareReplacement(replaced, readCursor);
        this.releaseOwnership(replaced);
      }
      this._registrations = next;
      this._order = order;
      this._sequence++;
      handlerOwners.set(handler, this);
      if (cursor !== undefined) this._applyCursor(cursor);
      return () => {
        if (this._registrations.get(name) === record) this.unregister(name);
      };
    });
  }

  unregister(name: string): void {
    this.updateRegistrations(() => {
      const handler = this.get(name);
      if (!handler) return;
      try {
        handler.disable();
      } finally {
        this.releaseOwnership(handler);
        this._registrations.delete(name);
        this._order = this._resolveOrder(this._registrations);
        this.refreshCursor();
      }
    });
  }

  private updateRegistrations<T>(update: () => T): T {
    if (this.updatingRegistrations) {
      throw new Error('Cannot modify handler registrations during a registration update');
    }
    this.updatingRegistrations = true;
    try {
      return update();
    } finally {
      this.updatingRegistrations = false;
    }
  }

  private assertHandlerAvailable(handler: Handler): void {
    const owner = handlerOwners.get(handler);
    if (owner && owner !== this) {
      throw new Error(`Handler ${handler.name} is already registered with another manager`);
    }
  }

  private prepareReplacement(
    handler: Handler,
    readCursor: () => string | undefined,
  ): string | undefined {
    const enabled = handler.isEnabled();
    const cursor = this._element?.style.cursor;
    try {
      handler.disable();
      return readCursor();
    } catch (error: unknown) {
      try {
        if (enabled !== handler.isEnabled()) {
          if (enabled) handler.enable();
          else handler.disable();
        }
      } catch (rollbackError: unknown) {
        throw new AggregateError([error, rollbackError], 'Failed to restore the replaced handler');
      } finally {
        if (cursor !== undefined) this._applyCursor(cursor);
      }
      throw error;
    }
  }

  private releaseOwnership(handler: Handler): void {
    if (this._exclusive === handler) {
      this._exclusive = null;
      this._exclusiveGestureMoved = false;
      this._suppressNextClick = true;
    }
    handlerOwners.delete(handler);
  }

  private _resolveOrder(registrations: ReadonlyMap<string, RegisteredHandler>): string[] {
    const incoming = new Map([...registrations.keys()].map((name) => [name, 0]));
    const edges = new Map([...registrations.keys()].map((name) => [name, new Set<string>()]));
    const edge = (from: string, to: string): void => {
      if (!registrations.has(from) || !registrations.has(to) || edges.get(from)!.has(to)) return;
      edges.get(from)!.add(to);
      incoming.set(to, incoming.get(to)! + 1);
    };
    for (const [name, { options }] of registrations) {
      for (const other of options.before ?? []) edge(name, other);
      for (const other of options.after ?? []) edge(other, name);
    }
    const compare = (a: string, b: string) =>
      (registrations.get(b)!.options.priority ?? 0) -
        (registrations.get(a)!.options.priority ?? 0) ||
      registrations.get(a)!.sequence - registrations.get(b)!.sequence;
    const ready = [...incoming]
      .filter(([, count]) => count === 0)
      .map(([name]) => name)
      .sort(compare);
    const result: string[] = [];
    while (ready.length) {
      const name = ready.shift()!;
      result.push(name);
      for (const next of edges.get(name)!) {
        incoming.set(next, incoming.get(next)! - 1);
        if (incoming.get(next) === 0) {
          ready.push(next);
          ready.sort(compare);
        }
      }
    }
    if (result.length !== registrations.size) throw new Error('Handler ordering cycle');
    return result;
  }

  /** Is a sibling handler currently registered AND enabled? */
  isEnabledByName(name: string): boolean {
    return this.get(name)?.isEnabled() ?? false;
  }

  get(name: string): Handler | undefined {
    return this._registrations.get(name)?.handler;
  }

  /** Legacy `interactive` shim: toggles the pan + zoom handlers together. */
  applyInteractive(interactive: boolean): void {
    for (const { handler, options } of this._registrations.values()) {
      if (options.group !== 'navigation') continue;
      if (interactive) handler.enable();
      else handler.disable();
    }
  }

  /** Install the single pointer-listener set + start arbitrating. */
  attach(element: HTMLElement): void {
    this.detach();
    this._element = element;
    element.addEventListener('pointerdown', this._onDown);
    window.addEventListener('pointermove', this._onMove);
    window.addEventListener('pointerup', this._onUp);
    element.addEventListener('click', this._onClick);
    element.addEventListener('contextmenu', this._onContextMenu);
    element.addEventListener('dblclick', this._onDblClick);
  }

  /** Remove all listeners and clear any active exclusive gesture. */
  detach(): void {
    if (!this._element) return;
    this._element.removeEventListener('pointerdown', this._onDown);
    window.removeEventListener('pointermove', this._onMove);
    window.removeEventListener('pointerup', this._onUp);
    this._element.removeEventListener('click', this._onClick);
    this._element.removeEventListener('contextmenu', this._onContextMenu);
    this._element.removeEventListener('dblclick', this._onDblClick);
    this._element.style.cursor = '';
    this._element = null;
    this._exclusive = null;
    this._pointerSink = null;
    this._suppressNextClick = false;
    this._exclusiveGestureMoved = false;
  }

  /** Install (or clear with `null`) a passive observer fed click + non-gesture move. */
  setPointerSink(sink: ((ev: NormalizedPointerEvent) => void) | null): void {
    this._pointerSink = sink;
  }

  private _norm(
    e: PointerEvent | MouseEvent,
    kind: NormalizedPointerEvent['kind'],
  ): NormalizedPointerEvent {
    const r = (this._element as HTMLElement).getBoundingClientRect();
    return {
      kind,
      point: { x: e.clientX - r.left, y: e.clientY - r.top },
      modifiers: { shift: e.shiftKey, ctrl: e.ctrlKey, alt: e.altKey, meta: e.metaKey },
      button: 'button' in e ? e.button : 0,
      originalEvent: e,
    };
  }

  private _orderedEnabled(
    registrations: ReadonlyMap<string, RegisteredHandler> = this._registrations,
    order: readonly string[] = this._order,
  ): Handler[] {
    const out: Handler[] = [];
    for (const name of order) {
      const handler = registrations.get(name)?.handler;
      if (handler?.isEnabled()) out.push(handler);
    }
    return out;
  }

  private _dispatch(ev: NormalizedPointerEvent): void {
    const hadExclusive = this._exclusive !== null;
    if (ev.kind === 'move' && !hadExclusive) this._suppressNextClick = false;
    this._dispatchInner(ev);
    this._applyCursor();
  }

  private _dispatchInner(ev: NormalizedPointerEvent): void {
    if (ev.kind === 'click' && this._suppressNextClick) {
      this._suppressNextClick = false;
      return;
    }

    if (this._pointerSink) {
      if (ev.kind === 'click' || (ev.kind === 'move' && !this._exclusive)) {
        this._pointerSink(ev);
      }
    }
    if (this._exclusive && (ev.kind === 'move' || ev.kind === 'up')) {
      if (ev.kind === 'move') this._exclusiveGestureMoved = true;
      const r = this._exclusive.handlePointer(ev);
      if (this._exclusiveGestureMoved && (ev.kind === 'up' || r !== 'exclusive')) {
        this._suppressNextClick = true;
        this._exclusiveGestureMoved = false;
      }
      if (r !== 'exclusive') this._exclusive = null;
      return;
    }
    for (const h of this._orderedEnabled()) {
      const r = h.handlePointer(ev);
      if (r === 'exclusive') {
        this._exclusive = h;
        return;
      }
      if (r === 'consumed') return;
    }
  }

  private resolveCursor(
    registrations: ReadonlyMap<string, RegisteredHandler>,
    order: readonly string[],
    exclusive: Handler | null,
  ): string {
    if (exclusive?.isEnabled()) {
      const cursor = exclusive.getCursor?.();
      if (cursor) return cursor;
    }
    for (const handler of this._orderedEnabled(registrations, order)) {
      const cursor = handler.getCursor?.();
      if (cursor) return cursor;
    }
    return '';
  }

  private _applyCursor(cursor?: string): void {
    if (!this._element) return;
    const value = cursor ?? this.resolveCursor(this._registrations, this._order, this._exclusive);
    if (this._element.style.cursor !== value) {
      this._element.style.cursor = value;
    }
  }

  /**
   * Recompute the effective cursor. Call after a handler changes
   * cursor-relevant state OUTSIDE a pointer event (e.g. enable()/disable()
   * flipping a mode). No-op when not attached.
   */
  refreshCursor(): void {
    this._applyCursor();
  }
}
