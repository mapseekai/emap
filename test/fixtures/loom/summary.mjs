import { defineComponent, publish } from '@mapseekai/emap/runtime';

export const hostSummary = defineComponent({
  name: 'loom.summary',
  apply(ctx) {
    publish(ctx, 'loom.summary', {
      describe(map, reference) {
        const fields = map.sources.getFields(reference);
        return {
          source: reference.sourceId,
          fields: fields.map(({ name }) => name),
          crs: map.getDisplayCRS(),
        };
      },
    });
  },
});
