/**
 * Best-effort disposal of a cleanup handle, function, or resource.
 * Errors are swallowed so teardown never disrupts OpenCode shutdown.
 */
export async function safeDispose(handle) {
  if (!handle) return;
  try {
    const target = typeof handle.then === 'function' ? await handle : handle;
    if (!target) return;
    if (typeof target === 'function') {
      await target();
    } else if (typeof target.dispose === 'function') {
      await target.dispose();
    } else if (typeof target.close === 'function') {
      await target.close();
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
