import { errorMessage } from '../../shared/errors.js';
import { handleDetail } from './handlers/detail.js';
import { handleInventory } from './handlers/inventory.js';
import { DESCRIPTION, INPUT_SCHEMA, TOOL_NAME } from './schema.js';
import { renderStatus } from './table.js';

const ALLOWED_INPUT_KEYS = new Set(['model', 'scope', 'limit']);
const VALID_SCOPES = ['all', 'free'];

function normalizeArgs(input) {
  const prototype = input && typeof input === 'object' ? Object.getPrototypeOf(input) : undefined;
  if (!input
    || typeof input !== 'object'
    || Array.isArray(input)
    || (prototype !== Object.prototype && prototype !== null)) {
    throw new Error('input must be a plain object');
  }
  for (const key of Object.keys(input)) {
    if (!ALLOWED_INPUT_KEYS.has(key)) {
      throw new Error(`unknown input ${JSON.stringify(key)}; allowed properties: model | scope | limit`);
    }
  }

  const scope = input.scope === undefined ? 'all' : input.scope;
  if (!VALID_SCOPES.includes(scope)) {
    throw new Error(`scope must be one of: ${VALID_SCOPES.join(' | ')}`);
  }
  const limit = input.limit === undefined ? 100 : input.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw new Error('limit must be an integer between 1 and 500');
  }
  if (input.model !== undefined && typeof input.model !== 'string') {
    throw new Error('model must be a string');
  }
  return {
    model: input.model,
    scope,
    limit,
  };
}

function statusForRuntime(current) {
  if (current?.runtimeStatus === 'stale') {
    const lastSuccess = current.runtimeLoadedAt
      ? new Date(current.runtimeLoadedAt).toISOString()
      : 'unknown';
    return renderStatus('STALE', `Live availability could not be verified. Last successful refresh: ${lastSuccess}. Last-known model data is withheld to avoid recommending unavailable models.`);
  }
  const detail = current?.runtimeError ? `: ${current.runtimeError}` : '';
  return renderStatus('UNAVAILABLE', `OpenCode model registry is unavailable${detail}`);
}

function isErrorStatus(content) {
  if (typeof content !== 'string' || !content.startsWith('| status | message |')) return false;
  const row = content.split('\n')[2];
  return typeof row === 'string' && row.startsWith('| ERROR |');
}

async function buildNote(current, getDiagnostics) {
  const warnings = [];
  if (current?.unavailableModelCount > 0) {
    warnings.push(`excluded ${current.unavailableModelCount} model(s) not explicitly enabled by Runtime`);
  }
  if (typeof getDiagnostics === 'function') {
    try {
      const diagnostics = await getDiagnostics();
      if (Array.isArray(diagnostics)) {
        for (const message of diagnostics) {
          if (typeof message === 'string' && message.trim()) warnings.push(message);
        }
      }
    } catch {
      // Diagnostics must never prevent live model rows from being returned.
    }
  }
  return warnings.length ? `\n\n_NOTE: ${warnings.join('; ')}._` : '';
}

export async function registerModelInsightsTool({ ctx, snapshot, refresh, getDiagnostics } = {}) {
  if (typeof ctx?.tool?.transform !== 'function') return undefined;

  const transformResult = await ctx.tool.transform((editor) => {
    editor.add({
      name: TOOL_NAME,
      // First-class tool: one call per routing decision, and the orchestrators
      // that need it also need it without a Code Mode detour.
      options: { codemode: false },
      description: DESCRIPTION,
      input: INPUT_SCHEMA,
      execute: async (input) => {
        try {
          const args = normalizeArgs(input);
          if (typeof refresh === 'function') await refresh();
          const current = snapshot();
          let content;
          if (!current || current.runtimeStatus !== 'loaded') {
            content = statusForRuntime(current);
          } else if (args.model === undefined) {
            content = handleInventory(current, args);
          } else {
            content = handleDetail(current, args);
          }
          if (isErrorStatus(content)) return { content };
          const note = await buildNote(current, getDiagnostics);
          return { content: `${content}${note}` };
        } catch (error) {
          return { content: renderStatus('ERROR', errorMessage(error)) };
        }
      },
    });
  });

  return {
    async dispose() {
      if (typeof transformResult === 'function') {
        await transformResult();
      } else {
        await transformResult?.dispose?.();
      }
    },
  };
}
