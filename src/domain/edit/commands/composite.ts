import type { EditCommand } from '../edit-command';

/**
 * Wraps an ordered list of child commands in a single undoable step.
 *
 * `do()` invokes the children in their declared order; `undo()` invokes them
 * in reverse order. This is the building block for every multi-step user
 * operation (e.g. delete-many, future clip / dissolve / batch attribute
 * changes) — one logical action becomes one history entry.
 */
export class CompositeCommand implements EditCommand {
  readonly label: string | undefined;
  readonly invalidatesPriorCommands: boolean;

  constructor(
    private readonly children: ReadonlyArray<EditCommand>,
    label?: string,
  ) {
    this.label = label;
    this.invalidatesPriorCommands = children.some((child) => child.invalidatesPriorCommands);
  }

  do(): void {
    for (const child of this.children) {
      child.do();
    }
  }

  undo(): void {
    for (let i = this.children.length - 1; i >= 0; i--) {
      this.children[i].undo();
    }
  }

  publish(): void {
    for (const child of this.children) {
      child.publish?.();
    }
  }
}

/** Apply new commands and compensate in reverse order if a command throws. */
export function applyEditCommands(commands: readonly EditCommand[]): void {
  const started: EditCommand[] = [];
  try {
    for (const command of commands) {
      started.push(command);
      command.do();
    }
  } catch (error) {
    recover(started, 'undo', error);
  }
}

/** A composite whose successful children are restored when execution fails. */
export class AtomicCompositeCommand extends CompositeCommand {
  private applied = false;

  constructor(
    private readonly atomicChildren: readonly EditCommand[],
    label?: string,
  ) {
    super(atomicChildren, label);
  }

  override do(): void {
    applyEditCommands(this.atomicChildren);
    this.applied = true;
  }

  override undo(): void {
    if (!this.applied) return;
    const undone: EditCommand[] = [];
    for (let index = this.atomicChildren.length - 1; index >= 0; index--) {
      const child = this.atomicChildren[index];
      try {
        child.undo();
        undone.push(child);
      } catch (error) {
        recover(undone, 'do', error);
      }
    }
    this.applied = false;
  }
}

function recover(commands: readonly EditCommand[], phase: 'do' | 'undo', original: unknown): never {
  const failures: unknown[] = [];
  for (let index = commands.length - 1; index >= 0; index--) {
    try {
      commands[index]![phase]();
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
