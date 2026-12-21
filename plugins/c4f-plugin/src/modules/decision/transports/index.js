import { DecisionError } from '../core/errors/index.js';
import { executeGoogleDecisions } from './google.js';
import { executeOpenAIDecisions } from './openai.js';

export { createOpencodeTransport, isOpencodeShapeError } from './opencode.js';
export { executeGoogleDecisions } from './google.js';
export { executeOpenAIDecisions } from './openai.js';

/**
 * Route a direct-provider call to the adapter matching `target.protocol`.
 * `systemone` has no direct adapter: OpenCode-hosted providers must go through
 * the OpenCode Decision API and fail closed when it is unavailable or demoted.
 */
export async function dispatchDirect(target, cred, requestState = {}) {
  const callInput = {
    target,
    key: cred?.key,
    credential: cred,
    state: requestState.state,
    questions: requestState.questions,
    signal: requestState.signal,
    timeoutMs: requestState.timeoutMs,
    longContext: requestState.longContext,
    bounds: requestState.bounds,
    fetchFn: requestState.fetchFn,
    env: requestState.env,
    execFileFn: requestState.execFileFn,
    readFileFn: requestState.readFileFn,
    pid: requestState.pid,
  };
  if (target.protocol === 'systemone') {
    throw new DecisionError(
      `decision: OpenCode Decision API is unavailable or demoted for ${target.canonicalRef}`,
      {
        kind: 'invalid_request',
        detail: 'opencode and opencode-go models require ctx.experimental.generate.decisions; no direct systemone transport',
        providerID: target.providerID,
        model: target.canonicalRef,
      },
    );
  }
  if (target.protocol === 'openai-decisions') return executeOpenAIDecisions(callInput);
  if (target.protocol === 'google-decisions') return executeGoogleDecisions(callInput);
  throw new DecisionError(`decision: unsupported protocol ${target.protocol}`, {
    kind: 'invalid_request',
    providerID: target.providerID,
    model: target.canonicalRef,
  });
}
