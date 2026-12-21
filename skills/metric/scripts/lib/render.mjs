function formatNumber(value, digits = 0, commas = false) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '-';
  const number = Number(value);
  if (digits === 0) {
    const rounded = Math.round(number);
    return commas ? rounded.toLocaleString('en-US') : String(rounded);
  }
  return commas
    ? number.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
    : number.toFixed(digits);
}

function printTable(headers, rows) {
  const widths = headers.map((header) => String(header).length);
  for (const row of rows) {
    row.forEach((cell, index) => {
      widths[index] = Math.max(widths[index], String(cell).length);
    });
  }
  console.log(headers.map((header, index) => String(header).padEnd(widths[index])).join('  '));
  console.log(widths.map((width) => '-'.repeat(width)).join('  '));
  for (const row of rows) {
    console.log(row.map((cell, index) => String(cell).padEnd(widths[index])).join('  '));
  }
}

export function renderTokenDelta(data, windowLabel) {
  console.log(`Token delta (window: ${windowLabel})`);
  const rows = data.sessions.map((item) => [
    item.label,
    formatNumber(item.requests, 0, true),
    formatNumber(item.input, 0, true),
    formatNumber(item.output, 0, true),
    formatNumber(item.reasoning, 0, true),
    formatNumber(item.cache_read, 0, true),
    formatNumber(item.cache_write, 0, true),
    formatNumber(item.total_tokens, 0, true),
  ]);
  rows.push([
    'TOTAL',
    formatNumber(data.total.requests, 0, true),
    formatNumber(data.total.input, 0, true),
    formatNumber(data.total.output, 0, true),
    formatNumber(data.total.reasoning, 0, true),
    formatNumber(data.total.cache_read, 0, true),
    formatNumber(data.total.cache_write, 0, true),
    formatNumber(data.total.total_tokens, 0, true),
  ]);
  printTable(
    ['NAME', 'REQS', 'INPUT', 'OUTPUT', 'REASONING', 'CACHE_READ', 'CACHE_WRITE', 'TOTAL'],
    rows,
  );
  console.log('total = input + output + reasoning + cache_read + cache_write');
}

export function renderThroughput(data, windowLabel) {
  console.log(`Throughput in tokens/second (window: ${windowLabel})`);
  console.log('decode = firstToken -> completed/streamed; e2e = output / total request latency');
  const toRow = (item, label) => [
    label,
    formatNumber(item.requests, 0, true),
    formatNumber(item.output_tokens, 0, true),
    formatNumber(item.reasoning_tokens, 0, true),
    formatNumber(item.decode_seconds, 2),
    formatNumber(item.output_tps, 1),
    formatNumber(item.combined_tps, 1),
    formatNumber(item.e2e_output_tps, 1),
    formatNumber(item.p50_combined_tps, 1),
    formatNumber(item.p95_combined_tps, 1),
  ];
  const rows = data.sessions.map((item) => toRow(item, item.label));
  rows.push(toRow(data.total, 'TOTAL'));
  printTable(
    ['NAME', 'REQS', 'OUT_TOK', 'RSN_TOK', 'DECODE_S', 'OUT_TPS', 'OUT+RSN_TPS', 'E2E_OUT_TPS', 'P50_TPS', 'P95_TPS'],
    rows,
  );
}

export function renderLatency(data, windowLabel) {
  console.log(`Latency in milliseconds (window: ${windowLabel})`);
  console.log('ttft = firstToken-created; decode = completed/streamed-firstToken; total = completed/streamed-created');
  const headers = ['NAME', 'REQS'];
  for (const metric of ['TTFT', 'DECODE', 'TOTAL']) {
    headers.push(`${metric}_AVG`, `${metric}_P50`, `${metric}_P95`, `${metric}_MAX`);
  }
  const toRow = (item, label) => {
    const row = [label, formatNumber(item.requests, 0, true)];
    for (const key of ['ttft', 'decode', 'total']) {
      const summary = item[key];
      row.push(
        formatNumber(summary.avg),
        formatNumber(summary.p50),
        formatNumber(summary.p95),
        formatNumber(summary.max),
      );
    }
    return row;
  };
  const rows = data.sessions.map((item) => toRow(item, item.label));
  rows.push(toRow(data.total, 'TOTAL'));
  printTable(headers, rows);
}
