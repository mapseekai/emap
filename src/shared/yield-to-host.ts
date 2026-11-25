type HostScheduler = { yield?: () => Promise<void> };

let channel: MessageChannel | undefined;
let closeTimer: ReturnType<typeof setTimeout> | undefined;
const waiting: Array<() => void> = [];

function openChannel(): MessageChannel {
  const ports = new MessageChannel();
  ports.port1.onmessage = () => {
    waiting.shift()?.();
    if (waiting.length === 0) {
      closeTimer = setTimeout(() => {
        ports.port1.close();
        ports.port2.close();
        channel = undefined;
        closeTimer = undefined;
      }, 0);
    }
  };
  return ports;
}

export function yieldToHost({ timerTurn = false } = {}): Promise<void> {
  if (timerTurn) return new Promise((resolve) => setTimeout(resolve, 0));
  const scheduler = (globalThis as typeof globalThis & { scheduler?: HostScheduler }).scheduler;
  if (typeof scheduler?.yield === 'function') return scheduler.yield();
  if (typeof MessageChannel === 'undefined')
    return new Promise((resolve) => setTimeout(resolve, 0));

  if (closeTimer !== undefined) {
    clearTimeout(closeTimer);
    closeTimer = undefined;
  }
  const ports = (channel ??= openChannel());
  return new Promise((resolve) => {
    waiting.push(resolve);
    ports.port2.postMessage(null);
  });
}

export async function yieldTimerTurn(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await yieldToHost({ timerTurn: true });
  signal?.throwIfAborted();
}
