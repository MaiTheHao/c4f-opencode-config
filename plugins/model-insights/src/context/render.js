/**
 * Deterministic renderer for the advisory model-recommendation context block.
 * Output is derived solely from user config; no runtime data or timestamps.
 */

export const CONTEXT_MARKER = '<model_recommendations advisory, priority order>';

const FOOTER = 'Use the first selector matching the task; else omit model. model_insights = live availability/pricing/variants only.';
const CLOSING = '</model_recommendations>';
const MAX_LENGTH = 1200;

function formatEntry(recommendation) {
  const { providerID, id, variant, triggers, costTier } = recommendation;
  const selector = `${providerID}/${id}${variant ? `#${variant}` : ''}`;
  const tier = costTier !== null && costTier !== undefined ? ` (tier ${costTier})` : '';
  return `${selector} — ${triggers.join(', ')}${tier}`;
}

/**
 * Render recommendations into one compact system-context block.
 * Returns an empty string when there are no recommendations.
 */
export function renderRecommendations(config) {
  const recommendations = Array.isArray(config?.recommendations)
    ? config.recommendations
    : [];
  if (recommendations.length === 0) return '';

  const entries = recommendations.map(formatEntry);
  const all = [CONTEXT_MARKER, ...entries, FOOTER, CLOSING].join('\n');
  if (all.length <= MAX_LENGTH) return all;

  const baseLength = [CONTEXT_MARKER, FOOTER, CLOSING].join('\n').length;
  const maxSuffix = `(${entries.length} recommendations omitted)`;
  // Reserve one newline for the omission line and the longest possible suffix.
  const budget = MAX_LENGTH - baseLength - (maxSuffix.length + 1);

  const kept = [];
  let used = 0;
  for (const entry of entries) {
    const cost = entry.length + 1;
    if (used + cost > budget) break;
    kept.push(entry);
    used += cost;
  }

  const omitted = entries.length - kept.length;
  const lines = [CONTEXT_MARKER, ...kept];
  if (omitted > 0) lines.push(`(${omitted} recommendations omitted)`);
  lines.push(FOOTER, CLOSING);
  return lines.join('\n');
}
