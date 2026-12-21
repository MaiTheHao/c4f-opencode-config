import { normalizeHostCredential } from '../extractor.js';

/** Tier 2a credential source: OpenCode host integration connection. */
export function createHostSource({ ctx } = {}) {
  async function resolve(integrationID, now) {
    const connection = ctx?.integration?.connection;
    if (!connection || typeof connection.active !== 'function') return undefined;
    try {
      const active = await connection.active(integrationID);
      if (!active) return undefined;
      let resolved = active;
      if (typeof connection.resolve === 'function') {
        resolved = await connection.resolve(active);
      }
      return normalizeHostCredential(resolved, integrationID, now);
    } catch {
      return undefined;
    }
  }

  return { resolve };
}
