/**
 * Best-effort disposal of a cleanup handle, function, or resource.
 * Errors are swallowed so teardown never disrupts OpenCode shutdown.
 */
export async function safeDispose(handle) {
  if (!handle) return;
  try {
    if (typeof handle === 'function') {
      await handle();
    } else if (typeof handle.dispose === 'function') {
      await handle.dispose();
    } else if (typeof handle.close === 'function') {
      await handle.close();
    }
  } catch {
    // Cleanup errors must not affect OpenCode shutdown.
  }
}

/** Dispose handles sequentially in reverse (LIFO) registration order. */
export async function disposeAll(handles) {
  for (let i = handles.length - 1; i >= 0; i -= 1) {
    await safeDispose(handles[i]);
  }
}
