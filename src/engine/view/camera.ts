import type { CancellationSignal } from '../../shared/cancellation-signal';
import type { CameraTransition } from '../../domain/style/camera';
import type { XY } from '../../domain/data/dataset';
import { Bounds } from '../../domain/geo/bounds';
import type { CRS } from '../../domain/geo/crs/crs';
import { Viewport } from '../../domain/geo/viewport';
import type { CameraState } from '../../domain/snapshots/map';
import type { Extent, ViewChange } from '../../domain/style/view';
import { EmapError } from '../../shared/emap-error';
import { EventDispatcher } from '../../shared/events';

function valid(state: CameraState) {
  if (
    state.center.length !== 2 ||
    !state.center.every(Number.isFinite) ||
    !state.center.every((value) => Number.isFinite(value * state.scale)) ||
    !Number.isFinite(state.scale) ||
    state.scale <= 0
  )
    throw new EmapError('INVALID_INPUT', 'Camera needs a finite center and positive scale');
}
export function crsText(crs: CRS): string {
  if (crs.type === 'unknown') throw new EmapError('CRS_REQUIRED', 'Unknown display CRS');
  return typeof crs.coordinateSystem === 'string'
    ? crs.coordinateSystem
    : JSON.stringify(crs.coordinateSystem);
}

export class DisplayCamera extends EventDispatcher {
  readonly view = new Viewport();
  #animation?: { frame: number; release: () => void };
  #revision = 0;
  #pending?: { home: Bounds; fit?: Bounds };
  #crs: CRS;
  constructor(
    crs: CRS,
    width: number,
    height: number,
    private readonly host?: HTMLElement,
  ) {
    super();
    this.#crs = crs;
    this.view.setCRS(crsText(crs));
    const home =
      crs.coordinateSystem === 'EPSG:3857'
        ? new Bounds(-20037508, -20037508, 20037508, 20037508)
        : new Bounds(-180, -90, 180, 90);
    if (width <= 0 || height <= 0) this.#pending = { home, fit: home };
    this.view.updateSize(this.#pending ? 1 : width, this.#pending ? 1 : height);
    this.view.setExtent(home);
  }
  get measurable() {
    return (
      !this.#pending && (!this.host || (this.host.clientWidth > 0 && this.host.clientHeight > 0))
    );
  }
  get revision() {
    return this.#revision;
  }
  get crs() {
    return this.#crs;
  }
  get state() {
    return this.view.getCameraState();
  }
  get extent(): Extent {
    const [x0, y0, x1, y1] = this.view.getViewBounds() ?? [];
    return [x0 === 0 ? 0 : x0, y0 === 0 ? 0 : y0, x1 === 0 ? 0 : x1, y1 === 0 ? 0 : y1];
  }
  get zoom() {
    return Math.log2(this.view.getMapScale());
  }
  private changed(token?: string) {
    this.#revision++;
    this.fire<ViewChange>('move', {
      camera: this.state,
      extent: this.extent,
      crs: structuredClone(this.crs),
      token,
    });
  }
  resize(width: number, height: number) {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0)
      return false;
    if (!this.#pending && width === this.view.width && height === this.view.height) return false;
    const { center, scale } = this.state;
    this.stop();
    this.view.updateSize(width, height);
    const pending = this.#pending;
    if (pending) {
      this.#pending = undefined;
      this.view.clearInitialState();
      this.view.setExtent(pending.home);
    }
    if (pending?.fit) this.view.setExtent(pending.fit);
    else this.view.applyCameraState(center, scale);
    this.fire('resize', { width, height });
    this.changed();
    return true;
  }
  setExtent(extent: Extent, initial = false, token?: string) {
    if (
      extent.length !== 4 ||
      !extent.every(Number.isFinite) ||
      extent[0] >= extent[2] ||
      extent[1] >= extent[3]
    )
      throw new EmapError('INVALID_INPUT', 'Invalid display bounds');
    this.stop();
    if (initial) this.view.clearInitialState();
    const fit = new Bounds(...extent);
    if (this.#pending) this.#pending = { home: initial ? fit : this.#pending.home, fit };
    this.view.setExtent(fit);
    this.changed(token);
  }
  resetInitial(extent = this.extent) {
    this.setExtent(extent, true);
  }
  reset() {
    this.stop();
    if (this.#pending) this.#pending.fit = this.#pending.home;
    this.view.reset();
    this.changed();
  }
  private useCamera() {
    this.stop();
    if (this.#pending) this.#pending.fit = undefined;
  }
  setCRS(crs: CRS, state: CameraState) {
    valid(state);
    this.view.setCRS(crsText(crs));
    this.#crs = crs;
    this.jumpTo(state);
    this.resetInitial();
  }
  pan(dx: number, dy: number) {
    this.useCamera();
    this.view.pan(dx, dy);
    this.changed();
  }
  zoomAt(pixel: XY, factor: number) {
    const view = this.view;
    const before = view.unproject(...pixel);
    const { center, scale } = this.state;
    this.useCamera();
    view.applyCameraState(center, scale * Math.min(4, Math.max(0.25, factor)));
    const [x, y] = view.project(...before);
    view.pan(pixel[0] - x, pixel[1] - y);
    this.changed();
  }
  jumpTo(state: CameraState, token?: string) {
    valid(state);
    this.useCamera();
    this.view.applyCameraState(state.center, state.scale);
    this.changed(token);
  }
  easeTo(options: CameraTransition) {
    const { center, scale, anchor, offset, duration = 300, signal } = options;
    if (offset) {
      if (
        offset.length !== 2 ||
        !offset.every(Number.isFinite) ||
        center ||
        scale !== undefined ||
        anchor
      )
        throw new EmapError('INVALID_INPUT', 'Expected a two-dimensional pan in CSS pixels');
      const destination = this.view.unproject(
        this.view.width / 2 - offset[0],
        this.view.height / 2 - offset[1],
      );
      const target = { center: destination, scale: this.state.scale };
      valid(target);
      this.animate(target, duration, signal);
    } else {
      if (anchor && (anchor.length !== 2 || !anchor.every(Number.isFinite) || center))
        throw new EmapError('INVALID_INPUT', 'A pixel anchor requires a zoom without a center');
      if (!center && scale === undefined)
        throw new EmapError('INVALID_INPUT', 'Choose a center, pan offset or scale');
      const target: CameraState = {
        center: center ? [...center] : this.state.center,
        scale: scale ?? this.state.scale,
      };
      valid(target);
      this.animate(target, duration, signal, anchor);
    }
  }
  flyTo(target: CameraState, duration = 300, signal?: AbortSignal) {
    valid(target);
    const [x, y] = this.view.project(...target.center);
    const span = Math.max(
      Math.abs(x / this.view.width - 0.5),
      Math.abs(y / this.view.height - 0.5),
    );
    const lift =
      span > 1
        ? Math.max(0, Math.log(span) + 0.5 * (Math.log(target.scale) - Math.log(this.state.scale)))
        : 0;
    this.animate(target, duration, signal, undefined, lift);
  }
  private animate(
    target: CameraState,
    duration: number,
    signal?: CancellationSignal,
    anchor?: Readonly<XY>,
    lift = 0,
  ) {
    if (!Number.isFinite(duration) || duration < 0)
      throw new EmapError('INVALID_INPUT', 'Invalid flight duration');
    if (signal?.aborted || (this.host && !this.host.isConnected)) return;
    this.useCamera();
    const from = this.state;
    const [cx, cy] = target.center;
    const endScale = target.scale;
    const ratio = endScale / from.scale;
    const pixel: XY | undefined = anchor && [...anchor];
    const fixed = pixel && this.view.unproject(...pixel);
    const apply = (t: number) => {
      const w = t * t * (3 - 2 * t);
      const center: XY = [from.center[0] * (1 - w) + cx * w, from.center[1] * (1 - w) + cy * w];
      let scale = endScale;
      if (t < 1 && (lift > 0 || from.scale !== endScale)) {
        scale =
          Number.isFinite(ratio) && ratio > 0
            ? from.scale * ratio ** w
            : Math.exp(Math.log(from.scale) * (1 - w) + Math.log(endScale) * w);
        if (lift) scale *= Math.exp(-4 * w * (1 - w) * lift);
      }
      this.view.applyCameraState(center, scale);
      if (fixed && pixel) {
        const [x, y] = this.view.project(...fixed);
        this.view.pan(pixel[0] - x, pixel[1] - y);
      }
    };
    if (duration === 0) {
      apply(1);
      this.changed();
      return;
    }
    const start = performance.now();
    const abort = () => this.stop();
    const advance = (time: number) => {
      if (this.#animation !== flight) return;
      if (this.host && !this.host.isConnected) return this.stop();
      const progress = Math.max(0, Math.min((time - start) / duration, 1));
      apply(progress);
      if (progress === 1) this.stop();
      else flight.frame = requestAnimationFrame(advance);
      this.changed();
    };
    const flight = {
      frame: requestAnimationFrame(advance),
      release: () => signal?.removeEventListener('abort', abort),
    };
    this.#animation = flight;
    signal?.addEventListener('abort', abort, { once: true });
  }
  stop() {
    const flight = this.#animation;
    if (!flight) return;
    this.#animation = undefined;
    cancelAnimationFrame(flight.frame);
    flight.release();
  }
}
