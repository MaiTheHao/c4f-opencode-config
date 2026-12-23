/**
 * Registers the advisory recommendation block with the host context hook.
 * All registration, callback, and cleanup failures are swallowed.
 */

import { CONTEXT_MARKER } from './render.js';

function noopHandle() {
  return { dispose: async () => {} };
}

export async function registerModelContext(ctx, { getText } = {}) {
  if (typeof ctx?.session?.hook !== 'function') return noopHandle();

  const callback = (event) => {
    try {
      if (!Array.isArray(event?.system)) return;
      const text = getText();
      if (typeof text !== 'string' || text === '') return;
      const alreadyPresent = event.system.some((part) => (
        part && typeof part.text === 'string' && part.text.includes(CONTEXT_MARKER)
      ));
      if (alreadyPresent) return;
      event.system.push({ type: 'text', text });
    } catch {
      // Context hook errors must never break model requests.
    }
  };

  let registrationPromise;
  try {
    registrationPromise = Promise.resolve(ctx.session.hook('context', callback));
  } catch {
    return noopHandle();
  }

  try {
    await registrationPromise;
  } catch {
    return noopHandle();
  }

  return {
    async dispose() {
      let registration;
      try {
        registration = await registrationPromise;
      } catch {
        return;
      }
      try {
        if (registration && typeof registration.dispose === 'function') {
          await registration.dispose();
        }
      } catch {
        // Cleanup is best effort and never throws or leaks.
      }
    },
  };
}
