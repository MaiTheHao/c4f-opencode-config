/**
 * Best-effort disposal of a cleanup handle, function, or resource.
 * Errors are reported through optional `onError` and swallowed so teardown
 * never disrupts OpenCode shutdown.
 */
export async function safeDispose(handle, options = {}) {
  if (handle === undefined || handle === null) return;
  const onError = options && typeof options.onError === 'function' ? options.onError : undefined;
  const report = (error) => {
    if (!onError) return;
    try {
      onError(error, handle);
    } catch {
      // Reporting errors must never escape teardown.
    }
  };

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
  } catch (error) {
    report(error);
  }
}

/** Dispose handles sequentially in reverse (LIFO) registration order. */
export async function disposeAll(handles, options = {}) {
  if (!Array.isArray(handles)) return;
  for (let i = handles.length - 1; i >= 0; i -= 1) {
    await safeDispose(handles[i], options);
  }
}

/**
 * Normalize module handles:
 * - bare cleanup functions become `{ id, dispose }`
 * - objects with `close` but no `dispose` get a `dispose` wrapper
 * - objects with `dispose` are preserved (identity and non-enumerable fields)
 */
export function normalizeHandle(handle, id) {
  if (handle === undefined || handle === null) return undefined;
  if (typeof handle.then === 'function' && typeof handle !== 'function') return handle;
  if (typeof handle === 'function') {
    return { id: typeof id === 'string' ? id : undefined, dispose: handle };
  }
  if (typeof handle === 'object') {
    if (typeof handle.dispose === 'function') return handle;
    if (typeof handle.close === 'function') {
      return {
        id: typeof handle.id === 'string' ? handle.id : (typeof id === 'string' ? id : undefined),
        dispose: () => handle.close(),
      };
    }
  }
  return handle;
}

/** Return true when `handle` has a supported disposal mechanism. */
export function isDisposable(handle) {
  if (handle === undefined || handle === null) return false;
  if (typeof handle.then === 'function') return true;
  if (typeof handle === 'function') return true;
  if (typeof handle !== 'object') return false;
  return typeof handle.dispose === 'function' || typeof handle.close === 'function';
}
