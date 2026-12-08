import type { Emap, VertexEditOptions } from '../../../src/index';

declare const map: Emap;

const style = { hoverVertexRadius: 9, hoverVertexColor: '#2563eb' } satisfies VertexEditOptions;
map.vertexEdit.setOptions(style);
map.vertexEdit.setOptions({ hoverVertexRadius: null, hoverVertexColor: null });
// @ts-expect-error the radius is a number in CSS pixels, not a CSS length
map.vertexEdit.setOptions({ hoverVertexRadius: '9px' });
