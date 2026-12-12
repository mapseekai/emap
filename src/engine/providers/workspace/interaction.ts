import type { HandlerConstructor } from '../../../runtime/services/contracts/interaction';
import type { Handler } from '../../core/handler';
import { HandlerManager } from '../../core/handler-manager';
import { trackEditorCanvas } from '../../core/edit-keyboard';
import type { SurfaceContract as SurfaceServiceImpl } from '../../../runtime/services/contracts/surface';

interface Dependencies {
  surface: Pick<SurfaceServiceImpl, 'getCanvasContainer'>;
}

export class InteractionServiceImpl {
  _handlers!: HandlerManager;

  private registrations = new Map<
    string,
    {
      handler: Handler;
      options: import('../../core/handler-manager').HandlerRegistration & {
        mode?: string;
        roles?: readonly string[];
        blocks?: readonly string[];
      };
      release: () => void;
    }
  >();
  private suspended = new Set<Handler>();
  private mode = 'none';
  private releaseKeyboardRoot?: () => void;
  initialize(): void {
    this.releaseKeyboardRoot?.();
    const canvas = this.deps.surface.getCanvasContainer();
    this._handlers.attach(canvas);
    this.releaseKeyboardRoot = trackEditorCanvas(canvas);
  }
  get(name: string): Handler | undefined {
    return this._handlers.get(name);
  }
  require(name: string): Handler;
  require<T extends Handler>(name: string, expected: HandlerConstructor<T>): T;
  require(name: string, expected?: HandlerConstructor): Handler {
    const handler = this.get(name);
    if (!handler) throw new Error(`Interaction plugin is not loaded: ${name}`);
    if (expected && !(handler instanceof expected)) {
      throw new Error(`Unexpected interaction handler for ${name}: expected ${expected.name}`);
    }
    return handler;
  }
  register(
    handler: Handler,
    options: import('../../core/handler-manager').HandlerRegistration & {
      mode?: string;
      roles?: readonly string[];
      blocks?: readonly string[];
    } = {},
  ): () => void {
    const previous = this.registrations.get(handler.name);
    const release = this._handlers.register(handler, options);
    if (previous && previous.handler !== handler) this.suspended.delete(previous.handler);
    const record = { handler, options, release };
    this.registrations.set(handler.name, record);
    this.syncMode(this.mode);
    return () => {
      if (this.registrations.get(handler.name) !== record) return;
      this.registrations.delete(handler.name);
      this.suspended.delete(handler);
      release();
      this.syncMode(this.mode);
    };
  }
  syncMode(mode: string): void {
    this.mode = mode;
    const blocked = new Set<string>();
    for (const { options } of this.registrations.values()) {
      if (options.mode === mode) for (const role of options.blocks ?? []) blocked.add(role);
    }
    for (const { handler, options } of this.registrations.values()) {
      const shouldSuspend = options.roles?.some((role) => blocked.has(role)) ?? false;
      if (shouldSuspend && handler.isEnabled()) {
        this.suspended.add(handler);
        handler.disable();
      } else if (!shouldSuspend && this.suspended.delete(handler)) {
        handler.enable();
      }
    }
    this._handlers.refreshCursor();
  }
  dispose(): void {
    try {
      for (const record of [...this.registrations.values()].reverse()) record.release();
      this.registrations.clear();
      this.suspended.clear();
      this._handlers.detach();
    } finally {
      this.releaseKeyboardRoot?.();
      this.releaseKeyboardRoot = undefined;
    }
  }

  constructor(private readonly deps: Dependencies) {
    this._handlers = new HandlerManager();
  }
}
