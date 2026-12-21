import { COOLDOWN_KINDS, RETRYABLE_KINDS } from '../constants.js';
import { normalizeSecrets, redactSecrets, redactValue } from './redactor.js';

export function isRetryableFailure(kind) {
  return RETRYABLE_KINDS.has(kind);
}

export function shouldCooldownFailure(kind) {
  return COOLDOWN_KINDS.has(kind);
}

export function invalidRequest(message, extra = {}) {
  return new DecisionError(message, { kind: 'invalid_request', ...extra });
}

export class DecisionError extends Error {
  constructor(message, options = {}) {
    const kind = typeof options.kind === 'string' && options.kind ? options.kind : 'invalid_request';
    const knownSecrets = normalizeSecrets(options.knownSecrets);
    const rawMessage = message instanceof Error ? message.message : message;
    const safeMessage = redactSecrets(rawMessage ?? kind, knownSecrets);
    super(safeMessage, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'DecisionError';
    this.kind = kind;
    this.status = options.status;
    this.providerID = options.providerID;
    this.model = options.model;
    this.detail = options.detail !== undefined && options.detail !== null
      ? redactSecrets(String(options.detail), knownSecrets)
      : safeMessage;
    this.retryable = options.retryable !== undefined
      ? Boolean(options.retryable)
      : isRetryableFailure(kind);
    this.attempts = Array.isArray(options.attempts)
      ? redactValue(options.attempts, knownSecrets)
      : [];
    if (typeof this.stack === 'string') {
      this.stack = redactSecrets(this.stack, knownSecrets);
    }
    Object.defineProperty(this, '_knownSecrets', {
      value: knownSecrets,
      enumerable: false,
      configurable: true,
    });
  }

  toJSON() {
    const out = {
      name: this.name,
      kind: this.kind,
      status: this.status,
      providerID: this.providerID,
      model: this.model,
      message: this.message,
      detail: this.detail,
      retryable: this.retryable,
      attempts: this.attempts,
    };
    return redactValue(out, this._knownSecrets);
  }
}
