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
  BRANCH: 'branch',
});

export const WORKSPACE_MODES = Object.freeze(new Set(Object.values(WORKSPACE_MODE)));
