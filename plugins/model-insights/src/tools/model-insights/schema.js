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
      description: 'Exact provider/model selector with optional #variant suffix.',
    },
    scope: {
      type: 'string',
      enum: ['all', 'free'],
      default: 'all',
      description: 'Model subset: all models or free-classified models.',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 500,
      default: 100,
      description: 'Maximum number of rows returned.',
    },
  },
  required: [],
  additionalProperties: false,
});
