import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Atomically write a JSON state file (tmp file in same directory + rename)
 * with final mode 0600 and parent directory created as 0700 when needed.
 */
export async function writeStateFile(filePath, data) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });

  const base = path.basename(filePath);
  const tmpPath = path.join(
    dir,
    `.${base}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`,
  );
  const contents = `${JSON.stringify(data, null, 2)}\n`;

  try {
    await fs.writeFile(tmpPath, contents, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await fs.chmod(tmpPath, 0o600);
    await fs.rename(tmpPath, filePath);
    await fs.chmod(filePath, 0o600);
  } catch (err) {
    try {
      await fs.unlink(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

/**
 * Read and parse a state file. Returns the parsed object or null; never throws.
 */
export async function readStateFile(filePath) {
  try {
    const text = await fs.readFile(filePath, 'utf8');
    if (!text.trim()) return null;
    const parsed = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Remove a state file only if it is owned by the given pid.
 * Returns true only when a matching file was unlinked.
 */
export async function removeStateFileIfOwned(filePath, pid = process.pid) {
  const state = await readStateFile(filePath);
  if (!state) return false;
  if (state.pid === undefined || state.pid === null) return false;
  if (Number(state.pid) !== Number(pid)) return false;
  try {
    await fs.unlink(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read the OpenCode service state file (service.json). Returns parsed object or null.
 */
export async function readServiceState(filePath) {
  return readStateFile(filePath);
}
