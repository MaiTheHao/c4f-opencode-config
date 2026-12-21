const COMMAND_ALIASES = new Map([
  ['token-delta', 'token-delta'],
  ['tokens', 'token-delta'],
  ['token', 'token-delta'],
  ['throughput', 'throughput'],
  ['tps', 'throughput'],
  ['latency', 'latency'],
  ['lat', 'latency'],
  ['report', 'report'],
  ['all', 'report'],
]);

const HELP = `metric — OpenCode session metrics via the official HTTP API

Usage:
  metric.mjs <command> [options]

Commands:
  token-delta   input/output/reasoning/cache token totals (delta over window)
  throughput    output tokens/sec (decode and end-to-end) with p50/p95
  latency       TTFT / decode / total latency in ms (avg, p50, p95, max)
  report        token-delta + throughput + latency in one API pass

Scope:
  --space <space>       swarm space id (repeatable/comma-separated)
  --session <id>        OpenCode session id (repeatable/comma-separated)
                        default: $OPENCODE_SESSION_ID, else latest swarm space

Window:
  --since <ms|ISO>      include assistant messages at/after this time
  --until <ms|ISO>      include assistant messages at/before this time
  --last <N>            only the last N assistant messages per session

Output / runtime:
  --json                machine-readable JSON output
  --swarm-db <path>     swarm bus DB (default: local/agents/swarm_state/bus.db; env SWARM_DB)
  --opencode-bin <path> opencode binary (default: opencode; env OPENCODE_BIN)

Examples:
  metric.mjs report --space sw-f1834874c1fc6f72
  metric.mjs token-delta --space sw-123 --since 2026-12-21T05:50:00Z
  metric.mjs latency --session ses_abc --last 20 --json
`;

export class CliError extends Error {
  constructor(message) {
    super(message);
    this.exitCode = 2;
  }
}

function splitValues(values) {
  const out = [];
  for (const value of values) {
    for (const part of String(value).split(',')) {
      const trimmed = part.trim();
      if (trimmed && !out.includes(trimmed)) out.push(trimmed);
    }
  }
  return out;
}

function requireValue(argv, index, option) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new CliError(`missing value for ${option}`);
  }
  return value;
}

export function parseArgs(argv) {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    return { help: true, text: HELP };
  }
  const commandArg = argv[0];
  const command = COMMAND_ALIASES.get(commandArg);
  if (!command) {
    throw new CliError(`unknown command: ${commandArg} (try --help)`);
  }

  const options = {
    spaces: [],
    sessions: [],
    since: null,
    until: null,
    last: null,
    json: false,
    swarmDb: undefined,
    opencodeBin: undefined,
  };

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      options.json = true;
    } else if (arg === '--space') {
      const value = requireValue(argv, i, arg);
      options.spaces.push(value);
      i += 1;
    } else if (arg === '--session') {
      const value = requireValue(argv, i, arg);
      options.sessions.push(value);
      i += 1;
    } else if (arg === '--since') {
      options.since = requireValue(argv, i, arg);
      i += 1;
    } else if (arg === '--until') {
      options.until = requireValue(argv, i, arg);
      i += 1;
    } else if (arg === '--last') {
      const raw = requireValue(argv, i, arg);
      const value = Number(raw);
      if (!Number.isInteger(value) || value <= 0) {
        throw new CliError(`--last must be a positive integer, got: ${raw}`);
      }
      options.last = value;
      i += 1;
    } else if (arg === '--swarm-db') {
      options.swarmDb = requireValue(argv, i, arg);
      i += 1;
    } else if (arg === '--opencode-bin') {
      options.opencodeBin = requireValue(argv, i, arg);
      i += 1;
    } else {
      throw new CliError(`unknown option: ${arg} (try --help)`);
    }
  }

  options.spaces = splitValues(options.spaces);
  options.sessions = splitValues(options.sessions);
  return { help: false, command, options };
}
