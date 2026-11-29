/**
 * Waits for queued WebGL commands while the caller's device remains active.
 */
export async function waitForWebglFence(
  gl: WebGL2RenderingContext,
  isActive: () => boolean,
): Promise<void> {
  const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  if (!fence) throw new Error('Unable to create GPU completion fence.');
  const deadline = performance.now() + 30_000;
  try {
    gl.flush();
    while (isActive()) {
      const status = gl.clientWaitSync(fence, 0, 0);
      if (status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED) return;
      if (status === gl.WAIT_FAILED || performance.now() > deadline)
        throw new Error('GPU completion fence failed or timed out.');
      await new Promise<void>((resolve) => setTimeout(resolve, 4));
    }
  } finally {
    gl.deleteSync(fence);
  }
}
