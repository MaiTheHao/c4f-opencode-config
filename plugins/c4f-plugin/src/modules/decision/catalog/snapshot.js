const CATALOG_STORAGE_KEY = 'decision-catalog';

export function createCatalogSnapshot(storage) {
  async function read() {
    if (!storage || typeof storage.get !== 'function') return undefined;
    try {
      let snapshot = await storage.get(CATALOG_STORAGE_KEY);
      if (typeof snapshot === 'string') {
        try {
          snapshot = JSON.parse(snapshot);
        } catch {
          return undefined;
        }
      }
      return snapshot;
    } catch {
      return undefined;
    }
  }

  async function write(body) {
    if (!storage || typeof storage.set !== 'function') return;
    try {
      await storage.set(CATALOG_STORAGE_KEY, body);
    } catch {
      // Snapshot persistence is best-effort.
    }
  }

  return { read, write };
}
