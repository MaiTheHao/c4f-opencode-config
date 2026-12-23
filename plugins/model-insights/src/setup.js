import { registerModelContext } from './context/hook.js';
import { createContextStore } from './context/store.js';
import { createSnapshotStore } from './runtime/snapshot-store.js';
import { registerModelInsightsTool } from './tools/model-insights/index.js';

const CONTEXT_REFRESH_MS = 60_000;

export async function setup(ctx) {
  const options = ctx?.options ?? {};

  const contextStore = createContextStore({
    configFile: options.configFile,
    overrideFile: options.overrideFile,
  });
  const snapshotStore = createSnapshotStore(ctx);

  try {
    await contextStore.refresh();
  } catch {
    // Config errors must never prevent setup or context registration.
  }

  const hookSupported = typeof ctx?.session?.hook === 'function';
  let hookHandle = null;
  if (hookSupported) {
    try {
      hookHandle = await registerModelContext(ctx, { getText: contextStore.getText });
    } catch {
      hookHandle = null;
    }
  }

  let toolHandle = null;
  try {
    toolHandle = await registerModelInsightsTool({
      ctx,
      snapshot: snapshotStore.get,
      refresh: snapshotStore.refresh,
      getDiagnostics: contextStore.getDiagnostics,
    });
  } catch {
    toolHandle = null;
  }

  const hookRegistered = hookSupported && Boolean(hookHandle);
  const toolRegistered = Boolean(toolHandle);
  if (hookRegistered || toolRegistered) {
    contextStore.start(CONTEXT_REFRESH_MS);
  }

  return async () => {
    contextStore.stop();
    try {
      await hookHandle?.dispose?.();
    } catch {
      // Cleanup errors must not affect OpenCode shutdown.
    }
    try {
      await toolHandle?.dispose?.();
    } catch {
      // Cleanup errors must not affect OpenCode shutdown.
    }
  };
}
