import type { XY } from '../../domain/data/dataset';
import type { EditingService } from '../../domain/edit/session';
import type { CRS } from '../../domain/geo/crs/crs';
import type { CameraState } from '../../domain/snapshots/map';
import type { Source } from '../../domain/source/config';
import type { BasemapVisibility } from '../../domain/style/basemap';
import type { LayerSpecification } from '../../domain/style/specification';
import type { Extent, InteractionService, SelectionService } from '../../domain/style/view';
import { createControlButton, createControlIcon, type ControlIconName } from '../control-icons';

/** Services a bundled toolbar can observe without owning the map. */
export interface ControlServices {
  basemap: BasemapVisibility;
  editing: Pick<EditingService, 'getTarget'>;
  selection: Pick<SelectionService, 'getAll'>;
}
/** Notifications used to refresh controls. */
export type ControlEvent =
  | 'commit'
  | 'history-changed'
  | 'access-changed'
  | 'selection'
  | 'style'
  | 'tool'
  | 'sources'
  | 'move'
  | 'crs'
  | 'resize';

/** The browser host surface used by the bundled controls. */
export interface ControlMap {
  readonly tools: Pick<InteractionService, 'active' | 'disable' | 'acquire' | 'list'>;
  readonly editing: Pick<EditingService, 'setTarget' | 'deleteSelected'>;
  readonly services: {
    has(name: keyof ControlServices): boolean;
    get<K extends keyof ControlServices>(name: K): ControlServices[K] | undefined;
  };
  on(name: ControlEvent, listener: () => void): () => void;
  getContainer(): HTMLElement;
  getLayers(): readonly LayerSpecification[];
  getSource(id: string): Pick<Source, 'getLayers' | 'type'> | undefined;
  setLayerVisibility(id: string, visible: boolean): void;
  getCamera(): CameraState;
  jumpTo(state: CameraState): void;
  resetView(): void;
  getExtent(): Extent;
  getZoom(): number;
  getDisplayCRS(): CRS;
  unproject(x: number, y: number): XY;
  canUndo(): boolean;
  canRedo(): boolean;
  undoAsync(): Promise<unknown>;
  redoAsync(): Promise<unknown>;
}

/** A toolbar item that can mount and detach independently. */
export interface ChildControl {
  onAdd(map: ControlMap): HTMLElement;
  onRemove(map: ControlMap): void;
}

type Cleanup = () => void;

export interface ButtonOptions {
  readonly className?: string;
  readonly onError?: (error: Error) => void;
}

export function attach(map: ControlMap, classes: string, options: ButtonOptions = {}) {
  const root = map.getContainer().ownerDocument.createElement('div');
  root.className = ['emap-ctrl', classes, options.className].filter(Boolean).join(' ');
  const cleanups: Cleanup[] = [];
  const message = root.ownerDocument.createElement('output');
  message.className = 'emap-control-status emap-control-status--error';
  message.hidden = true;
  let closed = false;
  const report = (reason: unknown) => {
    if (closed) return;
    const error = reason instanceof Error ? reason : new Error(String(reason));
    message.textContent = error.message;
    message.hidden = false;
    root.append(message);
    options.onError?.(error);
  };
  const button = (
    name: string,
    title: string,
    icon: ControlIconName | Node,
    run: () => unknown,
  ) => {
    const button = createControlButton({
      className: 'emap-ctrl-' + name,
      title,
      icon: typeof icon === 'string' ? createControlIcon(icon) : icon,
      aria: { 'aria-label': title },
      onClick() {
        if (closed || button.disabled) return;
        message.hidden = true;
        try {
          const result = run();
          if (result instanceof Promise) void result.catch(report);
        } catch (error) {
          report(error);
        }
      },
    });
    root.append(button);
    return button;
  };
  const teardown = () => {
    if (closed) return;
    closed = true;
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
    root.remove();
  };
  return {
    root,
    button,
    report,
    remember: (callback: Cleanup) => {
      cleanups.push(callback);
    },
    teardown,
  };
}
export type Host = ReturnType<typeof attach>;

export abstract class NativeControl implements ChildControl {
  private installed?: { map: ControlMap; host: Host };
  protected abstract mount(map: ControlMap, host: Host): void;
  protected classes = 'emap-ctrl-group';
  protected options: ButtonOptions = {};
  onAdd(map: ControlMap): HTMLElement {
    if (this.installed) throw new Error('Control is already installed');
    const host = attach(map, this.classes, this.options);
    this.installed = { map, host };
    try {
      this.mount(map, host);
      return host.root;
    } catch (error) {
      this.onRemove(map);
      throw error;
    }
  }
  onRemove(map: ControlMap): void {
    if (this.installed?.map !== map) return;
    const { host } = this.installed;
    this.installed = undefined;
    host.teardown();
  }
}
