/**
 * Agent- and user-facing prompt/notice text for the native OpenCode swarm.
 *
 * Pure functions and constants only: no OpenCode imports, no I/O, no state.
 */

import { MESSAGE_KIND } from '../../contract/constants.js';

function hasValue(value) {
  return value !== undefined && value !== null && value !== '';
}

function textOr(value, fallback) {
  return hasValue(value) ? String(value) : fallback;
}

function positiveInt(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 1) return fallback;
  return Math.floor(number);
}

function normalizeNoticeMeta(meta) {
  const source = meta && typeof meta === 'object' ? meta : {};
  const swarm = source.swarm && typeof source.swarm === 'object' ? source.swarm : source;

  const seq = hasValue(swarm.seq) ? swarm.seq : source.seq;
  const channel = hasValue(swarm.channel) ? swarm.channel : source.channel;
  const from = hasValue(swarm.from) ? swarm.from : source.from;
  const space = hasValue(swarm.space) ? swarm.space : source.space;
  const kind = hasValue(swarm.kind) ? swarm.kind : source.kind;
  const name = hasValue(swarm.name) ? swarm.name : source.name;

  return {
    seq: textOr(seq, '?'),
    channel: textOr(channel, 'main'),
    from: textOr(from, 'unknown'),
    space: textOr(space, 'unknown'),
    kind: textOr(kind, MESSAGE_KIND.POST),
    name: hasValue(name) ? String(name) : null,
  };
}

function listChannels(channels, home) {
  const out = [];
  const push = (channel) => {
    if (!hasValue(channel)) return;
    const value = String(channel);
    if (!out.includes(value)) out.push(value);
  };
  if (Array.isArray(channels)) {
    for (const channel of channels) push(channel);
  }
  push(home);
  push('main');
  return out;
}

export function availableAgentsText(agents) {
  if (!Array.isArray(agents) || agents.length === 0) return '';
  const lines = [];
  for (const agent of agents) {
    if (!agent || typeof agent !== 'object') continue;
    const id = textOr(agent.id, 'unknown');
    const mode = textOr(agent.mode, 'primary');
    const source = textOr(agent.source, 'native');
    const description = textOr(agent.description, '').replace(/\s+/g, ' ').trim();
    lines.push(description
      ? `${id} [${mode}, ${source}]: ${description}`
      : `${id} [${mode}, ${source}]`);
  }
  return lines.join('\n');
}

const CORE = `<swarm>
You are a member of a swarm sharing one board. Board posts are the shared record of work, decisions, and assignments; every post is tagged with your name. @coordinator is the owner.

Mentions & channels:
- Everyone sleeps unless named. @name wakes one member; @<group> wakes <group>-1..k; @#channel wakes its subscribers; @all wakes everyone. Mentions inside code are ignored — write @name outside backticks/code fences to wake.
- You see #main and your subscribed channels. read_board{channel} reads others. Never post to unknown or archived channels.

Posting:
- Post concrete results, blockers, questions. No greetings, acks, or status chatter.
- A [board] notice means unread messages: read_board before anything else.`;

const OWNER = `Owner:
- The user talks to you. Brief peers via swarm{action:"add"}; the brief is their entire context.
- You may kill/model/manage any non-owner peer, set title, archive channels, close the space.
- Keep [done] peers alive; kill only when the user asks to clean up. kill is permanent and deletes share/branch workspaces — land work first.
- You do not call swarm_wait. Report to the user with a synthesis citing board #seq.`;

const PEER = `Peer:
- Your assignment is your first message. Start immediately, no acknowledgement.
- You may add helpers; you may kill/model only your direct children. Never kill the owner or yourself. If your parent is gone, escalate to @coordinator.
- Commit in your own workspace.`;

const RULES_PEER = `<rules>
1. Never sleep or poll (no shell sleep, no read_board loops). End your turn or call swarm_wait; messages are delivered to you.
2. since = the highest seq you actually read, never the board head.
3. Peers: when finished, post "@<assigner> [done] <summary>" in the same response as ending your turn (assigner = who briefed you, else @coordinator).
4. Do not use swarm tools to talk to the user.
</rules>
</swarm>`;

const RULES_OWNER = `<rules>
1. Never sleep or poll (no shell sleep, no read_board loops). End your turn with your report; messages are delivered to you.
2. since = the highest seq you actually read, never the board head.
3. Do not use swarm tools to talk to the user.
</rules>
</swarm>`;

const OWNER_PROMPT = `${CORE}

${OWNER}

${RULES_OWNER}`;

const PEER_PROMPT = `${CORE}

${PEER}

${RULES_PEER}`;

export function swarmSystemPrompt({ role } = {}) {
  return role === 'owner' ? OWNER_PROMPT : PEER_PROMPT;
}

export const WORKSPACE_LANDING_TEXT = 'Workspace modes: inherit shares the caller\'s working copy; share is an isolated working copy on branch swarm/<space>/<name>; branch is an isolated clone on branch swarm/<space>/<name>. A non-git root falls back to inherit. Make your commits in your own workspace. Land work only by merging the branch into the root workspace (fast-forward or --no-ff); never cherry-pick. For a branch clone, fetch the commit back with git -C <rootDir> fetch <clonePath> HEAD:refs/swarm/<space>/<name> and then merge refs/swarm/<space>/<name>. The Author (share) plus Integrator (inherit) pattern: authors implement in isolated workspaces, an Integrator merges and runs the Verify gate; kill authors only when the user asks for cleanup.';

export const SWARM_COMPACTION_PROMPT = 'This session is a swarm member. The summary MUST preserve: space id, your member name, role (owner/peer), who assigned you, your assignment, the highest board seq you have read, open tasks and pending asks.';

export function peerBriefing(opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const name = textOr(options.name, 'peer');
  const groupInfo = options.groupInfo && typeof options.groupInfo === 'object'
    ? options.groupInfo
    : {};
  const count = positiveInt(groupInfo.count ?? options.groupCount, 1);
  let index = positiveInt(groupInfo.index ?? options.groupIndex, 1);
  if (index > count) index = count;
  const base = textOr(groupInfo.base, name);
  const from = textOr(options.from, 'coordinator');
  const brief = textOr(options.brief, '(no assignment brief provided)');
  const space = textOr(options.space, 'unknown');
  const home = textOr(
    options.channel,
    Array.isArray(options.channels) && hasValue(options.channels[0])
      ? options.channels[0]
      : 'main',
  );
  const channels = listChannels(options.channels, home);
  const channelList = channels.map((channel) => `#${channel}`).join(', ');
  const seqLabel = hasValue(options.seq) && Number.isFinite(Number(options.seq))
    ? `#${options.seq}`
    : 'the start';
  const groupClause = count > 1
    ? ` (copy ${index} of ${count} in the @${base} group; when sharding a directory, list, or stream of @${base} posts without per-peer assignments, take items where 0-based index mod ${count} == ${index - 1} unless directed otherwise)`
    : '';

  return `You have just started. You are @${name}${groupClause}. Your assignment (from @${from}):

${brief}

Channels: ${channelList}. Default post channel: #${home}; use #main only for swarm-wide results/decisions/asks.

Space: ${space}. Brief at ${seqLabel} on #${home}. Finish with @${from} [done] <summary>.`;
}

export function formatBoardNotice(meta) {
  const notice = normalizeNoticeMeta(meta);
  const to = notice.name ? ` to @${notice.name}` : '';
  return `[board] #${notice.seq} ${notice.kind} from @${notice.from} in #${notice.channel}${to}:`;
}

export function boardWakeText(opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const meta = normalizeNoticeMeta(options);
  const notice = formatBoardNotice({
    space: meta.space,
    name: meta.name,
    seq: meta.seq,
    channel: meta.channel,
    from: meta.from,
    kind: meta.kind,
  });
  const body = textOr(options.text, '(empty message)');
  return `${notice}
${body}

read_board for anything missed, then act.`;
}

export function formatHeadNotice({ headSeq, seenSeq, empty } = {}) {
  const head = hasValue(headSeq) && Number.isFinite(Number(headSeq)) ? Number(headSeq) : 0;
  const seen = hasValue(seenSeq) && Number.isFinite(Number(seenSeq)) ? Number(seenSeq) : 0;
  if (empty === true || head <= 0) {
    return '[board] nothing has been posted yet. Wait for messages rather than looping.';
  }
  return `[board] the latest message is #${head} (you have read up to #${seen}). Read anything you have missed, and wait for messages when you have nothing left to do.`;
}

export function swarmTaskPrompt({ task, space } = {}) {
  const taskText = textOr(task, '(no task provided)');
  const spaceText = textOr(space, 'current space');
  return `You are the swarm owner for space ${spaceText}. The user talks to you; every other member is a peer on the shared board.

The user's task:
${taskText}

Use the swarm tools to coordinate peers and inspect the board. Keep the user informed with concise progress and a final synthesis citing board message #seq values.`;
}

export function planRemovedText() {
  return '/swarm plan has been removed. Use /swarm <task> to start a swarm task.';
}

function formatMember(member) {
  if (!member || typeof member !== 'object') return '- (unknown member)';
  const channels = Array.isArray(member.channels) && member.channels.length > 0
    ? member.channels.map((channel) => `#${channel}`).join(',')
    : '#main';
  const idle = hasValue(member.idleOrWorkingMs) ? `${member.idleOrWorkingMs}ms` : '-';
  const owner = member.addedBy === null;
  return [
    `- @${textOr(member.name, 'unknown')}`,
    `[${owner ? 'owner' : 'peer'}]`,
    `state=${textOr(member.state, 'unknown')}`,
    `killed=${member.killed ? 'yes' : 'no'}`,
    `model=${textOr(member.model, '-')}`,
    `wakeMode=${textOr(member.wakeMode, '-')}`,
    `waitSince=${hasValue(member.waitSince) ? member.waitSince : '-'}`,
    `lastReadSeq=${textOr(member.lastReadSeq, '0')}`,
    `lastNudgedSeq=${textOr(member.lastNudgedSeq, '0')}`,
    `addedBy=${textOr(member.addedBy, '-')}`,
    `workspace=${textOr(member.workspace, '-')}`,
    `workspacePath=${textOr(member.workspacePath, '-')}`,
    `channels=${channels}`,
    `updatedAt=${textOr(member.updatedAt, '-')}`,
    `idleOrWorkingMs=${idle}`,
  ].join(' ');
}

export function statusText(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') {
    return 'Swarm status: no swarm space available.';
  }
  const space = snapshot.space && typeof snapshot.space === 'object' ? snapshot.space : {};
  const members = Array.isArray(snapshot.members) ? snapshot.members : [];
  const lines = [
    `Swarm status for space ${textOr(space.id, 'unknown')} — ${textOr(space.title, '(untitled)')} [${textOr(space.state, 'unknown')}]`,
    `Members (${members.length}):`,
  ];
  if (members.length === 0) {
    lines.push('- (no members)');
  } else {
    for (const member of members) lines.push(formatMember(member));
  }
  if (Array.isArray(snapshot.primaryAgents)) {
    lines.push(`Available agents (${snapshot.primaryAgents.length}):`);
    const agentLines = availableAgentsText(snapshot.primaryAgents);
    if (agentLines.length === 0) {
      lines.push('- (none)');
    } else {
      for (const line of agentLines.split('\n')) lines.push(`- ${line}`);
    }
  }
  return lines.join('\n');
}

function formatBoardMessage(message) {
  if (!message || typeof message !== 'object') return '- (unknown message)';
  const kind = textOr(message.kind, MESSAGE_KIND.POST);
  const channel = textOr(message.channel, 'main');
  const from = textOr(message.from, 'unknown');
  const seq = textOr(message.seq, '?');
  const text = textOr(message.text, '');
  return `#${seq} [${kind}] #${channel} @${from}: ${text}`;
}

export function boardText(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') {
    return 'Swarm board: no board data available.';
  }
  const messages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
  const headSeq = textOr(snapshot.headSeq, '0');
  const lastReadSeq = textOr(snapshot.lastReadSeq, '0');
  const lines = [
    `Swarm board — head #${headSeq}, last read #${lastReadSeq}`,
  ];
  if (messages.length === 0) {
    lines.push('No messages on the board.');
  } else {
    for (const message of messages) lines.push(formatBoardMessage(message));
  }
  if (snapshot.truncated) {
    const nextSince = textOr(snapshot.nextSince, lastReadSeq);
    lines.push(`... truncated: read on with since=${nextSince}.`);
  }
  if (snapshot.unreadMentionWarning) {
    lines.push('Unread mentions remain after this page; read on with since before waiting.');
  }
  if (snapshot.status) {
    lines.push('');
    lines.push(statusText(snapshot.status));
  }
  return lines.join('\n');
}

export const noSwarmText = 'No swarm is active in this conversation. Start one with /swarm <task>.';

export const closeText = 'Swarm space closed. No live peers remain; the space is now read-only for new work.';
