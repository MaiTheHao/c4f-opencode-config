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
 * @property {'inherit'|'share'|'branch'} workspace
 * @property {string|null} workspacePath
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
 * @property {(memberId: string) => string|null} homeChannel
 * @property {(channel: string) => MemberRecord[]} subscribers
 * @property {(memberId: string) => void} removeMemberSubscriptions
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
 * @typedef {Object} BoardBackend
 * @property {SpaceStore} spaces
 * @property {(space: string) => RosterStore} roster
 * @property {(space: string) => ChannelStore} channels
 * @property {(space: string) => MessageLogStore} log
 * @property {(sessionID: string) => ({ space: string, member: MemberRecord } | null)} resolveSession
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
 * @property {(opts: Object) => Promise<{ mode: 'inherit'|'share'|'branch', path: string, branch: string|null, rootDir: string }>} prepare
 * @property {(opts: Object) => Promise<{ dirty: boolean, unmerged: boolean, head: string|null }>} inspect
 * @property {(opts: Object) => Promise<{ removed: boolean }>} cleanup
 */
