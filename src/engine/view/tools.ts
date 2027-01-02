import type { InteractionService, Tool } from '../../domain/style/view';
import { EmapError } from '../../shared/emap-error';
import { EventDispatcher } from '../../shared/events';
import { disposeResources } from '../../shared/settle-disposals';

interface ToolLease {
  readonly prior?: Tool;
  readonly parent?: ToolLease;
  released: boolean;
}

export class ToolController extends EventDispatcher implements InteractionService {
  readonly #tools = new Map<string, Tool>();
  readonly #navigation = new Set<string>();
  readonly #leases = new Map<string, ToolLease>();
  #exclusive?: Tool;
  get current() {
    return this.#exclusive;
  }
  register(tool: Tool) {
    if (!tool.id.trim() || this.#tools.has(tool.id))
      throw new EmapError('INVALID_INPUT', 'Duplicate or empty tool name');
    const { id } = tool;
    this.#tools.set(id, tool);
    let attached = true;
    const release = () => {
      if (!attached) return;
      attached = false;
      this.#tools.delete(id);
      if (this.enabled(id)) this.deactivate(tool);
      else this.fire('change', { active: this.active() });
    };
    try {
      this.fire('change', { active: this.active() });
    } catch (error) {
      this.#tools.delete(id);
      throw error;
    }
    return release;
  }
  private require(id: string) {
    const tool = this.#tools.get(id);
    if (!tool) throw new EmapError('SERVICE_UNAVAILABLE', 'Tool unavailable', { id });
    return tool;
  }
  list() {
    return [...this.#tools.keys()];
  }
  active() {
    return this.#exclusive?.id;
  }
  enabled(id: string) {
    return this.#exclusive?.id === id || this.#navigation.has(id);
  }
  acquire(id: string) {
    const tool = this.require(id);
    const key = tool.mode === 'navigation' ? id : '';
    const prior = key ? (this.enabled(id) ? tool : undefined) : this.current;
    const entry: ToolLease = { prior, parent: this.#leases.get(key), released: false };
    this.activate(id);
    if (this.#tools.get(id) === tool && this.enabled(id)) this.#leases.set(key, entry);
    return () => {
      if (entry.released) return;
      entry.released = true;
      if (this.#leases.get(key) !== entry) return;
      this.#leases.delete(key);
      let previous = entry.prior;
      let owner = entry.parent;
      while (owner && (owner.released || !previous || this.#tools.get(previous.id) !== previous)) {
        previous = owner.prior;
        owner = owner.parent;
      }
      if (previous && this.#tools.get(previous.id) === previous) {
        this.activate(previous.id);
        if (owner && this.enabled(previous.id)) this.#leases.set(key, owner);
      } else this.disable(id);
    };
  }
  activate(id: string) {
    const next = this.require(id);
    if (next.mode === 'navigation') {
      this.enable(id);
      return;
    }
    const prior = this.#exclusive;
    if (next === prior) {
      this.#leases.delete('');
      return;
    }
    const priorLease = this.#leases.get('');
    if (prior) this.disable(prior.id);
    try {
      next.activate?.();
      this.#exclusive = next;
    } catch (error) {
      if (prior && this.#tools.get(prior.id) === prior) {
        prior.activate?.();
        this.#exclusive = prior;
        if (priorLease) this.#leases.set('', priorLease);
        this.fire('change', { active: prior.id });
      }
      throw error;
    }
    this.fire('change', { active: id });
  }
  enable(id: string) {
    const tool = this.require(id);
    if (tool.mode !== 'navigation') {
      this.activate(id);
      return;
    }
    this.#leases.delete(id);
    if (this.#navigation.has(id)) return;
    tool.activate?.();
    this.#navigation.add(id);
  }
  disable(id: string) {
    const tool = this.#tools.get(id);
    if (!tool || !this.enabled(id)) return;
    this.deactivate(tool);
  }
  private deactivate(tool: Tool) {
    this.#leases.delete(tool.mode === 'navigation' ? tool.id : '');
    if (tool === this.#exclusive) this.#exclusive = undefined;
    this.#navigation.delete(tool.id);
    disposeResources([
      () => tool.cancel?.(),
      () => tool.deactivate?.(),
      () => this.fire('change', { active: this.active() }),
    ]);
  }
  cancel() {
    try {
      this.#exclusive?.cancel?.();
    } finally {
      this.fire('cancel', {});
    }
  }
  dispose() {
    try {
      disposeResources(Array.from(this.#tools.keys(), (id) => () => this.disable(id)));
    } finally {
      this.#tools.clear();
      this.#leases.clear();
    }
  }
}
