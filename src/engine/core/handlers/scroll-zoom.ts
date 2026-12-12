import { EventDispatcher } from '../events';
import { MouseWheel } from '../interactions';
import type { Handler, HandlerResult, NormalizedPointerEvent } from '../handler';

export type ScrollZoomOptions = Record<string, never>;

interface WheelPayload {
  direction: number;
  multiplier: number;
  x: number;
  y: number;
}

export class ScrollZoomHandler extends EventDispatcher implements Handler<ScrollZoomOptions> {
  readonly name = 'scrollZoom';
  private readonly _wheel: MouseWheel;

  constructor(element: HTMLElement, onGestureStart?: () => void) {
    super();
    this._wheel = new MouseWheel(element);
    this._wheel.on('mousewheel', (e: WheelPayload) => {
      onGestureStart?.();
      if (this._wheel.isEnabled()) this.fire('mousewheel', e);
    });
  }

  enable(): void {
    this._wheel.setEnabled(true);
  }
  disable(): void {
    this._wheel.setEnabled(false);
  }
  isEnabled(): boolean {
    return this._wheel.isEnabled();
  }
  setOptions(_opts: Partial<ScrollZoomOptions>): void {}
  getOptions(): Readonly<ScrollZoomOptions> {
    return {};
  }
  handlePointer(_ev: NormalizedPointerEvent): HandlerResult {
    return 'passthrough';
  }

  destroy(): void {
    this._wheel.destroy();
  }
}
