/**
 * `/swarm` slash command registration for the native swarm.
 *
 * OpenCode v2.6.4 commands are flat (`name`, `description`, `execute`) with no
 * argument schema, so the subcommand is parsed manually from
 * `invocation.prompt.text`. An optional leading `/swarm` token is tolerated.
 *
 * Subcommands:
 * - (empty) / `status` -> send status snapshot text
 * - `board [--channel <name>]` -> send board snapshot text
 * - `plan` -> report that plan handoff was removed
 * - `close` -> close current space, send close text
 * - anything else -> `<task>`: ensure owner, send swarm task prompt
 */

import * as defaultPrompts from './prompts.js';
import { safeDispose } from '../../../../shared/index.js';

const COMMAND_DESCRIPTION =
  'Manage the swarm: /swarm <task> starts or continues work, /swarm status and /swarm board show the space, /swarm close closes the current space.';

function normalizeText(raw) {
  let text = typeof raw === 'string' ? raw.trim() : '';
  if (text === '/swarm') return '';
  if (text.startsWith('/swarm')) {
    const next = text.charAt(6);
    if (next === ' ' || next === '\t' || next === '\n' || next === '\r') {
      text = text.slice(6).trim();
    }
  }
  return text;
}

function splitFirstToken(text) {
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(text);
  if (!match) return { token: '', rest: '' };
  return { token: match[1], rest: (match[2] ?? '').trim() };
}

function parseBoardChannel(rest) {
  if (!rest) return undefined;
  const tokens = rest.split(/\s+/);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === '--channel') {
      return tokens[i + 1];
    }
    if (token.startsWith('--channel=')) {
      const value = token.slice('--channel='.length);
      return value.length > 0 ? value : undefined;
    }
  }
  return undefined;
}

function spaceIdOf(space) {
  if (typeof space === 'string') return space;
  if (space && typeof space === 'object') return space.id;
  return undefined;
}

export function registerCommand(ctx, { boardService, runtime, prompts } = {}) {
  const texts = prompts ?? defaultPrompts;

  async function executeCommand(invocation = {}) {
    const sessionID = invocation.sessionID;
    const delivery = invocation.delivery;
    const normalized = normalizeText(invocation.prompt?.text);

    async function send(text) {
      await runtime.sendPrompt({ sessionID, text, delivery });
    }

    async function sendStatus() {
      const resolved = boardService.resolveSession(sessionID);
      if (!resolved) {
        await send(texts.noSwarmText);
        return;
      }
      const snapshot = await boardService.swarm(
        resolved.space,
        resolved.member,
        { action: 'status' },
      );
      await send(texts.statusText(snapshot));
    }

    if (normalized === '') {
      await sendStatus();
      return;
    }

    const split = splitFirstToken(normalized);
    const token = split.token;
    const rest = split.rest;

    if (token === 'status' && rest === '') {
      await sendStatus();
      return;
    }

    if (token === 'board') {
      const channel = parseBoardChannel(rest);
      const resolved = boardService.resolveSession(sessionID);
      if (!resolved) {
        await send(texts.noSwarmText);
        return;
      }
      const snapshot = await boardService.readBoard(
        resolved.space,
        resolved.member,
        channel !== undefined ? { channel } : {},
      );
      await send(texts.boardText(snapshot));
      return;
    }

    if (token === 'plan') {
      await send(texts.planRemovedText());
      return;
    }

    if (token === 'close' && rest === '') {
      const resolved = boardService.resolveSession(sessionID);
      if (!resolved) {
        await send(texts.noSwarmText);
        return;
      }
      await boardService.closeSpace(resolved.space, resolved.member);
      await send(texts.closeText);
      return;
    }

    const result = await boardService.ensureCoordinator({ sessionID });
    const space = spaceIdOf(result?.space);
    await send(texts.swarmTaskPrompt({ task: normalized, space }));
  }

  const registration = ctx.command.transform((editor) => editor.add({
    name: 'swarm',
    description: COMMAND_DESCRIPTION,
    execute: executeCommand,
  }));
  if (registration && typeof registration.catch === 'function') {
    registration.catch(() => {});
  }

  return {
    ready: Promise.resolve(registration).then(() => undefined, () => undefined),
    async dispose() {
      await safeDispose(registration);
    },
  };
}
