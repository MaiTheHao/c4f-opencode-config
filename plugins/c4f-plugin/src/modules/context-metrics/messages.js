function toNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function positiveOrNull(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

export function normalizeMessage(sessionId, raw) {
  const time = raw?.time && typeof raw.time === 'object' ? raw.time : {};
  const tokens = raw?.tokens && typeof raw.tokens === 'object' ? raw.tokens : null;
  const cache = tokens?.cache && typeof tokens.cache === 'object' ? tokens.cache : {};
  const message = {
    sessionId,
    id: raw?.id ?? null,
    type: raw?.type ?? null,
    created: toNumber(time.created),
    firstToken: positiveOrNull(time.firstToken),
    streamed: positiveOrNull(time.streamed),
    completed: positiveOrNull(time.completed),
    hasTokens: Boolean(tokens),
    input: tokens ? toNumber(tokens.input) : 0,
    output: tokens ? toNumber(tokens.output) : 0,
    reasoning: tokens ? toNumber(tokens.reasoning) : 0,
    cacheRead: tokens ? toNumber(cache.read) : 0,
    cacheWrite: tokens ? toNumber(cache.write) : 0,
  };
  message.totalTokens =
    message.input + message.output + message.reasoning + message.cacheRead + message.cacheWrite;
  return message;
}

export function messageTimestamp(message) {
  return message?.completed
    ?? message?.streamed
    ?? message?.firstToken
    ?? message?.created
    ?? 0;
}

/**
 * Latest completed assistant message carrying token usage. Message lists can
 * arrive newest-first (quick status) or oldest-first (full aggregation).
 */
export function latestCompletedMessage(messages) {
  let best = null;
  let bestAt = -1;
  for (const message of messages ?? []) {
    if (!message?.hasTokens) continue;
    const at = messageTimestamp(message);
    if (at >= bestAt) {
      best = message;
      bestAt = at;
    }
  }
  return best;
}

export function promptTokensOf(message) {
  if (!message) return null;
  return message.input + message.cacheRead + message.cacheWrite;
}

export async function collectMessages(api, entries) {
  const perSession = await Promise.all(entries.map(async (entry) => {
    const messages = await api.listMessages(entry.sessionId, { type: 'assistant' });
    return messages.map((raw) => normalizeMessage(entry.sessionId, raw));
  }));
  return perSession.flat();
}
