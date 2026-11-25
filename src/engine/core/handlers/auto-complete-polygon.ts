import { ReshapeFeatureHandler } from './reshape-feature';
import type { EditMode } from '../../map/edit-state-store';
import type { OpResult } from '../../../shared/op-result';

export class AutoCompletePolygonHandler extends ReshapeFeatureHandler {
  override readonly name = 'autoCompletePolygon';
  protected override readonly editMode: EditMode = 'auto-complete';

  protected override executeSketch(vertices: [number, number][]): Promise<OpResult<unknown>> {
    return this.map.ops.autoCompletePolygon({ line: vertices });
  }
}
