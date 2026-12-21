import { normalizeEndpointRoute } from '../../core/endpoint.js';
import { nonEmptyString } from '../../shared/guards.js';

export const GO_LIMITS_URL = 'https://opencode.ai/inference/go/v1/models';

export function parseGoDecisionModels(body) {
  const rows = Array.isArray(body?.data) ? body.data : [];
  const models = [];
  let baseURL;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const candidateBase = row.api?.systemone?.base_url;
    if (!baseURL && typeof candidateBase === 'string' && candidateBase.trim()) {
      baseURL = candidateBase.trim();
    }
    if (row.type !== 'decision') continue;
    const id = nonEmptyString(row.id);
    if (!id) continue;
    models.push({
      providerID: 'opencode-go',
      id,
      canonicalRef: `opencode-go/${id}`,
      name: nonEmptyString(row.name) ?? id,
      source: 'go-limits',
    });
  }
  return { models, baseURL };
}

export async function loadGoLimits({ fetchJson }) {
  let body;
  try {
    body = await fetchJson(GO_LIMITS_URL);
  } catch {
    return undefined;
  }
  const parsed = parseGoDecisionModels(body);
  const providerPatches = new Map();
  if (parsed.baseURL) {
    let endpoint;
    try {
      endpoint = normalizeEndpointRoute(parsed.baseURL, 'systemone');
    } catch {
      endpoint = undefined;
    }
    if (endpoint) {
      providerPatches.set('opencode-go', {
        providerID: 'opencode-go',
        protocol: 'systemone',
        baseURL: parsed.baseURL,
        endpoint,
        source: 'go-limits',
      });
    }
  }
  return { models: parsed.models, providerPatches };
}
