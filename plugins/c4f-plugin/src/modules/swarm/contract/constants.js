export const SPACE_STATE = Object.freeze({
  OPEN: 'open',
  CLOSED: 'closed',
});

export const MEMBER_STATE = Object.freeze({
  WORKING: 'working',
  WAITING: 'waiting',
  STOPPED: 'stopped',
  KILLED: 'killed',
});

export const MESSAGE_KIND = Object.freeze({
  POST: 'POST',
  BRIEF: 'BRIEF',
  CONTROL: 'CONTROL',
});

export const MESSAGE_KINDS = Object.freeze(new Set(Object.values(MESSAGE_KIND)));

export const WORKSPACE_MODE = Object.freeze({
  INHERIT: 'inherit',
  SHARE: 'share',
});

export const WORKSPACE_MODES = Object.freeze(new Set(Object.values(WORKSPACE_MODE)));

export const DELIVERY_STATE = Object.freeze({
  PENDING: 'pending',
  IN_FLIGHT: 'in_flight',
  DELIVERED: 'delivered',
  DEAD: 'dead',
});

export const CLEANUP_STATE = Object.freeze({
  NONE: 'none',
  PENDING: 'pending',
  DONE: 'done',
  FAILED: 'failed',
});

export const ACTOR_TYPE = Object.freeze({
  USER: 'user',
  UI: 'ui',
  OWNER: 'owner',
  PEER: 'peer',
  CI: 'ci',
  SYSTEM: 'system',
});

export const TASK_STATE = Object.freeze({
  DRAFT: 'draft',
  PENDING: 'pending',
  READY: 'ready',
  IN_PROGRESS: 'in_progress',
  REVIEW: 'review',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
});

export const TASK_STATES = Object.freeze(new Set(Object.values(TASK_STATE)));

export const TASK_PRIORITY = Object.freeze({
  LOW: 'low',
  NORMAL: 'normal',
  HIGH: 'high',
  CRITICAL: 'critical',
});

export const TASK_PRIORITIES = Object.freeze(new Set(Object.values(TASK_PRIORITY)));
