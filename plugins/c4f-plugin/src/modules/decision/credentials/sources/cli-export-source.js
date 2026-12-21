import { execFile as nodeExecFile } from 'node:child_process';
import { promisify } from 'node:util';

import { nonEmptyString } from '../../shared/guards.js';
import { parseAuthExport } from '../extractor.js';

const execFileAsync = promisify(nodeExecFile);

export const CLI_EXPORT_TIMEOUT_MS = 15_000;
export const CLI_VERSION_TIMEOUT_MS = 5_000;

function binaryCandidates(env) {
  const candidates = [];
  const configured = nonEmptyString(env?.OPENCODE_BIN);
  if (configured) candidates.push(configured);
  for (const fallback of ['opencode', 'opencode2']) {
    if (!candidates.includes(fallback)) candidates.push(fallback);
  }
  return candidates;
}

/** Tier 2b credential source: `opencode auth export` subprocess. */
export function createCliExportSource({ env, execFileFn } = {}) {
  const timeoutDefaults = { shell: false, timeout: CLI_EXPORT_TIMEOUT_MS, maxBuffer: 1024 * 1024, encoding: 'utf8' };
  const execRunner = typeof execFileFn === 'function' ? execFileFn : execFileAsync;

  async function resolve(integrationID, now) {
    const bins = binaryCandidates(env);
    for (const bin of bins) {
      try {
        const output = await execRunner(bin, ['auth', 'export'], { ...timeoutDefaults });
        const stdout = typeof output === 'string' || Buffer.isBuffer(output)
          ? output
          : output?.stdout;
        const credential = parseAuthExport(stdout, integrationID, now);
        if (credential) return credential;
      } catch {
        // Try the next binary candidate.
      }
    }
    return undefined;
  }

  return { resolve };
}
