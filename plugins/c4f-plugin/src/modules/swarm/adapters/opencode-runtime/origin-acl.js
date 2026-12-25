import { PROMPT_METADATA_VERSION } from '../../contract/version.js';

/**
 * @typedef {Object} SwarmPromptMeta
 * @property {number} schema
 * @property {string} space
 * @property {number} seq
 * @property {string} channel
 * @property {string} from
 * @property {string} kind
 */

/**
 * Build the opaque prompt metadata for a swarm-delivered message.
 *
 * Writes the current `sessionOrigin` key plus the `swarm` payload. This is the
 * only module allowed to know the OpenCode origin metadata key names (RF4).
 *
 * @param {{ sessionID: string, space: string, seq: number, channel: string, from: string, kind: string }} opts
 * @returns {{ sessionOrigin: { sessionID: string }, swarm: SwarmPromptMeta }}
 */
export function buildPromptMetadata({ sessionID, space, seq, channel, from, kind }) {
  return {
    sessionOrigin: { sessionID },
    swarm: {
      schema: PROMPT_METADATA_VERSION,
      space,
      seq,
      channel,
      from,
      kind,
    },
  };
}
