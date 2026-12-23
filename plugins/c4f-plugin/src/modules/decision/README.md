# decision

[![OpenCode plugin](https://img.shields.io/badge/OpenCode-plugin-1f6feb?style=for-the-badge)](https://opencode.ai)
[![Node.js ESM](https://img.shields.io/badge/Node.js-ESM-339933?style=for-the-badge)](https://nodejs.org)
[![Usage guide](https://img.shields.io/badge/usage-USAGE.md-8957e5?style=for-the-badge)](USAGE.md)

The **Decision Port API** module lets JavaScript code call decision models to ask for predicate judgment,
choice, score, or multiple questions in one request, with multi-provider routing, fallback chain,
and cooldown. The module exposes only a JavaScript port and does **not** register a tool, slash command,
hook, or server, so it is suitable for internal plugins that need to call a decision model without adding
a user-facing tool surface.

The module supports `opencode` and `opencode-go` via the OpenCode Decision API, along with `openai`, `google`, and
custom providers via direct HTTP adapter.

Usage details, provider/options configuration, error handling, lifecycle, and experimental API dependencies
are in [USAGE.md](USAGE.md).
