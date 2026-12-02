import type { SdfLabelAtlas } from './labels/atlas';
import type { LabelTextRequest } from './labels/text-types';
import type { MeasurementOverlayState, MeasurementTextResolver } from './painter';

/** The overlay can request glyphs independently while the main view is navigating. */
export class MeasurementText {
  private key = '';
  private controller: AbortController | undefined;

  constructor(
    private readonly atlas: SdfLabelAtlas,
    private readonly invalidate: () => void,
    private readonly report: (error: Error) => void,
  ) {}

  request(state: MeasurementOverlayState, dpr: number): MeasurementTextResolver {
    this.atlas.begin();
    const requests: LabelTextRequest[] = state.segmentLabels.map(({ label }) => ({
      text: label,
      options: { fontSize: 11, haloWidth: 0 },
    }));
    if (state.label && state.labelCoord)
      requests.push({ text: state.label, options: { fontSize: 12, haloWidth: 0 } });
    const key = JSON.stringify(requests.map(({ text, options }) => [text, options.fontSize]));
    if (key !== this.key || (!this.controller && requests.length > 0)) {
      const previous = this.controller;
      this.key = key;
      const controller = (this.controller = new AbortController());
      // Attach the replacement before cancelling so any common range retains a waiter.
      void Promise.resolve().then(async () => {
        try {
          if (controller.signal.aborted) return;
          const pending = this.atlas.prepare(requests, controller.signal, () => {
            if (!controller.signal.aborted) this.invalidate();
          });
          previous?.abort();
          await pending;
        } catch (error) {
          if (!controller.signal.aborted)
            this.report(error instanceof Error ? error : new Error(String(error)));
        } finally {
          previous?.abort();
          if (this.controller === controller) this.controller = undefined;
        }
      });
    }
    return (text, fontSize, color) => this.atlas.get(text, { fontSize, color, haloWidth: 0 }, dpr);
  }

  dispose(): void {
    this.controller?.abort();
    this.atlas.dispose();
  }
}
