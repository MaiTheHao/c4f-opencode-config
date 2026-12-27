function fmtInt(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '-';
  return Math.round(number).toLocaleString('en-US');
}

function fmtNum(value, digits = 1) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '-';
  return number.toFixed(digits);
}

function pctText(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 'unknown';
  return `${number.toFixed(1)}%`;
}

function triple(summary) {
  if (!summary || !summary.n) return '-';
  return `${fmtNum(summary.avg)}/${fmtNum(summary.p50)}/${fmtNum(summary.p95)}`;
}

export function renderContextStatus({ sessionID, context }) {
  if (!context?.available) {
    return `session=${sessionID} context=unknown`;
  }
  const limit = context.limit ? fmtInt(context.limit) : '?';
  return `session=${sessionID} context=${pctText(context.pct)} (${fmtInt(context.used)}/${limit} tokens, derived)`;
}

export function renderMetricsReport(payload) {
  const lines = [];
  for (const session of payload?.sessions ?? []) {
    if (session.error) {
      lines.push(`session=${session.session} role=${session.role ?? 'unknown'} ERROR: ${session.error}`);
      continue;
    }
    const parent = session.parent ? ` parent=${session.parent}` : '';
    const context = session.context?.available
      ? pctText(session.context.pct)
      : 'unknown';
    lines.push(`session=${session.session} role=${session.role}${parent} context=${context}`);

    const tokens = session.tokens ?? {};
    lines.push(
      `  tokens req=${fmtInt(tokens.requests)} total=${fmtInt(tokens.total_tokens)}`
      + ` in=${fmtInt(tokens.input)} out=${fmtInt(tokens.output)} rsn=${fmtInt(tokens.reasoning)}`
      + ` cache_r=${fmtInt(tokens.cache_read)} cache_w=${fmtInt(tokens.cache_write)}`,
    );

    const throughput = session.throughput ?? {};
    lines.push(
      `  throughput tok/s out=${fmtNum(throughput.output_tps)}`
      + ` combined=${fmtNum(throughput.combined_tps)} e2e=${fmtNum(throughput.e2e_output_tps)}`
      + ` p50=${fmtNum(throughput.p50_combined_tps)} p95=${fmtNum(throughput.p95_combined_tps)}`,
    );

    const latency = session.latency ?? {};
    lines.push(
      `  latency ms avg/p50/p95 ttft=${triple(latency.ttft)}`
      + ` decode=${triple(latency.decode)} total=${triple(latency.total)}`,
    );
  }

  const total = payload?.total;
  if (total) {
    const tokens = total.tokens ?? {};
    lines.push(
      `TOTAL sessions=${fmtInt(total.sessions)} req=${fmtInt(tokens.requests)}`
      + ` total=${fmtInt(tokens.total_tokens)} in=${fmtInt(tokens.input)} out=${fmtInt(tokens.output)}`
      + ` rsn=${fmtInt(tokens.reasoning)} cache_r=${fmtInt(tokens.cache_read)} cache_w=${fmtInt(tokens.cache_write)}`,
    );
    const throughput = total.throughput ?? {};
    lines.push(
      `  throughput tok/s out=${fmtNum(throughput.output_tps)}`
      + ` combined=${fmtNum(throughput.combined_tps)} e2e=${fmtNum(throughput.e2e_output_tps)}`
      + ` p50=${fmtNum(throughput.p50_combined_tps)} p95=${fmtNum(throughput.p95_combined_tps)}`,
    );
    const latency = total.latency ?? {};
    lines.push(
      `  latency ms avg/p50/p95 ttft=${triple(latency.ttft)}`
      + ` decode=${triple(latency.decode)} total=${triple(latency.total)}`,
    );
  }

  return lines.join('\n');
}
