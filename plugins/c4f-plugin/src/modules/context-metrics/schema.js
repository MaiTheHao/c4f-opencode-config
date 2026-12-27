export const CONTEXT_STATUS_TOOL = 'context_status';
export const CONTEXT_METRIC_TOOL = 'context_metric';

export const MAX_SESSIONS = 32;

export const CONTEXT_STATUS_DESCRIPTION =
  'Read context usage percent for the current or specified session (derived from the last completed assistant message).';

export const CONTEXT_METRIC_DESCRIPTION =
  'Aggregate tokens, throughput, latency, and context percent for the current or explicit session IDs, including subagent sessions.';

export const CONTEXT_STATUS_INPUT = Object.freeze({
  type: 'object',
  properties: {
    session: {
      type: 'string',
    },
  },
  required: [],
  additionalProperties: false,
});

export const CONTEXT_METRIC_INPUT = Object.freeze({
  type: 'object',
  properties: {
    sessions: {
      type: 'array',
      items: {
        type: 'string',
      },
      maxItems: MAX_SESSIONS,
    },
    format: {
      type: 'string',
      enum: ['text', 'json'],
      default: 'text',
    },
  },
  required: [],
  additionalProperties: false,
});
