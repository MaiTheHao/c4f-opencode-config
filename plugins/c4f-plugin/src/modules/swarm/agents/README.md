# Swarm agents

[![OpenCode plugin](https://img.shields.io/badge/OpenCode-plugin-1f6feb?style=for-the-badge)](https://opencode.ai)
[![Node.js ESM](https://img.shields.io/badge/Node.js-ESM-339933?style=for-the-badge)](https://nodejs.org)
[![Configuration](https://img.shields.io/badge/configuration-CONFIGURATION.md-8957e5?style=for-the-badge)](CONFIGURATION.md)

Swarm agents let a swarm define validated JavaScript agent specifications and expose them as native
OpenCode agents under the `swarm/<id>` namespace. Spaces can spawn bespoke peers (for example a
builder or reviewer) with explicit tool permissions instead of relying only on built-in agents.

The definition schema, permission-rule composition, examples, and calling a custom agent through
`swarm add` are documented in [CONFIGURATION.md](CONFIGURATION.md).
