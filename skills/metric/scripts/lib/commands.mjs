import { OpenCodeApi } from './api.mjs';
import { parseArgs } from './cli.mjs';
import { collectMessages } from './messages.mjs';
import { latencyData, throughputData, tokenDeltaData } from './metrics.mjs';
import {
  renderLatency,
  renderThroughput,
  renderTokenDelta,
} from './render.mjs';
import { resolveScope } from './scope.mjs';
import { applyWindow, windowLabel } from './time.mjs';

const THROUGHPUT_DEFINITION =
  'decode window = firstToken -> completed (fallback streamed); e2e = output/total latency';
const LATENCY_DEFINITION =
  'ttft = firstToken-created; decode = completed/streamed-firstToken; total = completed/streamed-created';

function emitJson(payload) {
  console.log(JSON.stringify(payload, null, 2));
}

export async function run(argv) {
  const parsed = parseArgs(argv);
  if (parsed.help) {
    console.log(parsed.text);
    return;
  }

  const { command, options } = parsed;
  const api = new OpenCodeApi({ bin: options.opencodeBin });
  const entries = await resolveScope(api, options);
  const rawMessages = await collectMessages(api, entries);
  const messages = applyWindow(rawMessages, options);
  const window = windowLabel(options);

  const tokenDelta = tokenDeltaData(entries, messages);

  if (command === 'token-delta') {
    if (options.json) {
      emitJson({ metric: 'token-delta', window, sessions: tokenDelta.sessions, total: tokenDelta.total });
    } else {
      renderTokenDelta(tokenDelta, window);
    }
    return;
  }

  const throughput = throughputData(entries, messages);

  if (command === 'throughput') {
    if (options.json) {
      emitJson({
        metric: 'throughput',
        window,
        unit: 'tokens/second',
        definition: THROUGHPUT_DEFINITION,
        sessions: throughput.sessions,
        total: throughput.total,
      });
    } else {
      renderThroughput(throughput, window);
    }
    return;
  }

  const latency = latencyData(entries, messages);

  if (command === 'latency') {
    if (options.json) {
      emitJson({
        metric: 'latency',
        window,
        unit: 'milliseconds',
        definition: LATENCY_DEFINITION,
        sessions: latency.sessions,
        total: latency.total,
      });
    } else {
      renderLatency(latency, window);
    }
    return;
  }

  // report
  if (options.json) {
    emitJson({
      metric: 'report',
      window,
      tokenDelta: { sessions: tokenDelta.sessions, total: tokenDelta.total },
      throughput: {
        unit: 'tokens/second',
        definition: THROUGHPUT_DEFINITION,
        sessions: throughput.sessions,
        total: throughput.total,
      },
      latency: {
        unit: 'milliseconds',
        definition: LATENCY_DEFINITION,
        sessions: latency.sessions,
        total: latency.total,
      },
    });
    return;
  }

  renderTokenDelta(tokenDelta, window);
  console.log();
  renderThroughput(throughput, window);
  console.log();
  renderLatency(latency, window);
}
