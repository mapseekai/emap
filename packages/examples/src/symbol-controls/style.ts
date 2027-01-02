import type {
  IconOptions,
  LabelOptions,
  SymbolStyle,
  VectorLayerSpecification,
} from '@mapseekai/emap/contracts';
import {
  ICON_ANCHORS,
  compileSymbolStyle,
  updateSymbolProperty,
} from '../../../../src/engine/map/symbol';

function clearProperties(group: object, channel: 'text' | 'icon') {
  for (const key of Object.keys(group))
    if (key.startsWith(channel + '-')) Reflect.deleteProperty(group, key);
}

/** Replace one editable channel and preserve sibling declarations and their image resources. */
export function editText(symbol: SymbolStyle, label: LabelOptions | null): SymbolStyle {
  const next = structuredClone(symbol);
  const layout = (next.layout ??= {}),
    paint = (next.paint ??= {});
  clearProperties(layout, 'text');
  clearProperties(paint, 'text');
  delete next.labeling;
  if (!label) return next;
  const {
    field,
    text,
    fontSize,
    fontStack,
    color,
    haloColor,
    haloWidth,
    offset,
    allowOverlap,
    padding,
    ...labeling
  } = label;
  next.labeling = labeling;
  Object.assign(layout, {
    'text-field': field === undefined ? text : ['get', field],
    'text-size': fontSize,
    'text-font': fontStack,
    'text-offset': offset?.map((n) => n / (fontSize ?? 14)),
    'text-allow-overlap': allowOverlap,
    'text-padding': padding,
  });
  Object.assign(paint, {
    'text-color': color,
    'text-halo-color': haloColor,
    'text-halo-width': haloWidth,
  });
  return next;
}

export function editImage(symbol: SymbolStyle, icon: IconOptions | null): SymbolStyle {
  const next = structuredClone(symbol);
  const layout = (next.layout ??= {}),
    paint = (next.paint ??= {});
  const id = layout['icon-image'] ?? 'marker';
  clearProperties(layout, 'icon');
  clearProperties(paint, 'icon');
  delete next.icon;
  if (!icon) return next;
  const { anchor, enabled, url, rect, size, rotation, tint, opacity, offset } = icon;
  const angle = ((rotation ?? 0) * Math.PI) / 180,
    [x, y] = offset ?? [0, 0];
  const [ax, ay] = anchor ?? ICON_ANCHORS.center;
  const preset = Object.entries(ICON_ANCHORS).find(
    ([, pair]) => pair[0] === ax && pair[1] === ay,
  )?.[0];
  if (preset) layout['icon-anchor'] = preset as NonNullable<SymbolStyle['layout']>['icon-anchor'];
  next.icon = preset ? { enabled } : { anchor, enabled };
  next.images = { ...next.images, [id]: { url, size: size ?? 32, ...(rect ? { rect } : {}) } };
  layout['icon-image'] = id;
  layout['icon-size'] = 1;
  layout['icon-rotate'] = rotation;
  layout['icon-offset'] = [
    x * Math.cos(angle) + y * Math.sin(angle),
    y * Math.cos(angle) - x * Math.sin(angle),
  ];
  paint['icon-opacity'] = opacity;
  paint['icon-color'] = tint;
  return next;
}

export function symbolDraft(layer?: VectorLayerSpecification): SymbolStyle {
  if (layer?.symbol) return structuredClone(layer.symbol);
  return editImage(
    editText({}, layer?.label ?? null),
    layer?.type === 'circle' && layer.icon ? layer.icon : null,
  );
}

export function previewSymbol(
  layer: VectorLayerSpecification,
  symbol: SymbolStyle | null,
): VectorLayerSpecification {
  const next = { ...layer };
  delete next.symbol;
  delete next.label;
  if (next.type === 'circle') delete next.icon;
  if (symbol) {
    next.symbol = structuredClone(symbol);
    const { label, icon } = compileSymbolStyle(next.symbol, next.type);
    if (label) next.label = label;
    if (next.type === 'circle' && icon) next.icon = icon;
  }
  return next;
}

export function editProperty(
  layer: VectorLayerSpecification,
  key: 'layout' | 'paint',
  name: string,
  value: unknown,
) {
  return previewSymbol(layer, updateSymbolProperty(symbolDraft(layer), key, name, value));
}
