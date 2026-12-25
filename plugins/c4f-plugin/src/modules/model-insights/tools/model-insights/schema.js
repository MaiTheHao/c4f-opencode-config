export const TOOL_NAME = 'model_insights';

export const DESCRIPTION = [
  'Read-only live runtime model facts: availability, pricing (FREE/PAID/UNPRICED) classification, and variants.',
  'Omit model for the live enabled inventory, or pass exact provider/model (optional #variant) for one model.',
].join(' ');

export const INPUT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    model: {
      type: 'string',
      description: 'Exact provider/model selector with optional #variant.',
    },
    scope: {
      type: 'string',
      enum: ['all', 'free'],
      default: 'all',
      description: 'Subset: all or free-classified.',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 500,
      default: 20,
      description: 'Max rows returned.',
    },
    refresh: {
      type: 'boolean',
      default: false,
      description: 'Force live refresh (bypass TTL cache).',
    },
  },
  required: [],
  additionalProperties: false,
});
