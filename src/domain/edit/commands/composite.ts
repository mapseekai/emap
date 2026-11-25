import { throwAfterEditCompensation, runEditCommand, type EditCommand } from '../edit-command';

/**
 * Wraps an ordered list of child commands in a single undoable step.
 *
 * `do()` invokes the children in their declared order; `undo()` invokes them
 * in reverse order. A failed transition compensates the child edits before
 * the error reaches history. Children may already be applied when this
 * command is constructed, as in a committed transaction.
 */
export class CompositeCommand implements EditCommand {
  readonly label: string | undefined;
  readonly invalidatesPriorCommands: boolean;
  /** @internal */
  protected applied = true;

  constructor(
    private readonly children: ReadonlyArray<EditCommand>,
    label?: string,
  ) {
    this.label = label;
    this.invalidatesPriorCommands = children.some((child) => child.invalidatesPriorCommands);
  }

  do(): void {
    this.applied = false;
    applyEditCommands(this.children);
    this.applied = true;
  }

  undo(): void {
    if (!this.applied) return;
    const undone: EditCommand[] = [];
    for (let index = this.children.length - 1; index >= 0; index--) {
      const child = this.children[index];
      try {
        runEditCommand(child, 'undo');
        undone.push(child);
      } catch (error) {
        recover(undone, 'do', error);
      }
    }
    this.applied = false;
  }

  publish(): void {
    for (const child of this.children) {
      child.publish?.();
    }
  }
}

/** Apply new commands and compensate in reverse order if a command throws. */
export function applyEditCommands(commands: readonly EditCommand[]): void {
  const completed: EditCommand[] = [];
  try {
    for (const command of commands) {
      runEditCommand(command, 'do');
      completed.push(command);
    }
  } catch (error) {
    recover(completed, 'undo', error);
  }
}

/** A composite whose children have yet to be applied. */
export class AtomicCompositeCommand extends CompositeCommand {
  protected override applied = false;
}

function recover(commands: readonly EditCommand[], phase: 'do' | 'undo', original: unknown): never {
  const compensations = commands.map((command) => () => runEditCommand(command, phase));
  return throwAfterEditCompensation(compensations, original);
}
