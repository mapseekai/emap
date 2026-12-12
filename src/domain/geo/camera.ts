import { Tween } from '../../shared/tween';

export interface CameraOptions {
  /** Target centre in projected/data coords (= P8 `mapCoord` space). */
  center?: [number, number];
  /** Target zoom (WebMercator convenience; converted via host.scaleFromZoom). */
  zoom?: number;
  /** Target scale (= |mx|); CRS-agnostic. Takes precedence over `zoom`. */
  scale?: number;
}

export interface AnimationOptions {
  /** ms. Default 1000 for ease/fly. Ignored when animate:false. */
  duration?: number;
  /** t∈[0,1] → eased t. Default Tween.sineInOut. */
  easing?: (t: number) => number;
  /** false (or duration:0) ⇒ jump (no animation). Default true. */
  animate?: boolean;
}

export interface FlyToOptions extends CameraOptions, AnimationOptions {
  /** van-Wijk curvature. Default 1.42. */
  curve?: number;
  /** Average flight speed (screenfuls/sec). Overrides duration if set. */
  speed?: number;
}

export interface FitBoundsOptions extends AnimationOptions {
  /** Pixels of inset on every side. Default 0. */
  padding?: number;
  /** Clamp the fitted scale to <= scale(maxZoom-equivalent). */
  maxScale?: number;
}

export interface CameraState {
  center: [number, number];
  scale: number;
}

export interface CameraHost {
  getCameraState(): CameraState;
  applyCameraState(center: [number, number], scale: number): void;
  scaleFromZoom(zoom: number): number;
  getViewportSize(): { width: number; height: number };
  fire(type: string, e: { center: [number, number]; zoom: number; originalEvent: null }): void;
  requestRender(): void;
  cancelZoomAnimation?(): void;
}

const DEFAULT_DURATION = 1000;
const RHO_DEFAULT = 1.42;
const FLY_DEGENERATE_U = 1e-6;

function isFinitePair(p: [number, number]): boolean {
  return Number.isFinite(p[0]) && Number.isFinite(p[1]);
}

function animationDuration(value?: number): number {
  const duration = value ?? DEFAULT_DURATION;
  if (!Number.isFinite(duration) || duration < 0) {
    throw new Error('camera: duration must be a finite non-negative number');
  }
  return duration;
}

function interpolateCenter(from: CameraState, to: CameraState, t: number): [number, number] {
  return [
    from.center[0] + (to.center[0] - from.center[0]) * t,
    from.center[1] + (to.center[1] - from.center[1]) * t,
  ];
}

function interpolateCamera(from: CameraState, to: CameraState): (t: number) => CameraState {
  const logFrom = Math.log(from.scale);
  const logDelta = Math.log(to.scale) - logFrom;
  return (t) => ({
    center: interpolateCenter(from, to, t),
    scale: Math.exp(logFrom + logDelta * t),
  });
}

interface AnimationPlan {
  duration: number;
  sample: (t: number) => CameraState;
}

export class Camera {
  private _animation: { tween: Tween; finish(): void } | null = null;
  private _revision = 0;

  constructor(private _host: CameraHost) {}

  private _resolve(o: CameraOptions): CameraState {
    const cur = this._host.getCameraState();
    const center = o.center ?? cur.center;
    if (!isFinitePair(center)) throw new Error('camera: center must be finite');
    let scale = cur.scale;
    if (o.scale !== undefined) {
      scale = o.scale;
    } else if (o.zoom !== undefined) {
      if (!Number.isFinite(o.zoom)) throw new Error('camera: zoom must be finite');
      const s = this._host.scaleFromZoom(o.zoom);
      if (!Number.isFinite(s)) {
        throw new Error('camera: zoom is not meaningful for this CRS — pass { scale } instead');
      }
      scale = s;
    }
    if (!Number.isFinite(scale) || scale <= 0) {
      throw new Error('camera: scale must be a finite positive number');
    }
    return { center: [center[0], center[1]], scale };
  }

  private _payload(s: CameraState): {
    center: [number, number];
    zoom: number;
    originalEvent: null;
  } {
    return { center: [s.center[0], s.center[1]], zoom: Math.log2(s.scale), originalEvent: null };
  }

  isMoving(): boolean {
    return this._animation !== null;
  }

  jumpTo(o: CameraOptions): void {
    const target = this._resolve(o);
    const { scale } = this._host.getCameraState();
    if (this._cancel() !== this._revision) return;
    this._jump(target, scale);
  }

  private _jump(target: CameraState, previousScale: number): void {
    const zoomChanged = target.scale !== previousScale;
    const p = this._payload(target);
    this._host.fire('movestart', p);
    if (zoomChanged) this._host.fire('zoomstart', p);
    this._host.applyCameraState(target.center, target.scale);
    this._host.requestRender();
    this._host.fire('move', p);
    if (zoomChanged) this._host.fire('zoom', p);
    this._host.fire('moveend', p);
    if (zoomChanged) this._host.fire('zoomend', p);
  }

  easeTo(o: CameraOptions & AnimationOptions): void {
    if (o.animate === false || o.duration === 0) {
      this.jumpTo(o);
      return;
    }
    const target = this._resolve(o);
    const duration = animationDuration(o.duration);
    this._animate(target, o.easing, (from) => ({
      duration,
      sample: interpolateCamera(from, target),
    }));
  }

  setCenter(center: [number, number]): void {
    this.jumpTo({ center });
  }
  setZoom(zoom: number): void {
    this.jumpTo({ zoom });
  }
  zoomTo(zoom: number, o: AnimationOptions = {}): void {
    this.easeTo({ zoom, ...o });
  }
  panTo(center: [number, number], o: AnimationOptions = {}): void {
    this.easeTo({ center, ...o });
  }

  panBy(offset: [number, number], o: AnimationOptions = {}): void {
    const { center, scale } = this._host.getCameraState();
    const next: [number, number] = [center[0] + offset[0] / scale, center[1] + offset[1] / -scale];
    this.easeTo({ center: next, ...o });
  }

  fitBounds(b: import('./bounds').Bounds, o: FitBoundsOptions = {}): void {
    const { width, height } = this._host.getViewportSize();
    const pad = o.padding ?? 0;
    const vw = Math.max(1, width - 2 * pad);
    const vh = Math.max(1, height - 2 * pad);
    const center: [number, number] = [b.centerX, b.centerY];
    const bw = b.width;
    const bh = b.height;
    let scale: number;
    if (!b.hasBounds() || (bw <= 0 && bh <= 0)) {
      scale = this._host.getCameraState().scale;
    } else {
      const sx = bw > 0 ? vw / bw : Infinity;
      const sy = bh > 0 ? vh / bh : Infinity;
      scale = Math.min(sx, sy);
    }
    if (o.maxScale !== undefined) scale = Math.min(scale, o.maxScale);
    if (!Number.isFinite(scale) || scale <= 0) scale = this._host.getCameraState().scale;
    this.easeTo({ center, scale, ...o });
  }

  flyTo(o: FlyToOptions): void {
    const target = this._resolve(o);
    if (o.animate === false || o.duration === 0) {
      this.jumpTo(o);
      return;
    }
    const duration = animationDuration(o.duration);
    if (o.speed != null && (!Number.isFinite(o.speed) || o.speed <= 0)) {
      throw new Error('camera: speed must be a finite positive number');
    }
    const rho = o.curve ?? RHO_DEFAULT;
    const { width } = this._host.getViewportSize();
    this._animate(target, o.easing, (from) => {
      const u1 =
        Math.hypot(target.center[0] - from.center[0], target.center[1] - from.center[1]) *
        Math.max(from.scale, 1e-9);
      if (u1 < FLY_DEGENERATE_U) {
        const length = Math.abs(Math.log(from.scale / target.scale)) / rho;
        return {
          duration: o.speed == null ? duration : (1000 * length) / o.speed,
          sample: interpolateCamera(from, target),
        };
      }

      const w0 = width / from.scale;
      const w1 = width / target.scale;
      const rho2 = rho * rho;
      const rCoeff = (wk: number, sign: number) => {
        const b = (w1 * w1 - w0 * w0 + sign * rho2 * rho2 * u1 * u1) / (2 * wk * rho2 * u1);
        return Math.log(Math.sqrt(b * b + 1) - b);
      };
      const r0 = rCoeff(w0, +1);
      const length = (rCoeff(w1, -1) - r0) / rho;
      return {
        duration: o.speed == null ? duration : (1000 * length) / o.speed,
        sample: (t) => {
          const distance = t * length;
          const w = w0 * (Math.cosh(r0) / Math.cosh(rho * distance + r0));
          return { center: interpolateCenter(from, target, t), scale: width / w };
        },
      };
    });
  }

  private _animate(
    target: CameraState,
    easing: AnimationOptions['easing'],
    plan: (from: CameraState) => AnimationPlan,
  ): void {
    if (this._cancel() !== this._revision) return;
    const from = this._host.getCameraState();
    const { duration, sample } = plan(from);
    if (duration === 0) {
      this._jump(target, from.scale);
      return;
    }

    const tween = new Tween(easing ?? Tween.sineInOut);
    let lastState = from;
    let zoomStarted = false;
    const animation = {
      tween,
      finish: () => {
        const payload = this._payload(lastState);
        this._host.fire('moveend', payload);
        if (zoomStarted) this._host.fire('zoomend', payload);
      },
    };
    const current = () => this._animation === animation;
    this._animation = animation;

    tween.on('change', ({ value }: { value: number }) => {
      if (!current()) return;
      const done = value >= 1;
      lastState = done ? target : sample(value);
      this._host.applyCameraState(lastState.center, lastState.scale);
      if (!current()) return;
      this._host.requestRender();
      if (!current()) return;
      const payload = this._payload(lastState);
      this._host.fire('move', payload);
      if (!current()) return;
      if (zoomStarted) this._host.fire('zoom', payload);
      if (done && current()) {
        this._animation = null;
        tween.stop();
        animation.finish();
      }
    });

    try {
      const start = this._payload(from);
      this._host.fire('movestart', start);
      if (!current()) return;
      if (target.scale !== from.scale) {
        zoomStarted = true;
        this._host.fire('zoomstart', start);
      }
      if (current()) tween.start(0, 1, duration);
    } catch (error) {
      if (current()) {
        this._animation = null;
        tween.stop();
      }
      throw error;
    }
  }

  private _cancel(): number {
    const revision = ++this._revision;
    const animation = this._animation;
    this._animation = null;
    animation?.tween.stop();
    this._host.cancelZoomAnimation?.();
    animation?.finish();
    return revision;
  }

  stop(): void {
    this._cancel();
  }
}
