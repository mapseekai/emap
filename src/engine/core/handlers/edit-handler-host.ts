import type { EmapEventMap } from '../event-map';
import type { getEditScope } from '../../../domain/edit/transaction';
import type { EditCommand } from '../../../domain/edit/edit-command';
import type { EditSessions } from '../../map/edit-sessions';
import type { EditMode } from '../../map/edit-state-store';
import type { MapshaperOps } from '../../map/mapshaper-ops';
import type { Selection, SelectionDiff } from '../../map/selection';
import type { EditVertexState, FeatureRef } from '../../map/types';
import type { DrawOverlayState, MeasurementOverlayState } from '../../rendering/painter';
import type { EventDispatcher } from '../events';
import type { SelectionHandlerHost } from './selection-handler-host';

export type VertexContextMenuRequest = EmapEventMap['vertex_contextmenu'];

type EditHandlerEvents = Pick<
  EmapEventMap,
  'feature_created' | 'vertex_moved' | 'vertex_contextmenu'
> & {
  error: { error: unknown };
  rendercacheclear: { sourceId: string };
};

export interface EditHandlerHost extends SelectionHandlerHost {
  _previewVertexDrag?(
    region: import('../../rendering/vertex-drag-region').VertexDragRegion,
  ): boolean;
  _presentVertexContextMenu?(request: VertexContextMenuRequest): () => void;
  readonly _selection?: Selection;
  _fireSelectionChange?(diff: SelectionDiff): void;
  _editScope?(): ReturnType<typeof getEditScope>;
  readonly editSession: Pick<EditSessions, keyof EditSessions>;
  readonly ops: Pick<
    MapshaperOps,
    | 'splitSelected'
    | 'reshapeSelected'
    | 'autoCompletePolygon'
    | 'addRing'
    | 'deleteRing'
    | 'fillRing'
    | 'addPart'
    | 'deletePart'
  >;
  readonly on: EventDispatcher['on'];
  readonly off: EventDispatcher['off'];
  readonly fire: <Name extends keyof EditHandlerEvents>(
    type: Name,
    data: EditHandlerEvents[Name],
  ) => void;
  canRedo(): boolean;
  clearEditDrawState(): void;
  clearEditMeasurementState(): void;
  clearEditVertexState(): void;
  isSelected(feature: FeatureRef): boolean;
  getCRS(): string;
  getSelection(): FeatureRef[];
  pushCommand(command: EditCommand): void;
  render(): void;
  setEditDrawState(state: DrawOverlayState): void;
  setEditMode(mode: EditMode): void;
  setEditVertexState(state: EditVertexState): void;
  setEditMeasurementState(state: MeasurementOverlayState): void;
  unproject(x: number, y: number): [number, number];
  _invalidateShapeCachesForSources(sourceIds: Iterable<string>): void;
}
