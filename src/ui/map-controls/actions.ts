import type { SourceLayerRef } from '../../domain/data/references';
import type { ControlIconName } from '../control-icons';
import {
  NativeControl,
  type ControlMap,
  type ChildControl,
  type Host,
  type ButtonOptions,
} from './buttons';

export interface NavigationOptions extends ButtonOptions {
  readonly showZoom?: boolean;
  readonly showHome?: boolean;
}

/** Camera actions use logical map scale and preserve the center in the current display CRS. */
export class NavigationControl extends NativeControl {
  constructor(protected override options: NavigationOptions = {}) {
    super();
  }
  protected mount(map: ControlMap, host: Host) {
    if (this.options.showZoom !== false) {
      const zoom = (factor: number) => {
        const camera = map.getCamera();
        map.jumpTo({ ...camera, scale: camera.scale * factor });
      };
      host.button('zoom-in', 'Zoom In', 'zoom-in', () => zoom(2));
      host.button('zoom-out', 'Zoom Out', 'zoom-out', () => zoom(0.5));
    }
    if (this.options.showHome !== false)
      host.button('home', 'Reset View', 'home', () => map.resetView());
  }
}

export interface HistoryControlOptions extends ButtonOptions {
  undoTitle?: string;
  redoTitle?: string;
}

/** History belongs to the authorized workspace, so a second map's commits refresh both buttons. */
export class HistoryControl extends NativeControl {
  constructor(protected override options: HistoryControlOptions = {}) {
    super();
  }
  protected mount(map: ControlMap, host: Host) {
    let busy = false;
    const perform = async (direction: 'undo' | 'redo') => {
      busy = true;
      update();
      try {
        if (direction === 'undo') await map.undoAsync();
        else await map.redoAsync();
      } finally {
        busy = false;
        update();
      }
    };
    const undo = host.button('undo', this.options.undoTitle ?? 'Undo', 'undo', () =>
      perform('undo'),
    );
    const redo = host.button('redo', this.options.redoTitle ?? 'Redo', 'redo', () =>
      perform('redo'),
    );
    const update = () => {
      undo.disabled = busy || !map.canUndo();
      redo.disabled = busy || !map.canRedo();
    };
    host.remember(map.on('history-changed', update));
    host.remember(map.on('access-changed', update));
    update();
  }
}

export interface ToolControlOptions extends ButtonOptions {
  readonly tool: string;
  readonly title: string;
  readonly icon: ControlIconName | Node;
  readonly target?: SourceLayerRef | (() => SourceLayerRef);
}

function toggle(map: ControlMap, host: Host, options: ToolControlOptions) {
  const { tool, title, icon, target } = options;
  const tools = map.tools;
  let release: (() => void) | undefined;
  const button = host.button(tool, title, icon, () => {
    const destination = typeof target === 'function' ? target() : target;
    const same = !target || matches(destination);
    if (tools.active() === tool && same) {
      tools.disable(tool);
      return;
    }
    if (destination) map.editing.setTarget(destination);
    release = tools.acquire(tool);
    update();
  });
  function matches(destination?: SourceLayerRef) {
    const current = map.services.get('editing')?.getTarget();
    return Boolean(
      destination &&
        current &&
        destination.sourceId === current.sourceId &&
        destination.dataLayerId === current.dataLayerId,
    );
  }
  const update = () => {
    let active = tools.active() === tool;
    if (active && target) {
      try {
        active = matches(typeof target === 'function' ? target() : target);
      } catch {
        active = false;
      }
    }
    button.disabled = !tools.list().includes(tool);
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  };
  host.remember(() => release?.());
  host.remember(map.on('tool', update));
  host.remember(map.on('sources', update));
  host.remember(map.on('access-changed', update));
  update();
}

/** A host tool participates in the same cancellation and keyboard rules as native modes. */
export class ToolControl extends NativeControl {
  constructor(protected override options: ToolControlOptions) {
    super();
  }
  protected mount(map: ControlMap, host: Host) {
    toggle(map, host, this.options);
  }
}

export interface MeasureControlOptions extends ButtonOptions {
  readonly mode?: 'length' | 'area' | 'distance';
  readonly icon?: Node;
}

export class MeasureControl extends NativeControl {
  constructor(protected override options: MeasureControlOptions = {}) {
    super();
  }
  protected mount(map: ControlMap, host: Host) {
    const area = this.options.mode === 'area';
    toggle(map, host, {
      tool: area ? 'measure-area' : 'measure-distance',
      title: area ? 'Measure area' : 'Measure length',
      icon: this.options.icon ?? (area ? 'measure-area' : 'measure-length'),
    });
  }
}

export interface VertexEditControlOptions extends ButtonOptions {
  readonly target?: SourceLayerRef;
}

export class VertexEditControl extends NativeControl {
  constructor(protected override options: VertexEditControlOptions = {}) {
    super();
  }
  protected mount(map: ControlMap, host: Host) {
    toggle(map, host, {
      tool: 'vertex',
      title: 'Edit Vertices',
      icon: 'edit',
      target: this.options.target,
    });
  }
}

export interface DrawFeatureControlOptions extends ButtonOptions {
  readonly source: string;
  readonly sourceLayer?: string;
  readonly type: 'point' | 'polyline' | 'polygon';
}
export class DrawFeatureControl extends NativeControl {
  constructor(protected override options: DrawFeatureControlOptions) {
    super();
  }
  protected mount(map: ControlMap, host: Host) {
    const { source, sourceLayer, type } = this.options;
    const layers = map
      .getSource(source)
      ?.getLayers()
      .filter(
        (item) =>
          item.geometry_type === type &&
          (!sourceLayer || item.id === sourceLayer || item.name === sourceLayer),
      );
    if (layers?.length !== 1) throw new Error('Drawing needs exactly one matching source layer');
    const target = { sourceId: source, dataLayerId: layers[0].id };
    toggle(map, host, { tool: 'draw', title: 'Draw ' + type, icon: type, target });
  }
}

/** Drawing and vertex previews share an explicit native target; selection is read from the local display. */
export interface EditToolbarOptions extends VertexEditControlOptions {
  readonly controls?: readonly ChildControl[];
  readonly drawSource?: string;
  readonly drawSourceLayer?: string;
  readonly showSelection?: boolean;
}
export class EditToolbar extends NativeControl {
  protected override classes = 'emap-ctrl-group emap-edit-toolbar';
  constructor(protected override options: EditToolbarOptions = {}) {
    super();
  }
  protected mount(map: ControlMap, host: Host) {
    if (this.options.controls) {
      for (const child of this.options.controls) {
        host.root.append(child.onAdd(map));
        host.remember(() => child.onRemove(map));
      }
      return;
    }
    const { target, drawSource, drawSourceLayer } = this.options;
    const resolve = () => {
      if (target) return target;
      if (!drawSource) return;
      const layers = map
        .getSource(drawSource)
        ?.getLayers()
        .filter(
          (layer) =>
            layer.geometry_type !== 'table' &&
            (!drawSourceLayer || layer.id === drawSourceLayer || layer.name === drawSourceLayer),
        );
      if (layers?.length !== 1) throw new Error('Choose a unique target layer for drawing');
      return { sourceId: drawSource, dataLayerId: layers[0].id };
    };
    if (this.options.showSelection !== false && map.tools.list().includes('select'))
      toggle(map, host, { tool: 'select', title: 'Select Features', icon: 'point' });
    toggle(map, host, { tool: 'vertex', title: 'Edit Vertices', icon: 'edit', target });
    const destination = resolve() ?? map.services.get('editing')?.getTarget();
    const kind =
      destination &&
      map
        .getSource(destination.sourceId)
        ?.getLayers()
        .find((item) => item.id === destination.dataLayerId)?.geometry_type;
    if (destination && kind && kind !== 'table')
      toggle(map, host, { tool: 'draw', title: 'Draw Feature', icon: kind, target: destination });
    if (map.services.has('editing')) {
      const erase = host.button(
        'delete',
        'Delete Selected Features',
        host.root.ownerDocument.createTextNode('×'),
        () => map.editing.deleteSelected(),
      );
      const update = () => {
        erase.disabled = !map.services.get('selection')?.getAll().length;
      };
      host.remember(map.on('selection', update));
      host.remember(map.on('access-changed', update));
      update();
    }
  }
}
