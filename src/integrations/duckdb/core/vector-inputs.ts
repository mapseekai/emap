import type { DuckDbVectorOptions } from '../vector';
import type { DuckDbToolMetadata } from './metadata';
import { validateVectorDataset } from '../../../domain/data/validate';
import { setDatasetCrsMetadata } from '../../../domain/geo/crs-resolver';
import { toMapshaperDataset } from '../../mapshaper/topology/native';

export function vectorInputs(tool: DuckDbToolMetadata, inputs: DuckDbVectorOptions['inputs']) {
  const adapters = Object.fromEntries(
    Object.entries(inputs).map(([name, input]) => {
      if (!tool.inputs.some((slot) => slot.name === name))
        throw new TypeError('Unknown input ' + name + ' for ' + tool.id);
      validateVectorDataset(input);
      const converted = toMapshaperDataset(input);
      const crs = input.info.crs?.coordinateSystem;
      setDatasetCrsMetadata(converted, crs && typeof crs !== 'string' ? JSON.stringify(crs) : crs);
      return [name, converted];
    }),
  );
  return adapters;
}
