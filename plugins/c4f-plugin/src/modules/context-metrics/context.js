import { latestCompletedMessage, promptTokensOf } from './messages.js';

/**
 * Lightweight context estimate derived from the last completed assistant
 * message. The prompt size is input + cache.read + cache.write, matching the
 * measured prompt tokens OpenCode reports for a step.
 */
export function deriveContextStatus(messages, modelLimit) {
  const limit = Number.isFinite(Number(modelLimit)) && Number(modelLimit) > 0
    ? Number(modelLimit)
    : null;
  const last = latestCompletedMessage(messages);
  if (!last) {
    return {
      available: false,
      used: null,
      limit,
      pct: null,
      messageId: null,
      at: null,
    };
  }
  const used = promptTokensOf(last);
  return {
    available: true,
    used,
    limit,
    pct: limit ? (used / limit) * 100 : null,
    messageId: last.id,
    at: last.completed ?? last.streamed ?? last.created ?? null,
  };
}
