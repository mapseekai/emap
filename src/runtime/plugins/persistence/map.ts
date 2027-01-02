import { defineComponent } from 'cordis';
import { createMapSnapshotService, type MapPersistence } from '../../../engine/snapshots/map';
import { publish } from '../../composition/services';

declare module 'cordis' {
  interface Context {
    /** @internal */
    mapPersistence: MapPersistence;
  }
}

/** Installs the map snapshot API only in the local map scope. */
export const mapSnapshotPlugin = defineComponent({
  name: 'mapSnapshot',
  inject: ['mapPersistence'],
  apply(ctx) {
    const snapshot = createMapSnapshotService(ctx.mapPersistence, () => ctx.fiber.isReady);
    ctx.provide('mapSnapshot', snapshot);
    publish(ctx, 'snapshot', snapshot);
  },
});
