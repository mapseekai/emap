import { EventDispatcher } from './events';
import { Timer, Tween, type TimerTick } from '../../shared/tween';

function MouseWheelDirection() {
  let prevTime = 0;
  let getAvgDir: ((val: number) => number) | null = null;

  return function (delta: number, now: number) {
    const dir = delta > 0 ? 1 : delta < 0 ? -1 : 0;
    if (!getAvgDir || now - prevTime > 300) {
      getAvgDir = limitedAverage(3);
    }
    prevTime = now;
    const avg = getAvgDir(dir) || dir;
    return avg > 0 ? 1 : avg < 0 ? -1 : 0;
  };
}

function limitedAverage(maxSize: number) {
  const arr: number[] = [];
  return function (val: number) {
    arr.push(val);
    if (arr.length > maxSize) arr.shift();
    const sum = arr.reduce((acc, v) => acc + v, 0);
    return sum / arr.length;
  };
}

const DEFAULT_SUSTAIN_INTERVAL = 150;
const DEFAULT_FADE_DELAY = 70;

export class MouseWheel extends EventDispatcher {
  private _state: 'enabled' | 'disabled' | 'destroyed' = 'disabled';
  private _active: boolean = false;
  private _timer: Timer = new Timer();
  private _sustainInterval = DEFAULT_SUSTAIN_INTERVAL;
  private _fadeDelay = DEFAULT_FADE_DELAY;
  private _eventTime: number = 0;
  private _getAverageRate = limitedAverage(10);
  private _getWheelDirection = MouseWheelDirection();
  private _wheelDirection: number = 0;
  private _mouseX: number = 0;
  private _mouseY: number = 0;

  private _wheelHandler = (e: WheelEvent) => this._handleWheel(e);

  constructor(private _element: HTMLElement) {
    super();
    this._timer.on<TimerTick>('tick', (e) => this._onTick(e));
    this.setEnabled(true);
  }

  isEnabled(): boolean {
    return this._state === 'enabled';
  }

  setEnabled(enabled: boolean): void {
    if (this._state === 'destroyed' || this.isEnabled() === enabled) return;
    if (enabled) {
      this._element.addEventListener('wheel', this._wheelHandler, { passive: false });
      this._state = 'enabled';
      return;
    }
    this._element.removeEventListener('wheel', this._wheelHandler);
    this._state = 'disabled';
    this._timer.stop();
    this._active = false;
    this._sustainInterval = DEFAULT_SUSTAIN_INTERVAL;
    this._fadeDelay = DEFAULT_FADE_DELAY;
    this._getAverageRate = limitedAverage(10);
    this._getWheelDirection = MouseWheelDirection();
  }

  destroy(): void {
    this.setEnabled(false);
    this._state = 'destroyed';
  }

  private _updateSustainInterval(eventRate: number) {
    const fadeInterval = 80;
    this._fadeDelay = eventRate + 50;
    this._sustainInterval = this._fadeDelay + fadeInterval;
  }

  private _handleWheel(evt: WheelEvent) {
    const now = Date.now();
    this._wheelDirection = this._getWheelDirection(-evt.deltaY, now);

    if (this._wheelDirection === 0) return;

    evt.preventDefault();

    const rect = this._element.getBoundingClientRect();
    this._mouseX = evt.clientX - rect.left;
    this._mouseY = evt.clientY - rect.top;

    const starting = !this._active;
    if (!starting) this._updateSustainInterval(this._getAverageRate(now - this._eventTime));
    this._active = true;
    this._eventTime = now;
    this._timer.start(this._sustainInterval);
    if (starting) this.fire('mousewheelstart');
  }

  private _onTick(evt: TimerTick): void {
    const tickInterval = evt.time - this._eventTime;
    let multiplier = Math.min(evt.tickTime, 25) / 25;
    let fadeFactor = 0;

    if (tickInterval > this._fadeDelay) {
      fadeFactor = Math.min(
        1,
        (tickInterval - this._fadeDelay) / (this._sustainInterval - this._fadeDelay),
      );
    }

    if (evt.done) {
      this._active = false;
      this.fire('mousewheelend');
    } else {
      if (fadeFactor > 0) {
        multiplier *= Tween.quadraticOut(1 - fadeFactor);
      }
      this.fire('mousewheel', {
        direction: this._wheelDirection,
        multiplier: multiplier,
        x: this._mouseX,
        y: this._mouseY,
      });
    }
  }
}
