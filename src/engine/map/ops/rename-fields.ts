import { trimMapshaperQuotes } from '../../../integrations/mapshaper/adapter';
import type { ParsedCommand } from '../../../shared/types/mapshaper-commands';
import { readDataTableRows } from '../../../shared/types/mapshaper-types';
import { resolveLayerInList } from '../../../domain/source/layer-utils';
import { Err, type OpResult } from '../../../shared/op-result';
import type { RenameFieldsOptions } from '../types';
import type { OpContext } from './_context';

interface MappingEntry {
  key: string;
  value: string;
}

function validateMapping(mapping: unknown): OpResult<MappingEntry[]> {
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) {
    return Err.validation('mapping', 'must be an object of { oldName: newName }');
  }
  const entries: MappingEntry[] = [];
  for (const [key, value] of Object.entries(mapping)) {
    if (typeof value !== 'string') {
      return Err.validation('mapping', `expected a field name for "${key}"`);
    }
    const from = key.trim();
    const to = value.trim();
    if (!from || !to) return Err.validation('mapping', 'field names must be non-empty');
    if (/[,=]/.test(from) || /[,=]/.test(to)) {
      return Err.validation('mapping', "field names must not contain ',' or '='");
    }
    entries.push({ key: from, value: to });
  }
  if (!entries.length) return Err.validation('mapping', 'must contain at least one rename pair');
  return { ok: true, value: entries };
}

function planColumns(
  entries: MappingEntry[],
  fields: Set<string>,
  direction: NonNullable<RenameFieldsOptions['direction']>,
): OpResult<Array<{ from: string; to: string }>> {
  const reverse = direction === 'new-to-old';
  const mapping = new Map<string, string>();
  for (const { key, value } of entries) {
    let from = key;
    let to = value;
    if (reverse) {
      const unquoted = trimMapshaperQuotes(value);
      from = fields.has(unquoted) ? unquoted : value;
      to = trimMapshaperQuotes(key);
    }
    if (!from || !to) return Err.validation('mapping', 'field names must be non-empty');
    if (!fields.has(from))
      return Err.validation('mapping', `source field "${from}" does not exist`);
    if (!reverse && mapping.has(from)) {
      return Err.validation('mapping', `source field "${from}" is repeated`);
    }
    mapping.set(from, to);
  }

  const destinations = new Set<string>();
  for (const to of mapping.values()) {
    if (destinations.has(to)) return Err.validation('mapping', `duplicate destination "${to}"`);
    if (fields.has(to) && !mapping.has(to)) {
      return Err.validation('mapping', `destination field "${to}" already exists`);
    }
    destinations.add(to);
  }

  const ordered = [...mapping];
  for (const field of fields) {
    if (!mapping.has(field)) ordered.push([field, field]);
  }
  if (reverse) {
    // Mapshaper enumerates source keys and then output keys in JavaScript property order.
    const bySource = Object.entries(Object.fromEntries(ordered));
    const byDestination = Object.fromEntries(bySource.map(([from, to]) => [to, from]));
    return { ok: true, value: Object.entries(byDestination).map(([to, from]) => ({ from, to })) };
  }
  return { ok: true, value: ordered.map(([from, to]) => ({ from, to })) };
}

export async function renameFields(ctx: OpContext, opts: RenameFieldsOptions): Promise<OpResult> {
  const { source, target, direction } = opts;
  if (direction !== undefined && direction !== 'old-to-new' && direction !== 'new-to-old') {
    return Err.validation('direction', "must be 'old-to-new' or 'new-to-old'");
  }
  const entries = validateMapping(opts.mapping);
  if (!entries.ok) return entries;

  const targetCommand: ParsedCommand = { name: 'target', options: {} };
  const renameCommand: ParsedCommand = { name: 'rename-fields', options: {} };
  return ctx.runPreparedDatasetCommandParsed(
    source,
    [targetCommand, renameCommand],
    `Rename fields ${target}`,
    (_working, original) => {
      const layer = resolveLayerInList(original.layers, target);
      if (!layer) return Err.notFound('layer', target);
      const fields = new Set(layer.fields?.map((field) => field.name));
      for (const name of layer.data?.getFields?.() ?? []) fields.add(name);
      if (layer.data) {
        for (const row of readDataTableRows(layer.data, layer.shapes?.length ?? 0)) {
          if (row == null) continue;
          for (const name of Object.keys(row)) fields.add(name);
        }
      }

      let columns = planColumns(entries.value, fields, direction ?? 'new-to-old');
      if (!columns.ok && direction === undefined) {
        columns = planColumns(entries.value, fields, 'old-to-new');
      }
      if (!columns.ok) return columns;
      const layerIndex = original.layers.indexOf(layer);
      targetCommand.options.target = String(layerIndex + 1);
      renameCommand.fieldRename = { layerIndex, columns: columns.value };
    },
    undefined,
    'layer-table',
  );
}
