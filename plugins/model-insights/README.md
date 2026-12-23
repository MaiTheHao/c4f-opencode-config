# model-insights

[![OpenCode 2.x](https://img.shields.io/badge/OpenCode-2.x-1f6feb?style=for-the-badge)](https://opencode.ai)
![Read-only](https://img.shields.io/badge/read--only-2ea043?style=for-the-badge)
[![License MIT](https://img.shields.io/badge/license-MIT-yellow?style=for-the-badge)](../../LICENSE)

An independent, read-only OpenCode plugin that helps agents pick a suitable model without hidden routing logic. It injects user-configured, advisory model recommendations into system context and provides a slim live runtime query for facts OpenCode does not expose natively: availability, pricing classification, and variants.

## What it does

- **Advisory recommendations via system context** — user-curated model recommendations are injected as one compact, deterministic block on every model request, so agents can match task triggers to a model without burning a tool call.
- **Slim live runtime query** — the `model_insights` tool returns the live enabled inventory or one model's detail, including pricing classification and variants, refreshing runtime availability before every call.
- **Read-only by design** — the plugin never filters, blocks, enables, disables, selects, or switches models. Recommendations are advisory; live runtime data is authoritative for availability.

## Documentation

Setup, configuration schema, context-injection format, tool inputs and behavior, override and legacy handling, diagnostics, and development commands live in [SETUP.md](SETUP.md).
