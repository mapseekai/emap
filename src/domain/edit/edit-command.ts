/** Registers a restoration to run if the current edit step throws. */
export type EditCompensation = (restore: () => void) => void;

/**
 * A reversible edit recorded in the undo and redo history.
 *
 * Capture the state needed for undo before the first change, either during
 * construction or in the first `do()` call. For an edit applied outside the
 * command, capture the prior state before editing and pass it to the command.
 *
 * Call `Emap.pushCommand(cmd)` after the edit has been applied. Pushing records
 * the command in history. History calls `undo()` to restore the prior state
 * and `do()` to reapply the edit.
 */
export interface EditCommand {
  /**
   * Apply or reapply the operation. Register a compensation before any change that
   * may be followed by an exception. History runs compensations in reverse
   * order on failure.
   */
  do(onFailure?: EditCompensation): void;
  /** Reverse the operation with the same failure contract as `do`. */
  undo(onFailure?: EditCompensation): void;
  /** Notify observers after the command and its history entry have been applied. */
  publish?(): void;
  /** Optional human-readable label, surfaced in `historychange` events. */
  readonly label?: string;
  /**
   * Optional merge predicate, evaluated by `EditHistory.push` against the
   * current top of the undo stack. When `true`, the new command is NOT
   * pushed; instead `prev.merge(this)` is invoked and `prev` absorbs the
   * follow-up's effect. Used to collapse rapid repeated edits — successive
   * arrow-key vertex nudges, mouse-drag tween steps, etc. — into one
   * undoable entry.
   *
   * Implementations should be cheap (O(N) at worst over command-internal
   * fields) and stable (no I/O, no side effects).
   */
  mergeable?(prev: EditCommand): boolean;

  /**
   * Companion to {@link mergeable}: invoked by `EditHistory.push` only
   * when `next.mergeable(this)` returned `true`. Mutates this command in
   * place to absorb `next`'s effect; `next` is discarded after the call
   * returns. Implementations typically refresh a "newest-coordinate"
   * field while preserving the oldest "starting" capture so undo still
   * reverses the cumulative work.
   */
  merge?(next: EditCommand): void;

  /**
   * Static marker: when `true`, pushing this command tells `EditHistory`
   * to flag every command currently in the undo stack as `stale`. Used by
   * `DatasetReplaceCommand` (clip / dissolve / buffer / …) — those swap
   * out the live dataset object, so commands captured against the OLD
   * dataset can no longer mutate the right reference.
   *
   * The command itself is NOT stale at push time; only the entries below
   * it become stale.
   */
  readonly invalidatesPriorCommands?: boolean;

  /**
   * Set by `EditHistory.push` when an `invalidatesPriorCommands` command
   * is pushed above this entry. Stays `true` for the rest of this entry's
   * lifetime — even after the invalidating command is undone, the captured
   * dataset reference is still orphaned (the in-place undo of a
   * dataset-swap restores a deep copy that has a different identity from
   * the object this command was constructed against).
   *
   * `EditHistory.undo` skips stale commands: pops them onto the redo
   * stack without invoking `undo()` and surfaces the skip via the
   * `HistoryStateSnapshot.skippedStale` flag on the next change event.
   * UIs should treat the boundary as a "history barrier" — visible in
   * the list, but un-replayable.
   */
  stale?: boolean;
}

/** @internal */
export function runEditCommand(command: EditCommand, phase: 'do' | 'undo'): void {
  attemptEdit((onFailure) => command[phase](onFailure));
}

/** @internal */
export function attemptEdit(apply: (onFailure: EditCompensation) => void): void {
  const compensations: Array<() => void> = [];
  try {
    apply((restore) => {
      compensations.push(restore);
    });
  } catch (error) {
    throwAfterEditCompensation(compensations, error);
  }
}

/** @internal */
export function throwAfterEditCompensation(
  compensations: readonly (() => void)[],
  original: unknown,
): never {
  const failures: unknown[] = [];
  for (let index = compensations.length - 1; index >= 0; index--) {
    try {
      compensations[index]();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) {
    throw new AggregateError([original, ...failures], 'Edit failed and rollback was incomplete', {
      cause: original,
    });
  }
  throw original;
}
