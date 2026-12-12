import type { Context, Fiber } from 'cordis';
import type { EventDispatcher } from '../../core/events';
import type { FeatureEventFilter } from '../../core/feature-event-dispatcher';
import type { ControlContext } from '../../../runtime/services/controls';
import type { Control, ControlPosition } from '../../../ui/control';
import type { SurfaceContract } from '../../../runtime/services/contracts/surface';

interface Dependencies {
  ctx: Context;
  events: EventDispatcher;
  surface: Pick<SurfaceContract, '_controlContainers'>;
  controlContext: ControlContext;
}
interface ControlFactory {
  create(options?: unknown): Control;
}

interface ControlEntry {
  fiber?: Fiber;
  factory?: ControlFactory;
  disposal?: Promise<void>;
}

interface ControlSubscription {
  type: string;
  listener: unknown;
  wrapped: (event: unknown) => void;
}

export class ControlServiceImpl {
  private readonly entries = new Map<Control, ControlEntry>();
  private readonly factories = new Map<string, ControlFactory>();

  constructor(private readonly deps: Dependencies) {}

  addControl(control: Control, position?: ControlPosition): Promise<void> {
    return this.mountControl(control, position);
  }

  private async mountControl(
    control: Control,
    position: ControlPosition = 'top-left',
    factory?: ControlFactory,
  ): Promise<void> {
    if (this.entries.has(control)) throw new Error('Control is already mounted');
    const container = this.deps.surface._controlContainers.get(position);
    if (!container) throw new Error(`Unknown control position: ${position}`);
    const entry: ControlEntry = { factory };
    this.entries.set(control, entry);
    const owner = this;
    try {
      const fiber = this.deps.ctx.plugin({
        name: `control.${control.constructor.name}`,
        inject: control.inject,
        apply(ctx) {
          const { context, unsubscribe } = owner.scopedContext(ctx);
          ctx.effect(function* () {
            let element: HTMLElement | undefined = undefined;
            yield () => {
              try {
                unsubscribe();
              } finally {
                try {
                  control.onRemove(context);
                } catch (error) {
                  owner.deps.events.fire('error', { error });
                } finally {
                  element?.remove();
                  if (ctx.fiber.uid === null && !entry.disposal)
                    owner.forgetControl(control, entry);
                }
              }
            };
            element = control.onAdd(context);
            element.style.pointerEvents = 'auto';
            container.appendChild(element);
          });
        },
      });
      entry.fiber = fiber;
      await fiber.await();
    } catch (error) {
      await this.unmountControl(control, entry);
      throw error;
    }
  }

  async removeControl(control: Control): Promise<void> {
    const entry = this.entries.get(control);
    if (entry) await this.unmountControl(control, entry);
  }

  private unmountControl(control: Control, entry: ControlEntry): Promise<void> {
    entry.disposal ??= Promise.resolve()
      .then(() => entry.fiber?.dispose())
      .finally(() => this.forgetControl(control, entry));
    return entry.disposal;
  }

  private forgetControl(control: Control, entry: ControlEntry): void {
    if (this.entries.get(control) === entry) this.entries.delete(control);
  }

  registerFactory(id: string, create: (options?: unknown) => Control): () => Promise<void> {
    if (this.factories.has(id)) throw new Error(`Control factory already exists: ${id}`);
    const factory = { create };
    this.factories.set(id, factory);
    return async () => {
      if (this.factories.get(id) !== factory) return;
      this.factories.delete(id);
      const owned = [...this.entries].filter(([, entry]) => entry.factory === factory);
      await Promise.all(owned.map(([control, entry]) => this.unmountControl(control, entry)));
    };
  }

  async add(id: string, options?: unknown, position?: ControlPosition): Promise<Control> {
    const factory = this.factories.get(id);
    if (!factory) throw new Error(`Unknown control factory: ${id}`);
    const control = factory.create(options);
    await this.mountControl(control, position, factory);
    return control;
  }

  list(): readonly string[] {
    return [...this.factories.keys()];
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.entries.keys()].map((control) => this.removeControl(control)));
    this.factories.clear();
  }

  private scopedContext(ctx: Context) {
    const base = this.deps.controlContext;
    const context = Object.create(base) as ControlContext;
    const subscriptions = new Set<ControlSubscription>();
    let active = true;

    const removeSubscription = (subscription: ControlSubscription) => {
      subscriptions.delete(subscription);
      base.off(subscription.type, subscription.wrapped);
    };
    context.on = (type: string, filterOrListener: unknown, listener?: unknown) => {
      if (!active) throw new Error('Control is not mounted');
      const callback = (listener ?? filterOrListener) as (event: unknown) => void;
      const wrapped = (event: unknown) => callback(event);
      if (listener === undefined) base.on(type, wrapped);
      else base.on(type, filterOrListener as FeatureEventFilter, wrapped);
      subscriptions.add({ type, listener: callback, wrapped });
      return context;
    };
    context.off = (type: string, listener: unknown) => {
      for (const subscription of subscriptions) {
        if (subscription.type === type && subscription.listener === listener) {
          removeSubscription(subscription);
        }
      }
      return context;
    };
    context.fire = (type: string, data?: unknown) => {
      base.fire(type, data);
      return context;
    };
    context.watchMapLibreServices = (listener) => {
      let active = true;
      let initialized = false;
      let current: Parameters<typeof listener>[0];
      const publish = (manager: typeof current) => {
        if (!active || (initialized && current === manager)) return;
        initialized = true;
        current = manager;
        listener(manager);
      };
      const watchMapLibre = (provider: Context) => {
        publish(provider.mapLibre);
        return () => publish(undefined);
      };
      const fiber = ctx.inject(['mapLibre'], watchMapLibre);
      if (!initialized) publish(ctx.get('mapLibre'));
      return () => {
        active = false;
        void fiber.dispose();
      };
    };
    return {
      context,
      unsubscribe: () => {
        active = false;
        for (const subscription of subscriptions) removeSubscription(subscription);
      },
    };
  }
}
