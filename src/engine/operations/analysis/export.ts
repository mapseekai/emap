import type { SaveReceipt } from '../../../domain/connections/persistence';
import type { VectorDataset } from '../../../domain/data/dataset';
import type { Execution } from '../../../domain/operations/contract';
import { EmapError } from '../../../shared/emap-error';
import { encodeSource } from '../../connections/export';
import { conflict } from '../../workspace/catalog';
import { type AnalysisContext, exportTarget, fresh } from './scope';

function unknownOutcome(requestId: string) {
  return new EmapError(
    'COMMIT_FAILED',
    'Unknown export outcome. Inspect the request before retrying',
    { requestId },
  );
}

export async function exportCopy(
  ctx: AnalysisContext,
  execution: Execution,
  signal: AbortSignal,
  result: VectorDataset,
  resource: string,
): Promise<SaveReceipt> {
  const { plan } = execution;
  const { pool, connectionId, resourceId } = exportTarget(ctx, resource);
  const snapshot = plan.snapshots?.[0];
  const sourceId = result.layers[0]!.sourceId;
  if (!snapshot)
    throw new EmapError('CAPABILITY_UNAVAILABLE', 'Export requires a workspace snapshot');
  const files = await encodeSource(result, sourceId, 'geojson', ctx.readers, signal);
  const requestId = crypto.randomUUID();
  const check = () => {
    signal.throwIfAborted();
    if (!fresh(ctx, plan)) conflict();
  };
  check();
  return pool.withWriter(connectionId, resourceId, async (session, current) => {
    check();
    if (!session.prepare || !session.inspect)
      throw new EmapError(
        'CAPABILITY_UNAVAILABLE',
        'The destination needs create-only staging and receipt inspection',
      );
    const inspect = session.inspect.bind(session);
    const stage = await session.prepare({
      requestId,
      sourceId,
      snapshot: { ...snapshot },
      target: { connectionId, resourceId, format: 'geojson' },
      files,
    });

    let committing = false;
    try {
      return await execution.commit(async () => {
        check();
        if (!current()) throw new EmapError('CONNECTION_CLOSED', 'The export connection changed');
        committing = true;
        let receipt: SaveReceipt | undefined;
        try {
          receipt = await stage.commit();
        } catch (error) {
          if (error instanceof EmapError && error.code === 'VERSION_CONFLICT') {
            committing = false;
            throw error;
          }
          try {
            receipt = await inspect(requestId);
          } catch {
            throw unknownOutcome(requestId);
          }
          if (!receipt) {
            committing = false;
            throw new EmapError('COMMIT_FAILED', 'The writer did not commit the staged copy', {
              requestId,
            });
          }
        }
        if (
          !receipt ||
          receipt.requestId !== requestId ||
          receipt.resourceId !== resourceId ||
          !receipt.externalRevision
        )
          throw unknownOutcome(requestId);
        return receipt;
      });
    } catch (error) {
      if (!committing) await stage.rollback();
      throw error;
    }
  });
}
