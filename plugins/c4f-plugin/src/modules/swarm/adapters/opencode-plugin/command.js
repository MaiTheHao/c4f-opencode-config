/**
 * Slash command registrations for the native swarm.
 *
 * OpenCode commands are flat (`name`, `description`, `execute`); each action is
 * registered as its own slash command so no dynamic argument parsing is needed.
 *
 * Commands:
 * - `/swarm <task>` -> ensure owner, send swarm task prompt
 * - `/swarm-status` -> send markdown status table
 * - `/swarm-close` -> close current space, send close text
 */

import * as defaultPrompts from './prompts.js';
import { safeDispose } from '../../../../shared/index.js';

function spaceIdOf(space) {
  if (typeof space === 'string') return space;
  if (space && typeof space === 'object') return space.id;
  return undefined;
}

function taskTextOf(raw) {
  return typeof raw === 'string' ? raw.trim() : '';
}

export function registerCommand(ctx, { boardService, runtime, prompts, ensureReady, ensureReadyIfStateExists } = {}) {
  const texts = prompts ?? defaultPrompts;

  function senderFor(invocation) {
    const sessionID = invocation.sessionID;
    const delivery = invocation.delivery;
    return (text) => runtime.sendPrompt({ sessionID, text, delivery });
  }

  async function executeSwarm(invocation = {}) {
    const send = senderFor(invocation);
    const task = taskTextOf(invocation.prompt?.text);
    if (task === '') {
      await send(texts.swarmUsageText);
      return;
    }
    if (typeof ensureReady === 'function') await ensureReady();
    const result = await boardService.ensureCoordinator({ sessionID: invocation.sessionID });
    const space = spaceIdOf(result?.space);
    await send(texts.swarmTaskPrompt({ task, space }));
  }

  async function executeStatus(invocation = {}) {
    const send = senderFor(invocation);
    if (typeof ensureReadyIfStateExists === 'function') {
      const exists = await ensureReadyIfStateExists();
      if (!exists) {
        await send(texts.noSwarmText);
        return;
      }
    }
    const resolved = boardService.resolveSession(invocation.sessionID);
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

  async function executeClose(invocation = {}) {
    const send = senderFor(invocation);
    if (typeof ensureReadyIfStateExists === 'function') {
      const exists = await ensureReadyIfStateExists();
      if (!exists) {
        await send(texts.noSwarmText);
        return;
      }
    }
    const resolved = boardService.resolveSession(invocation.sessionID);
    if (!resolved) {
      await send(texts.noSwarmText);
      return;
    }
    await boardService.closeSpace(resolved.space, resolved.member);
    await send(texts.closeText);
  }

  const registration = ctx.command.transform((editor) => {
    editor.add({
      name: 'swarm',
      description: 'Start or continue a swarm task: /swarm <task>.',
      execute: executeSwarm,
    });
    editor.add({
      name: 'swarm-status',
      description: 'Show the current swarm status as a markdown table.',
      execute: executeStatus,
    });
    editor.add({
      name: 'swarm-close',
      description: 'Close the current swarm space when no live peers remain.',
      execute: executeClose,
    });
  });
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
