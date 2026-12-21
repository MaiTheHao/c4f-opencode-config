import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { nowFrom } from '../../shared/clock.js';
import { extractAuthJsonCredential, opencodeDataDir } from '../extractor.js';

/** Tier 3 credential source: legacy `~/.local/share/opencode/auth.json`. */
export function createAuthJsonSource({ env, homedir, clock } = {}) {
  async function resolve(providerID) {
    const authPath = join(opencodeDataDir(env, homedir), 'auth.json');
    try {
      const parsed = JSON.parse(await readFile(authPath, 'utf8'));
      return extractAuthJsonCredential(parsed, providerID, nowFrom(clock));
    } catch {
      return undefined;
    }
  }

  return { resolve };
}
