/**
 * Port definitions for the board-backed native swarm (JSDoc only).
 *
 * These typedefs document the hexagonal boundaries between core, storage
 * adapters, workspace adapters, and the OpenCode runtime adapter. This file
 * intentionally contains no runtime code and imports nothing.
 */

/**
 * @typedef {Object} Clock
 * @property {() => number} now Returns the current time in epoch milliseconds.
 */

/**
 * @typedef {Object} SpaceRecord
 * @property {string} id
 * @property {'open'|'closed'} state
 * @property {string} [description]
 * @property {string} [title]
 * @property {number} createdAt
 * @property {number|null} [closedAt]
 * @property {number} nextSeq
 * @property {number} nextTaskNumber
 */

/**
 * @typedef {Object} SpaceStore
 * @property {(space: string, attrs?: Object) => { created: boolean, space: SpaceRecord, pruned: string[] }} create
 * @property {(space: string) => SpaceRecord} get
 * @property {() => SpaceRecord[]} list
 * @property {() => number} countOpen
 * @property {(space: string, title: string) => SpaceRecord} setTitle
 * @property {(space: string, attrs?: Object) => SpaceRecord} close
 * @property {(space: string) => void} delete
 * @property {() => string[]} pruneClosed
 * @property {(space: string) => number} allocateSeq
 * @property {(space: string) => number} allocateTaskNumber
 */

/**
 * @typedef {Object} MemberRecord
 * @property {string} name
 * @property {string} space
 * @property {string} sessionID
 * @property {string|null} [model]
 * @property {'mentions'|'anything'} wakeMode
 * @property {'waiting'|'working'|'stopped'|'killed'} state
 * @property {number|null} waitSince
 * @property {number} lastReadSeq
 * @property {number} lastNudgedSeq
 * @property {boolean} killed
 * @property {string|null} addedBy
 * @property {'inherit'|'share'} workspace
 * @property {string|null} workspacePath
 * @property {'none'|'pending'|'done'|'failed'} [cleanupState]
 * @property {string|null} [cleanupError]
 * @property {number} updatedAt
 */

/**
 * @typedef {Object} RosterStore
 * @property {(name: string) => MemberRecord | null} get
 * @property {() => MemberRecord[]} list
 * @property {(member: MemberRecord) => MemberRecord} put
 * @property {(name: string, patch: Object) => MemberRecord} update
 * @property {(name: string) => void} delete
 * @property {(sessionID: string) => MemberRecord | null} findBySession
 * @property {() => number} countLivePeers
 * @property {() => MemberRecord[]} listCleanupPending
 */

/**
 * @typedef {Object} ChannelRecord
 * @property {string} name
 * @property {string} space
 * @property {string|null} [topic]
 * @property {string|null} [createdBy]
 * @property {boolean} archived
 * @property {number} createdAt
 */

/**
 * @typedef {Object} ChannelSubscription
 * @property {string} channel
 * @property {string} memberId
 * @property {number} subscribedAtSeq
 * @property {boolean} isHome
 */

/**
 * @typedef {Object} ChannelStore
 * @property {() => ChannelRecord} ensureMain
 * @property {(channel: string, attrs?: Object) => ChannelRecord} create
 * @property {(channel: string) => ChannelRecord} get
 * @property {() => ChannelRecord[]} list
 * @property {(channel: string) => ChannelRecord} archive
 * @property {(channel: string, memberId: string, atSeq: number, opts?: { home?: boolean }) => ChannelSubscription} subscribe
 * @property {(channel: string, memberId: string) => void} unsubscribe
 * @property {(memberId: string) => ChannelSubscription[]} listForMember
 * @property {() => Array<{ member: string, memberId: string, channel: string, subscribedAtSeq: number, isHome: boolean }>} listAllSubscriptions
 * @property {(memberId: string) => string|null} homeChannel
 * @property {(channel: string) => MemberRecord[]} subscribers
 * @property {(memberId: string) => void} removeMemberSubscriptions
 * @property {(memberId: string) => Record<string, number>} getReads
 * @property {(memberId: string, channel: string) => number} getReadSeq
 * @property {(memberId: string, channel: string, seq: number, ts?: number) => { channel: string, lastReadSeq: number, updatedAt: number }} advanceRead
 * @property {(memberId: string) => void} removeMemberReads
 */

/**
 * @typedef {Object} BoardMessage
 * @property {number} seq
 * @property {string} from
 * @property {string} text
 * @property {'POST'|'BRIEF'|'CONTROL'} kind
 * @property {string} channel
 * @property {Object} [control]
 * @property {number} time
 */

/**
 * @typedef {Object} MessageLogStore
 * @property {(input: Object) => BoardMessage} append
 * @property {(after: number, limit?: number) => BoardMessage[]} readAfter
 * @property {(seqs: number[]) => BoardMessage[]} readBySeqs
 * @property {(filter: Object) => BoardMessage[]} readFiltered
 * @property {() => Record<string, number>} channelHeads
 * @property {() => number} lastSeq
 * @property {() => number} oldestSeq
 */

/**
 * @typedef {Object} DeliveryRecord
 * @property {number} id
 * @property {string} space
 * @property {number|null} seq
 * @property {string} deliveryKey
 * @property {string} memberId
 * @property {string} kind
 * @property {'pending'|'in_flight'|'delivered'|'dead'} state
 * @property {number} attempts
 * @property {number} nextAttemptAt
 * @property {number|null} lockedAt
 * @property {string|null} lockedBy
 * @property {string|null} lastError
 * @property {any} payload
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {number|null} deliveredAt
 */

/**
 * @typedef {Object} DeliveryStore
 * @property {(input: { seq?: number|null, deliveryKey?: string, memberId: string, kind?: string, payload?: any, now?: number }) => DeliveryRecord} enqueue
 * @property {(opts?: { now?: number, limit?: number, lockOwner?: string, staleLockMs?: number }) => DeliveryRecord[]} claimDue
 * @property {(idOrKey: any, opts?: { now?: number, lockOwner?: string, staleLockMs?: number }) => DeliveryRecord|null} claimOne
 * @property {(opts?: { now?: number, staleLockMs?: number }) => number} resetStaleInFlight
 * @property {(idOrKey: number | string | { id?: number, deliveryKey?: string, seq?: number, memberId?: string }, opts?: { now?: number }) => DeliveryRecord|null} markDelivered
 * @property {(idOrKey: number | string | { id?: number, deliveryKey?: string, seq?: number, memberId?: string }, opts?: { error?: any, nextAttemptAt?: number, dead?: boolean, now?: number }) => DeliveryRecord|null} recordAttemptFailure
 * @property {(opts?: { now?: number, limit?: number }) => DeliveryRecord[]} listPending
 * @property {(states: string | string[], opts?: { limit?: number }) => DeliveryRecord[]} listByState
 * @property {() => { pending: number, inFlight: number, dead: number, delivered: number, deadLetters: Array<{ seq: number|null, memberId: string, attempts: number, lastError: string|null, updatedAt: number }> }} summary
 * @property {(memberId: string) => number} clearForMember
 */

/**
 * @typedef {Object} TaskRecord
 * @property {string} space
 * @property {string} id
 * @property {number} number
 * @property {string} title
 * @property {string} description
 * @property {'draft'|'pending'|'ready'|'in_progress'|'review'|'completed'|'failed'|'cancelled'} status
 * @property {'low'|'normal'|'high'|'critical'} priority
 * @property {string[]} labels
 * @property {string} acceptanceCriteria
 * @property {string[]} dependsOn
 * @property {string|null} owner
 * @property {string|null} createdBy
 * @property {string|null} acceptedBy
 * @property {number|null} acceptedAt
 * @property {number|null} claimedAt
 * @property {number|null} completedAt
 * @property {string|null} branch
 * @property {string|null} commitSha
 * @property {any} result
 * @property {number} version
 * @property {'local'|'github'} source
 * @property {string|null} externalRef
 * @property {number} attemptCount
 * @property {string|null} lastError
 * @property {string|null} blockedReason
 * @property {Object} metadata
 * @property {number} createdAt
 * @property {number} updatedAt
 */

/**
 * @typedef {Object} TaskEventRecord
 * @property {number} id
 * @property {string} taskId
 * @property {string} eventType
 * @property {string|null} actor
 * @property {'user'|'ui'|'owner'|'peer'|'ci'|'system'} actorType
 * @property {any} payload
 * @property {number} createdAt
 */

/**
 * @typedef {Object} TaskStore
 * @property {(input: Object) => TaskRecord} create
 * @property {(id: string, opts?: { actor?: string|null, actorType?: string, now?: number }) => TaskRecord} accept
 * @property {(id: string, opts: { member: string, actorType?: string, now?: number }) => TaskRecord} claim
 * @property {(id: string, opts?: { actor?: string|null, actorType?: string, isOwner?: boolean, result?: any, branch?: string|null, commitSha?: string|null, status?: string, expectedVersion?: number, now?: number }) => { task: TaskRecord, unblocked: TaskRecord[] }} complete
 * @property {(id: string, opts?: { actor?: string|null, actorType?: string, result?: any, commitSha?: string|null, now?: number }) => { task: TaskRecord, unblocked: TaskRecord[] }} approve
 * @property {(id: string, opts?: { actor?: string|null, actorType?: string, reason?: string, reopenTo?: 'ready'|'in_progress', now?: number }) => TaskRecord} reject
 * @property {(id: string, opts?: { actor?: string|null, actorType?: string, isOwner?: boolean, error?: any, reopen?: boolean, now?: number }) => { task: TaskRecord, blocked: string[] }} fail
 * @property {(id: string, opts?: { actor?: string|null, actorType?: string, isOwner?: boolean, reason?: string|null, now?: number }) => TaskRecord} release
 * @property {(memberName: string, opts?: { actor?: string|null, actorType?: string, reason?: string, now?: number }) => string[]} releaseByOwner
 * @property {(id: string, opts?: { actor?: string|null, actorType?: string, reason?: string, now?: number }) => { task: TaskRecord, blocked: string[] }} cancel
 * @property {(id: string) => TaskRecord|null} get
 * @property {(opts?: { status?: string|string[], owner?: string, label?: string, limit?: number, includeDetails?: boolean }) => TaskRecord[]} list
 * @property {(id: string, opts?: { limit?: number }) => TaskEventRecord[]} events
 * @property {() => { total: number, draft: number, pending: number, ready: number, inProgress: number, review: number, completed: number, failed: number, cancelled: number }} summary
 */

/**
 * @typedef {Object} BoardBackend
 * @property {SpaceStore} spaces
 * @property {(space: string) => RosterStore} roster
 * @property {(space: string) => ChannelStore} channels
 * @property {(space: string) => MessageLogStore} log
 * @property {(space: string) => DeliveryStore} deliveries
 * @property {(space: string) => TaskStore} tasks
 * @property {(sessionID: string) => ({ space: string, member: MemberRecord } | null)} resolveSession
 * @property {() => boolean} checkExternalChanges
 * @property {<T>(fn: () => T) => T} transaction Runs `fn` synchronously in one transaction; rethrows domain errors unchanged.
 * @property {() => Object} meta
 * @property {() => void} close
 */

/**
 * @typedef {Object} PeerRuntimePort
 * @property {(opts: Object) => Promise<{ sessionID: string, workspacePath: string }>} createPeerSession
 * @property {(opts: Object) => Promise<void>} briefPeer
 * @property {(opts: Object) => Promise<void>} wakeMember
 * @property {(opts: Object) => Promise<void>} sendPrompt
 * @property {(sessionID: string) => Promise<void>} interruptTurn
 * @property {(model: string | Object) => Promise<{ id: string, providerID: string } | undefined>} resolveModel
 * @property {(opts: { sessionID: string, model: string | Object }) => Promise<void>} switchModel
 * @property {() => Promise<Array<Object>>} listModels
 * @property {(opts?: Object) => Promise<Array<Object>>} listAgents
 * @property {(opts?: Object) => Promise<Array<Object>>} listPrimaryAgents
 * @property {() => Array<Object>} peekPrimaryAgents
 * @property {(requested: string) => Promise<string>} resolveAgentId
 */

/**
 * @typedef {Object} WorkspacePort
 * @property {(opts: Object) => Promise<{ mode: 'inherit'|'share', path: string, branch: string|null, rootDir: string }>} prepare
 * @property {(opts: Object) => Promise<{ dirty: boolean, unmerged: boolean, head: string|null }>} inspect
 * @property {(opts: Object) => Promise<{ dirty: boolean, unmerged: boolean, head: string|null, aheadCount: number, changedFiles: string[], diffStat: string, mergeable: boolean|null, conflictFiles: string[] }>} inspectDetailed
 * @property {(opts: Object) => Promise<{ removed: boolean }>} cleanup
 */

export {};
