import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Absolute directory of the module that owns `importMetaUrl`. */
export function moduleDirFrom(importMetaUrl) {
  return dirname(fileURLToPath(importMetaUrl));
}

/** Parent directory of the module directory (e.g. module folder root). */
export function moduleRootFrom(importMetaUrl) {
  return resolve(moduleDirFrom(importMetaUrl), '..');
}

/**
 * Repository install root. For a module-external file under
 * `plugins/c4f-plugin/src/` this walks three levels up to the repo root.
 */
export function resolveInstallRoot(importMetaUrl) {
  return resolve(moduleDirFrom(importMetaUrl), '..', '..', '..');
}
