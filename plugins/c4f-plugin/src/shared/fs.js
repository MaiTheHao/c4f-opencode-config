import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** Return true when `path` is accessible on disk. */
export async function fileExists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read and parse a JSON file with a typed result:
 * `{ status: 'ok' | 'missing' | 'invalid' | 'error', value, error }`.
 */
export async function readJsonResult(file) {
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { status: 'missing', value: undefined, error };
    }
    return { status: 'error', value: undefined, error };
  }
  try {
    return { status: 'ok', value: JSON.parse(raw), error: undefined };
  } catch (error) {
    return { status: 'invalid', value: undefined, error };
  }
}

/** Backward-compatible alias: parsed JSON or `undefined` on any failure. */
export async function readJsonFile(file) {
  const result = await readJsonResult(file);
  return result.status === 'ok' ? result.value : undefined;
}

/**
 * Write JSON atomically via a sibling temp file and rename.
 * Returns `{ ok, error }` without throwing.
 */
export async function writeJsonAtomicResult(file, data) {
  const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(temp, JSON.stringify(data, null, 2));
    await rename(temp, file);
    return { ok: true, error: undefined };
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    return { ok: false, error };
  }
}

/** Backward-compatible alias: returns true on success, false on failure. */
export async function writeJsonAtomic(file, data) {
  return (await writeJsonAtomicResult(file, data)).ok;
}
