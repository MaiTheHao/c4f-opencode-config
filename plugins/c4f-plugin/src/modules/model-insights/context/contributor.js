/**
 * Context contributor and tool policy for the merged model-insights module.
 *
 * - Contributor slot 30: append the deterministic recommendation block at the
 *   tail of `event.system` for non-leaf agents only, marker-deduped, using a
 *   per-session snapshot so config edits never rewrite an existing session's
 *   system prefix.
 * - Tool policy priority 100: remove `model_insights` from `event.tools` for
 *   leaf agents (they cannot dispatch, so the schema is pure overhead).
 */

import { isLeafAgent as sharedIsLeafAgent } from '../../../shared/agents.js';
import { CONTEXT_MARKER } from './render.js';

export const MODEL_CONTEXT_ID = 'model-insights';
export const MODEL_CONTEXT_SLOT = 30;
export const MODEL_TOOL_POLICY_ID = 'model-insights';
export const MODEL_TOOL_POLICY_PRIORITY = 100;
export const MODEL_TOOL_NAME = 'model_insights';

function hasContextMarker(system) {
  if (!Array.isArray(system)) return false;
  return system.some((part) => {
    if (!part) return false;
    if (typeof part === 'string') return part.includes(CONTEXT_MARKER);
    return typeof part.text === 'string' && part.text.includes(CONTEXT_MARKER);
  });
}

/**
 * Create the pipeline `onContext(event, helpers)` callback. Markers are
 * deduped before any snapshot/config work; leaf agents are skipped entirely.
 */
export function createModelContextContributor({
  contextStore,
  isLeafAgent = sharedIsLeafAgent,
} = {}) {
  if (!contextStore || typeof contextStore.getText !== 'function') {
    throw new TypeError('createModelContextContributor requires a contextStore');
  }

  return async function modelContextContributor(event, helpers = {}) {
    const agent = typeof helpers?.agentOf === 'function' ? helpers.agentOf(event) : event?.agent;
    if (isLeafAgent(agent)) return;
    if (!event || typeof event !== 'object' || !Array.isArray(event.system)) return;
    if (hasContextMarker(event.system)) return;

    const sessionID = typeof helpers?.sessionIDOf === 'function'
      ? helpers.sessionIDOf(event)
      : event.sessionID;

    let text;
    if (typeof sessionID === 'string' && sessionID.length > 0) {
      const existing = typeof contextStore.peekSessionText === 'function'
        ? contextStore.peekSessionText(sessionID)
        : undefined;
      if (existing !== undefined) {
        text = existing;
      } else {
        // New session boundary: pick up config changes (mtime-checked) and
        // snapshot the text for this session.
        if (typeof contextStore.refreshIfChanged === 'function') {
          try {
            await contextStore.refreshIfChanged();
          } catch {
            // Store errors are recorded internally; keep rendering last good.
          }
        }
        text = typeof contextStore.getSessionText === 'function'
          ? contextStore.getSessionText(sessionID)
          : contextStore.getText();
      }
    } else {
      if (
        typeof contextStore.isLoaded === 'function'
        && !contextStore.isLoaded()
        && typeof contextStore.refreshIfChanged === 'function'
      ) {
        try {
          await contextStore.refreshIfChanged();
        } catch {
          // Store errors are recorded internally; keep rendering last good.
        }
      }
      text = contextStore.getText();
    }

    if (typeof text !== 'string' || text === '') return;

    if (typeof helpers?.appendSystemPartOnce === 'function') {
      helpers.appendSystemPartOnce(event, {
        marker: CONTEXT_MARKER,
        part: { type: 'text', text },
      });
    } else if (!hasContextMarker(event.system)) {
      event.system.push({ type: 'text', text });
    }
  };
}

/** Create the pipeline tool policy removing `model_insights` for leaf agents. */
export function createModelToolPolicy({ isLeafAgent = sharedIsLeafAgent } = {}) {
  return function modelToolPolicy(event, helpers = {}) {
    const agent = typeof helpers?.agentOf === 'function' ? helpers.agentOf(event) : event?.agent;
    if (!isLeafAgent(agent)) return;
    if (typeof helpers?.deleteTool === 'function') {
      helpers.deleteTool(event, MODEL_TOOL_NAME);
      return;
    }
    const tools = event?.tools;
    if (!tools) return;
    if (typeof tools.delete === 'function' && typeof tools.has === 'function') {
      tools.delete(MODEL_TOOL_NAME);
      return;
    }
    if (typeof tools === 'object' && Object.prototype.hasOwnProperty.call(tools, MODEL_TOOL_NAME)) {
      delete tools[MODEL_TOOL_NAME];
    }
  };
}
