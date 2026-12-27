function emptyTokens() {
  return {
    requests: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    cache_read: 0,
    cache_write: 0,
    total_tokens: 0,
  };
}

export function percentile(sortedValues, p) {
  if (sortedValues.length === 0) return null;
  if (sortedValues.length === 1) return sortedValues[0];
  const index = (sortedValues.length - 1) * p;
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) return sortedValues[lower];
  return sortedValues[lower] * (upper - index) + sortedValues[upper] * (index - lower);
}

export function stats(values) {
  const sorted = values.map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length === 0) {
    return { n: 0, avg: null, p50: null, p95: null, max: null, min: null };
  }
  const sum = sorted.reduce((total, value) => total + value, 0);
  return {
    n: sorted.length,
    avg: sum / sorted.length,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    max: sorted[sorted.length - 1],
    min: sorted[0],
  };
}

export function tokenDeltaData(entries, messages) {
  const bySession = new Map(entries.map((entry) => [entry.sessionId, emptyTokens()]));
  for (const message of messages) {
    if (!message.hasTokens) continue;
    const aggregate = bySession.get(message.sessionId);
    if (!aggregate) continue;
    aggregate.requests += 1;
    aggregate.input += message.input;
    aggregate.output += message.output;
    aggregate.reasoning += message.reasoning;
    aggregate.cache_read += message.cacheRead;
    aggregate.cache_write += message.cacheWrite;
    aggregate.total_tokens += message.totalTokens;
  }

  const sessions = entries.map((entry) => ({
    session_id: entry.sessionId,
    label: entry.label ?? null,
    ...bySession.get(entry.sessionId),
  }));
  const total = emptyTokens();
  for (const session of sessions) {
    for (const key of Object.keys(total)) total[key] += session[key];
  }
  return { sessions, total };
}

function throughputSamples(messages) {
  const samples = [];
  for (const message of messages) {
    const first = message.firstToken;
    const end = message.completed ?? message.streamed;
    if (!first || !end || end <= first || !message.hasTokens) continue;
    const decodeSeconds = (end - first) / 1000;
    const totalSeconds = message.created > 0 ? (end - message.created) / 1000 : null;
    const output = message.output;
    const reasoning = message.reasoning;
    samples.push({
      session_id: message.sessionId,
      decodeSeconds,
      totalSeconds,
      output,
      reasoning,
      outputTps: output / decodeSeconds,
      combinedTps: (output + reasoning) / decodeSeconds,
      e2eOutputTps: totalSeconds && totalSeconds > 0 ? output / totalSeconds : null,
    });
  }
  return samples;
}

function aggregateThroughput(samples) {
  const requests = samples.length;
  const outputTokens = samples.reduce((sum, sample) => sum + sample.output, 0);
  const reasoningTokens = samples.reduce((sum, sample) => sum + sample.reasoning, 0);
  const decodeSeconds = samples.reduce((sum, sample) => sum + sample.decodeSeconds, 0);
  const totalSeconds = samples.reduce(
    (sum, sample) => sum + (sample.totalSeconds ?? 0),
    0,
  );
  const combined = stats(samples.map((sample) => sample.combinedTps));
  return {
    requests,
    output_tokens: outputTokens,
    reasoning_tokens: reasoningTokens,
    decode_seconds: decodeSeconds,
    output_tps: decodeSeconds > 0 ? outputTokens / decodeSeconds : null,
    combined_tps: decodeSeconds > 0 ? (outputTokens + reasoningTokens) / decodeSeconds : null,
    e2e_output_tps: totalSeconds > 0 ? outputTokens / totalSeconds : null,
    p50_combined_tps: combined.p50,
    p95_combined_tps: combined.p95,
  };
}

export function throughputData(entries, messages) {
  const samples = throughputSamples(messages);
  const sessions = entries.map((entry) => ({
    session_id: entry.sessionId,
    label: entry.label ?? null,
    ...aggregateThroughput(samples.filter((sample) => sample.session_id === entry.sessionId)),
  }));
  return { sessions, total: aggregateThroughput(samples) };
}

function latencySamples(messages) {
  const samples = [];
  for (const message of messages) {
    const created = message.created;
    const first = message.firstToken;
    const end = message.completed ?? message.streamed;
    if (!created || !first || !end || first < created || end < first) continue;
    samples.push({
      session_id: message.sessionId,
      ttft_ms: first - created,
      decode_ms: end - first,
      total_ms: end - created,
    });
  }
  return samples;
}

const LATENCY_KEYS = [
  ['ttft_ms', 'ttft'],
  ['decode_ms', 'decode'],
  ['total_ms', 'total'],
];

function aggregateLatency(samples) {
  const result = { requests: samples.length };
  for (const [key, name] of LATENCY_KEYS) {
    result[name] = stats(samples.map((sample) => sample[key]));
  }
  return result;
}

export function latencyData(entries, messages) {
  const samples = latencySamples(messages);
  const sessions = entries.map((entry) => ({
    session_id: entry.sessionId,
    label: entry.label ?? null,
    ...aggregateLatency(samples.filter((sample) => sample.session_id === entry.sessionId)),
  }));
  return { sessions, total: aggregateLatency(samples) };
}
