---
name: metric
description: "OpenCode session metrics: token delta, throughput, latency. Use when the user asks for số liệu/metrics, token usage/token delta, throughput (tok/s), latency/TTFT, or a performance report for an OpenCode session or swarm space."
---

# metric

Read-only CLI over the **official OpenCode HTTP API** (`opencode api get`). Run from anywhere:

```bash
node ~/.config/opencode/skills/metric/scripts/metric.mjs <command> [options]
```

Use `report` when the user asks for metrics/số liệu; use a single command for one number.

| Command | Output |
|---|---|
| `report` | token-delta + throughput + latency in one API pass |
| `token-delta` | input/output/reasoning/cache read/cache write totals per session and TOTAL (delta over window) |
| `throughput` | output tok/s, output+reasoning tok/s, e2e tok/s, p50/p95 |
| `latency` | TTFT / decode / total: avg, p50, p95, max (ms) |

## Scope and options

```bash
# whole swarm space (member sessions)
node ~/.config/opencode/skills/metric/scripts/metric.mjs report --space sw-f1834874c1fc6f72

# one or more sessions, JSON
node ~/.config/opencode/skills/metric/scripts/metric.mjs throughput --session ses_abc --json

# delta window: since/until (epoch ms or ISO-8601), last N per session
node ~/.config/opencode/skills/metric/scripts/metric.mjs token-delta --space sw-123 --since 2026-12-21T05:50:00Z
node ~/.config/opencode/skills/metric/scripts/metric.mjs latency --space sw-123 --last 20
```

- `--space <id>`: all member sessions from swarm bus DB; repeatable/comma-separated.
- `--session <id>`: repeatable/comma-separated. Default: `$OPENCODE_SESSION_ID`, else latest swarm space.
- `--since <ms|ISO>`, `--until <ms|ISO>`, `--last <N>` (per session), `--json`.
- `--swarm-db <path>` (`SWARM_DB`), `--opencode-bin <path>` (`OPENCODE_BIN`).

## Definitions

- token total = `input + output + reasoning + cache.read + cache.write`
- throughput: decode = `firstToken -> completed` (fallback `streamed`); e2e = `output / total latency`
- latency: TTFT = `firstToken - created`; decode = `completed/streamed - firstToken`; total = `completed/streamed - created`

API endpoints reused: `/api/session/:id/message` (message tokens + timings) and `/api/session/:id` (session title). Space → session mapping comes from `local/agents/swarm_state/bus.db`; no direct reads of `opencode.db`. Requires a running OpenCode service (`opencode service status`).
