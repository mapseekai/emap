interface Reservation {
  readonly reads: readonly string[];
  readonly writes: readonly string[];
  readonly bytes: number;
  readonly limit?: number;
}
type Waiting = Reservation & { admit: () => void };

function conflicts(a: Reservation, b: Reservation) {
  return (
    a.writes.some((key) => b.writes.includes(key) || b.reads.includes(key)) ||
    b.writes.some((key) => a.reads.includes(key))
  );
}

export class ResourceScheduler {
  private readonly pending = new Set<Waiting>();
  private readonly active = new Set<Reservation>();
  private used = 0;
  constructor(private readonly capacity: number) {}
  private pump() {
    const earlier: Reservation[] = [];
    for (const next of this.pending) {
      if (
        this.used + next.bytes > Math.min(next.limit ?? this.capacity, this.capacity) ||
        earlier.some((previous) => conflicts(previous, next)) ||
        [...this.active].some((r) => conflicts(r, next))
      ) {
        earlier.push(next);
        continue;
      }
      this.pending.delete(next);
      this.active.add(next);
      this.used += next.bytes;
      next.admit();
    }
  }
  async run<T>(resources: Reservation, signal: AbortSignal, work: () => Promise<T>) {
    signal.throwIfAborted();
    let entry: Waiting;
    await new Promise<void>((resolve, reject) => {
      const cancel = () => {
        this.pending.delete(entry);
        reject(signal.reason);
        this.pump();
      };
      entry = {
        ...resources,
        admit: () => {
          signal.removeEventListener('abort', cancel);
          resolve();
        },
      };
      this.pending.add(entry);
      signal.addEventListener('abort', cancel, { once: true });
      this.pump();
    });
    try {
      signal.throwIfAborted();
      return await work();
    } finally {
      this.active.delete(entry!);
      this.used -= resources.bytes;
      this.pump();
    }
  }
}
