const DEFAULT_COMPACT_SUMMARY_CHARS = 600;
const DEFAULT_FULL_SUMMARY_THRESHOLD = 800;
const VALID_OUTPUT_FORMATS = new Set(['full', 'compact']);

/**
 * Validate and normalize output formatting options.
 */
export function parseOutputOptions(args = {}) {
  const options = args && typeof args === 'object' ? args : {};

  const outputFormat = options.outputFormat === undefined ? 'full' : options.outputFormat;
  if (!VALID_OUTPUT_FORMATS.has(outputFormat)) {
    throw new Error(
      `Invalid outputFormat "${String(outputFormat)}": expected "full" or "compact".`,
    );
  }

  let maxTextChars = options.maxTextChars;
  if (maxTextChars === undefined) {
    maxTextChars = null;
  } else if (maxTextChars !== null) {
    if (
      typeof maxTextChars !== 'number'
      || !Number.isInteger(maxTextChars)
      || maxTextChars < 1
    ) {
      throw new Error(
        `Invalid maxTextChars "${String(maxTextChars)}": expected a positive integer (>= 1) or null.`,
      );
    }
  }

  return { outputFormat, maxTextChars };
}

/**
 * Normalize whitespace and produce a bounded summary string.
 */
export function buildSummary(text, maxChars = 600) {
  if (typeof text !== 'string' || text.length === 0) return '';

  const normalized = text.replace(/\n{3,}/g, '\n\n').trim();
  if (!normalized) return '';

  const limit = Number.isFinite(maxChars) ? Math.floor(maxChars) : DEFAULT_COMPACT_SUMMARY_CHARS;
  if (limit <= 0) return '';
  if (normalized.length <= limit) return normalized;
  if (limit === 1) return '…';

  const budget = limit - 1;
  const prefix = normalized.slice(0, budget);
  let cut = prefix;

  const lastNewline = prefix.lastIndexOf('\n');
  const lastSpace = Math.max(prefix.lastIndexOf(' '), prefix.lastIndexOf('\t'));
  const boundary = Math.max(lastNewline, lastSpace);

  if (boundary > 0) {
    cut = prefix.slice(0, boundary);
  }
  cut = cut.replace(/\s+$/g, '');

  if (!cut) {
    cut = prefix.replace(/\s+$/g, '');
  }

  return `${cut}…`;
}

/**
 * Apply full/compact formatting to a payload without mutating it.
 */
export function applyOutputFormatting(
  payload,
  { outputFormat = 'full', maxTextChars = null } = {},
) {
  const result = payload && typeof payload === 'object' ? { ...payload } : {};
  const rawText =
    typeof payload?.text === 'string'
      ? payload.text
      : typeof payload?.partialText === 'string'
        ? payload.partialText
        : '';

  if (outputFormat === 'compact') {
    const limit = maxTextChars ?? DEFAULT_COMPACT_SUMMARY_CHARS;
    const summary = buildSummary(rawText, Math.min(limit, DEFAULT_COMPACT_SUMMARY_CHARS));
    const truncated = rawText.length > limit;

    result.text = buildSummary(rawText, limit);
    result.summary = summary;
    result.fullTextLength = rawText.length;
    result.textTruncated = truncated;
  } else if (maxTextChars !== null && rawText.length > maxTextChars) {
    result.text = buildSummary(rawText, maxTextChars);
    result.summary = buildSummary(rawText, DEFAULT_COMPACT_SUMMARY_CHARS);
    result.fullTextLength = rawText.length;
    result.textTruncated = true;
  } else if (rawText.length > DEFAULT_FULL_SUMMARY_THRESHOLD) {
    result.summary = buildSummary(rawText, DEFAULT_COMPACT_SUMMARY_CHARS);
  }

  const effectiveLimit =
    outputFormat === 'compact' ? maxTextChars ?? DEFAULT_COMPACT_SUMMARY_CHARS : maxTextChars;
  if (effectiveLimit !== null && Array.isArray(payload?.messages)) {
    result.messages = payload.messages.map((msg) => formatMessage(msg, effectiveLimit));
  }
  if (
    effectiveLimit !== null &&
    payload?.lastMessage &&
    typeof payload.lastMessage === 'object'
  ) {
    result.lastMessage = formatMessage(payload.lastMessage, effectiveLimit);
  }

  return result;
}

function truncateText(text, limit) {
  if (typeof text !== 'string') return text;
  if (text.length <= limit) return text;
  return buildSummary(text, limit);
}

function formatMessage(msg, limit) {
  if (!msg || typeof msg !== 'object') return msg;
  const copy = { ...msg };
  if (typeof copy.content === 'string') {
    copy.content = truncateText(copy.content, limit);
  } else if (Array.isArray(copy.content)) {
    copy.content = copy.content.map((block) => {
      if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
        return { ...block, text: truncateText(block.text, limit) };
      }
      return block;
    });
  }
  if (typeof copy.text === 'string') copy.text = truncateText(copy.text, limit);
  return copy;
}
