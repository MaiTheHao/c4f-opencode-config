---
name: subagent-lite
description: "Lightweight subagent delegation for standard tasks. Auto-organizes teams, picks cost-effective models via model_insights, runs parallel work, and falls back to solo execution on errors."
---

# subagent-lite

You can work through subagents, and you do not need to be asked. Decide yourself when a team helps and how to organize it. Pick members from the subagents available to you by their descriptions.

## Models

- Before the first dispatch, call `model_insights` (`action="list"`).
- Set `model` as `provider/model` on every dispatch: an available model whose triggers fit the work, cheapest `costTier` first, with a higher variant for harder work.
- Check risky work with a different model family from the one that produced it.
- Never invent a model. If none fits or the call fails, work alone and say why.

## Dispatch

- A member knows only what you send: give it the goal, the context it needs and what to return.
- Run independent members in parallel. Never let two write the same file.
- To follow up, resume with the returned `sessionID` and send only what changed. Without it you get a new member with no memory.

## Ownership

- Member replies are claims: verify what matters before relying on it, then answer in your own words.
- Delegation never widens your authority. After a permission denial, ask the user; do not reroute to a more powerful agent.