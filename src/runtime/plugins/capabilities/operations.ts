import type { Context } from 'cordis';
import type { Plugin } from 'cordis';
import type { CapabilityDescriptor, InputSchema } from '../../services/capabilities';
import { operationSchemas } from './generated-schemas';
type SchemaEntry = {
  parameters: readonly string[];
  flatten: boolean;
  inputSchema: InputSchema;
};

type OperationMetadata = Pick<CapabilityDescriptor, 'effects' | 'undoable'>;

const readOnly = { effects: ['read'], undoable: false } as const;
const documentMutation = { effects: ['document'], undoable: false } as const;
const undoableDocumentMutation = { effects: ['document'], undoable: true } as const;
const historyCommandEffects = ['document', 'selection', 'view'] as const;

function unwrap(result: unknown): unknown {
  if (result && typeof result === 'object' && 'ok' in result) {
    if (result.ok === false) {
      const error = 'error' in result ? result.error : undefined;
      throw new Error('GIS operation failed', { cause: error });
    }
    return 'value' in result ? result.value : undefined;
  }
  return result;
}
function operationPlugins<Name extends string>(
  prefix: string,
  key: keyof Context & string,
  schemas: Record<Name, SchemaEntry>,
  defaults: OperationMetadata,
  overrides: Partial<Record<NoInfer<Name>, OperationMetadata>> = {},
): Plugin.Object[] {
  return Object.entries<SchemaEntry>(schemas).map(([name, schema]) => ({
    name: `capability.${prefix}.${name}`,
    inject: ['capabilities', key],
    apply(ctx) {
      ctx.effect(function* () {
        // eslint-disable-next-line @typescript-eslint/unbound-method -- The Cordis proxy forwards members with Reflect.apply below.
        const service = ctx[key] as unknown as Record<string, (...args: unknown[]) => unknown>;
        if (typeof service[name] !== 'function') {
          throw new TypeError(`Missing capability method ${prefix}.${name}`);
        }
        const metadata = overrides[name as Name] ?? defaults;
        const mutates = metadata.effects.some((effect) => effect !== 'read');
        const title = name.replace(/([a-z])([A-Z])/g, '$1 $2');
        yield ctx.effect(() =>
          ctx.capabilities.register({
            id: `${prefix}.${name}`,
            title,
            description: `${title}. Uses the ${prefix} domain service and its existing validation.`,
            category: prefix,
            inputSchema: schema.inputSchema,
            ...metadata,
            cost: prefix === 'mapshaper' ? 'high' : 'low',
            crs: 'any',
            keywords: [name, prefix],
            async execute(input, call) {
              call.assertActive();
              const selected =
                prefix === 'mapshaper'
                  ? (service.withSignal(call.signal) as typeof service)
                  : service;
              const args = schema.flatten
                ? [input]
                : schema.parameters.map((parameter) => input[parameter]);
              const result = await Reflect.apply(selected[name], selected, args);
              const value = unwrap(result);
              if (mutates) call.markCommitted();
              return value;
            },
          }),
        );
      });
    },
  }));
}
export const mapshaperCapabilityPlugins = operationPlugins(
  'mapshaper',
  'ops',
  operationSchemas.MapshaperOps,
  { effects: ['document', 'selection'], undoable: true },
  {
    checkGeometry: readOnly,
    projectLayer: readOnly,
    affineLayer: undoableDocumentMutation,
    applyExpression: undoableDocumentMutation,
    filterFields: undoableDocumentMutation,
    renameFields: undoableDocumentMutation,
    classifyFeatures: undoableDocumentMutation,
    joinTable: undoableDocumentMutation,
    dataFill: undoableDocumentMutation,
    reshapeSelected: undoableDocumentMutation,
    autoCompletePolygon: undoableDocumentMutation,
    addRing: undoableDocumentMutation,
    deleteRing: undoableDocumentMutation,
    fillRing: undoableDocumentMutation,
  },
);
export const attributeCapabilityPlugins = operationPlugins(
  'attributes',
  'attributes',
  operationSchemas.AttributeOps,
  undoableDocumentMutation,
);
export const editCapabilityPlugins = operationPlugins(
  'edit',
  'editSession',
  operationSchemas.EditSessions,
  undoableDocumentMutation,
);
export const workspaceCapabilityPlugins: readonly Plugin.Object[] = [
  ...operationPlugins('layers', 'layers', operationSchemas.LayerServiceImpl, documentMutation, {
    getLayer: readOnly,
    getLayers: readOnly,
    getRenderedLayers: readOnly,
    getFilter: readOnly,
  }),
  ...operationPlugins('source', 'source', operationSchemas.SourceServiceImpl, documentMutation, {
    createLayer: { effects: ['document', 'selection', 'view'], undoable: false },
    removeSource: { effects: ['document', 'selection'], undoable: false },
    getSource: readOnly,
  }),
  ...operationPlugins(
    'projection',
    'projection',
    operationSchemas.ProjectionServiceImpl,
    { effects: ['document', 'view'], undoable: false },
    { reproject: { effects: ['document', 'view'], undoable: true } },
  ),
  ...operationPlugins(
    'view',
    'view',
    operationSchemas.ViewServiceImpl,
    { effects: ['view'], undoable: false },
    {
      getCRS: readOnly,
      getCenter: readOnly,
      getZoom: readOnly,
      getTransform: readOnly,
      getExtent: readOnly,
      project: readOnly,
      unproject: readOnly,
    },
  ),
  ...operationPlugins(
    'selection',
    'selection',
    operationSchemas.SelectionServiceImpl,
    { effects: ['selection'], undoable: false },
    {
      getSelection: readOnly,
      isSelected: readOnly,
    },
  ),
  ...operationPlugins('history', 'history', operationSchemas.HistoryServiceImpl, documentMutation, {
    canUndo: readOnly,
    canRedo: readOnly,
    undo: { effects: historyCommandEffects, undoable: false },
    redo: { effects: historyCommandEffects, undoable: true },
  }),
  ...operationPlugins('query', 'query', operationSchemas.QueryServiceImpl, documentMutation, {
    queryFeatures: readOnly,
  }),
];
