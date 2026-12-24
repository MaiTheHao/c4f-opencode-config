import { isLeafAgent, agentIdOf } from './agents.js';

function errorMessage(error) {
  if (!error) return '';
  if (typeof error === 'string') return error;
  return typeof error.message === 'string' ? error.message : String(error);
}

/** Extract a non-empty session id from a hook event. */
export function extractSessionId(event) {
  try {
    if (!event || typeof event !== 'object') return undefined;
    if (typeof event.sessionID === 'string' && event.sessionID.length > 0) return event.sessionID;
    const nested = event.session?.id;
    if (typeof nested === 'string' && nested.length > 0) return nested;
    return undefined;
  } catch {
    return undefined;
  }
}

/** Extract the agent id from a hook event. */
export function extractAgentId(event) {
  try {
    if (!event || typeof event !== 'object') return undefined;
    return agentIdOf(event.agent);
  } catch {
    return undefined;
  }
}

/**
 * Append a part to `event.system` unless an existing part already includes
 * `marker`. Returns true only when a part was appended.
 */
export function appendSystemPartOnce(event, options = {}) {
  if (!event || typeof event !== 'object' || !Array.isArray(event.system)) return false;
  const opts = options && typeof options === 'object' ? options : {};
  const { marker, part } = opts;
  if (part === undefined || part === null) return false;

  if (typeof marker === 'string' && marker.length > 0) {
    const present = event.system.some((existing) => {
      if (!existing) return false;
      if (typeof existing === 'string') return existing.includes(marker);
      return typeof existing.text === 'string' && existing.text.includes(marker);
    });
    if (present) return false;
  }

  const normalized = typeof part === 'string' ? { type: 'text', text: part } : part;
  if (!normalized || typeof normalized !== 'object') return false;
  event.system.push(normalized);
  return true;
}

function toolsObjectOf(event) {
  if (!event || typeof event !== 'object') return undefined;
  const tools = event.tools;
  if (tools instanceof Map) return tools;
  if (tools && typeof tools === 'object' && !Array.isArray(tools)) return tools;
  return undefined;
}

/**
 * Create the plugin's single context pipeline.
 *
 * Only `register()` calls `ctx.session.hook('context', handler)`. Modules add
 * contributors and tool policies at run time; the pipeline executes
 * contributors sequentially in ascending `slot` order (registration order for
 * ties) and then applies tool policies in ascending `priority` order.
 */
export function createContextPipeline(ctx, deps = {}) {
  const diagnostics = deps?.diagnostics;
  const contributors = [];
  const toolPolicies = [];
  let contributorSeq = 0;
  let policySeq = 0;
  let membershipProbe = () => false;
  let registeredHandle = null;
  let disposed = false;
  let toolsUnavailableRecorded = false;

  const record = (entry) => {
    try {
      diagnostics?.record?.(entry);
    } catch {
      // Diagnostics must never affect hook execution.
    }
  };

  function isMember(sessionID) {
    if (typeof sessionID !== 'string' || sessionID.length === 0) return false;
    try {
      return Boolean(membershipProbe(sessionID));
    } catch (error) {
      record({
        module: 'context-pipeline',
        phase: 'membership',
        code: 'probe-failed',
        message: errorMessage(error),
      });
      return false;
    }
  }

  function deleteTool(event, name) {
    const tools = toolsObjectOf(event);
    if (!tools) return false;
    if (tools instanceof Map) {
      const had = tools.has(name);
      tools.delete(name);
      return had;
    }
    if (!Object.prototype.hasOwnProperty.call(tools, name)) return false;
    try {
      delete tools[name];
      return true;
    } catch {
      return false;
    }
  }

  function hasTool(event, name) {
    const tools = toolsObjectOf(event);
    if (!tools) return false;
    if (tools instanceof Map) return tools.has(name);
    return Object.prototype.hasOwnProperty.call(tools, name);
  }

  const helpers = {
    sessionIDOf: extractSessionId,
    agentOf: extractAgentId,
    isLeafAgent,
    isMember,
    appendSystemPartOnce,
    deleteTool,
    hasTool,
  };

  function addContributor(spec = {}) {
    const id = spec?.id;
    const onContext = spec?.onContext;
    if (typeof id !== 'string' || id.length === 0) {
      throw new TypeError('context contributor requires a string id');
    }
    if (typeof onContext !== 'function') {
      throw new TypeError(`context contributor "${id}" requires an onContext function`);
    }
    const rawSlot = Number(spec?.slot);
    const slot = Number.isFinite(rawSlot) ? rawSlot : 100;
    const seq = contributorSeq;
    contributorSeq += 1;
    const entry = { id, slot, onContext, seq, disposed: false };
    contributors.push(entry);
    let disposePromise;
    const handle = {
      id,
      slot,
      dispose() {
        if (disposePromise) return disposePromise;
        entry.disposed = true;
        disposePromise = (async () => {
          const index = contributors.indexOf(entry);
          if (index !== -1) contributors.splice(index, 1);
        })();
        return disposePromise;
      },
    };
    return handle;
  }

  function addToolPolicy(spec = {}) {
    const id = spec?.id;
    const apply = spec?.apply;
    if (typeof id !== 'string' || id.length === 0) {
      throw new TypeError('tool policy requires a string id');
    }
    if (typeof apply !== 'function') {
      throw new TypeError(`tool policy "${id}" requires an apply function`);
    }
    const rawPriority = Number(spec?.priority);
    const priority = Number.isFinite(rawPriority) ? rawPriority : 100;
    const seq = policySeq;
    policySeq += 1;
    const entry = { id, priority, apply, seq, disposed: false };
    toolPolicies.push(entry);
    let disposePromise;
    const handle = {
      id,
      priority,
      dispose() {
        if (disposePromise) return disposePromise;
        entry.disposed = true;
        disposePromise = (async () => {
          const index = toolPolicies.indexOf(entry);
          if (index !== -1) toolPolicies.splice(index, 1);
        })();
        return disposePromise;
      },
    };
    return handle;
  }

  function setMembershipProbe(probe) {
    if (probe === undefined || probe === null) {
      membershipProbe = () => false;
      return pipeline;
    }
    if (typeof probe !== 'function') {
      throw new TypeError('membership probe must be a function');
    }
    membershipProbe = probe;
    return pipeline;
  }

  async function handler(event) {
    if (disposed) return;

    const sortedContributors = [...contributors].sort(
      (a, b) => (a.slot - b.slot) || (a.seq - b.seq),
    );
    for (const contributor of sortedContributors) {
      if (contributor.disposed) continue;
      try {
        await contributor.onContext(event, helpers);
      } catch (error) {
        record({
          module: contributor.id,
          phase: 'context',
          code: 'contributor-failed',
          message: errorMessage(error),
        });
      }
    }

    const policies = [...toolPolicies]
      .filter((policy) => !policy.disposed)
      .sort((a, b) => (a.priority - b.priority) || (a.seq - b.seq));
    if (policies.length === 0) return;

    if (!toolsObjectOf(event)) {
      if (!toolsUnavailableRecorded) {
        toolsUnavailableRecorded = true;
        record({
          module: policies[0].id,
          phase: 'tool-policy',
          code: 'tools-unavailable',
          message: 'event.tools is missing or not an object; tool policies skipped',
        });
      }
      return;
    }

    for (const policy of policies) {
      if (policy.disposed) continue;
      try {
        await policy.apply(event, helpers);
      } catch (error) {
        record({
          module: policy.id,
          phase: 'tool-policy',
          code: 'policy-failed',
          message: errorMessage(error),
        });
      }
    }
  }

  function register() {
    if (registeredHandle) return registeredHandle;

    const session = ctx?.session;
    const hook = session && typeof session.hook === 'function' ? session.hook : null;
    if (!hook) {
      record({
        module: 'context-pipeline',
        phase: 'register',
        code: 'hook-unavailable',
        message: 'ctx.session.hook is unavailable; context pipeline is inactive',
      });
      registeredHandle = {
        id: 'context-pipeline',
        async dispose() {
          disposed = true;
        },
      };
      return registeredHandle;
    }

    let registration;
    try {
      registration = hook.call(session, 'context', handler);
    } catch (error) {
      record({
        module: 'context-pipeline',
        phase: 'register',
        code: 'hook-register-failed',
        message: errorMessage(error),
      });
      registeredHandle = {
        id: 'context-pipeline',
        async dispose() {
          disposed = true;
        },
      };
      return registeredHandle;
    }

    let hookDisposed = false;
    let disposePromise;
    const handle = {
      id: 'context-pipeline',
      dispose() {
        if (disposePromise) return disposePromise;
        disposed = true;
        disposePromise = (async () => {
          try {
            const target = await Promise.resolve(registration);
            if (!target) return;
            if (typeof target === 'function') await target();
            else if (typeof target.dispose === 'function') await target.dispose();
            else if (typeof target.close === 'function') await target.close();
          } catch (error) {
            record({
              module: 'context-pipeline',
              phase: 'register',
              code: 'hook-register-failed',
              message: errorMessage(error),
            });
          } finally {
            hookDisposed = true;
            contributors.length = 0;
            toolPolicies.length = 0;
          }
        })();
        return disposePromise;
      },
      get isDisposed() {
        return hookDisposed;
      },
    };

    // Registration promise rejections are recorded without unhandled rejections.
    Promise.resolve(registration).catch((error) => {
      record({
        module: 'context-pipeline',
        phase: 'register',
        code: 'hook-register-failed',
        message: errorMessage(error),
      });
    });

    registeredHandle = handle;
    return registeredHandle;
  }

  const pipeline = {
    addContributor,
    addToolPolicy,
    setToolPolicy: addToolPolicy,
    setMembershipProbe,
    isMember,
    helpers,
    register,
    async dispose() {
      disposed = true;
      contributors.length = 0;
      toolPolicies.length = 0;
      await registeredHandle?.dispose?.();
    },
  };

  return pipeline;
}
