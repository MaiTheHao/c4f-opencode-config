const TABLE = Object.freeze({
  INVALID_SPACE: Object.freeze({ category: 'VALIDATION', retryable: false }),
  INVALID_ID: Object.freeze({ category: 'VALIDATION', retryable: false }),
  INVALID_DESCRIPTION: Object.freeze({ category: 'VALIDATION', retryable: false }),
  INVALID_CHANNEL: Object.freeze({ category: 'VALIDATION', retryable: false }),
  INVALID_ACTION: Object.freeze({ category: 'VALIDATION', retryable: false }),
  INVALID_POST: Object.freeze({ category: 'VALIDATION', retryable: false }),
  INVALID_WAIT: Object.freeze({ category: 'VALIDATION', retryable: false }),
  INVALID_TASK: Object.freeze({ category: 'VALIDATION', retryable: false }),
  UNKNOWN_SPACE: Object.freeze({ category: 'NOT_FOUND', retryable: false }),
  UNKNOWN_SENDER: Object.freeze({ category: 'NOT_FOUND', retryable: false }),
  UNKNOWN_TARGET: Object.freeze({ category: 'NOT_FOUND', retryable: false }),
  NOT_FOUND: Object.freeze({ category: 'NOT_FOUND', retryable: false }),
  OWNERSHIP_DENIED: Object.freeze({ category: 'PERMISSION', retryable: false }),
  FORBIDDEN: Object.freeze({ category: 'PERMISSION', retryable: false }),
  NAME_CONFLICT: Object.freeze({ category: 'CONFLICT', retryable: false }),
  SPACE_CLOSED: Object.freeze({ category: 'CONFLICT', retryable: false }),
  WORKSPACE_DIRTY: Object.freeze({ category: 'CONFLICT', retryable: false }),
  LEGACY_STATE: Object.freeze({ category: 'CONFLICT', retryable: false }),
  TASK_CONFLICT: Object.freeze({ category: 'CONFLICT', retryable: false }),
  PEER_CAP: Object.freeze({ category: 'CAPACITY', retryable: false }),
  SPACE_LIMIT: Object.freeze({ category: 'CAPACITY', retryable: false }),
  SPACE_FULL: Object.freeze({ category: 'CAPACITY', retryable: false }),
  RATE_LIMITED: Object.freeze({ category: 'TRANSIENT', retryable: true }),
  DELIVERY_FAILED: Object.freeze({ category: 'TRANSIENT', retryable: true }),
  PERSIST_FAILED: Object.freeze({ category: 'TRANSIENT', retryable: true }),
  INTERNAL: Object.freeze({ category: 'INTERNAL', retryable: false }),
});

const UNKNOWN = Object.freeze({ category: 'INTERNAL', retryable: false });

export const ERROR_CODES = Object.freeze(Object.keys(TABLE));

function metaFor(code) {
  return Object.hasOwn(TABLE, code) ? TABLE[code] : UNKNOWN;
}

export function errorCategory(code) {
  return metaFor(code).category;
}

export function isRetryableError(code) {
  return metaFor(code).retryable;
}

function msgFor(code, details) {
  return details?.message ? `${code}: ${details.message}` : code;
}

class DomainError extends Error {
  constructor(name, code, details) {
    super(msgFor(code, details));
    this.name = name;
    this.code = code;
    this.category = errorCategory(code);
    this.retryable = isRetryableError(code);
    this.details = details;
  }
}

export class BusError extends DomainError {
  constructor(code, details) {
    super('BusError', code, details);
  }
}

export class StoreError extends DomainError {
  constructor(code, details) {
    super('StoreError', code, details);
  }
}
