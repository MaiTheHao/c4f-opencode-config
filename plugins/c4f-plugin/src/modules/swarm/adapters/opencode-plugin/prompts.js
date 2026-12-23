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

const CORE = `<swarm>
You are a member of a swarm sharing one board. Board posts are the shared record of work, decisions, and assignments; every post is tagged with your name. @coordinator is the owner.

Mentions & channels:
- Everyone sleeps unless named. @name wakes one member; @<group> wakes <group>-1..k; @#channel wakes its subscribers; @all wakes everyone. Mentions inside code are ignored — write @name outside backticks/code fences to wake.
- You see #main and your subscribed channels. read_board{channel} reads others. Never post to unknown or archived channels.

Posting:
- Post concrete results, blockers, questions. No greetings, acks, or status chatter.
- A [board] notice means unread messages: read_board before anything else.`;

export const SWARM_TOOL_REFERENCE = `Swarm tools:
swarm{action}: roster and channels. Actions: status, models, title, add, kill, model, channel (op: create|archive|subscribe|unsubscribe|list).
- Every member is a peer with the same tools; the owner (member coordinator) anchors lifecycle and a parent manages its direct children. Any live peer may add and send @all; only the owner may set title, close, or archive any channel.
- kill is permanent; only the owner may kill non-owner peers, and a parent may kill direct children; never kill yourself or the owner. Do not kill peers by default after they finish; keep them parked so they can resume; kill only when the user explicitly requests cleanup or close.
- title: short swarm title (owner only).
- add{name, brief, ...}: posts the brief publicly on the board; the brief is the new peer's entire starting context. name is the roster name, or base name with n/tasks: n identical copies <name>-1..<name>-<n>; tasks are per-peer task slices for <name>-1..<name>-<len(tasks)>, each combined with the shared brief.
  - model: provider/id or provider/id#variant (id alone is also accepted); omit on add to use the host default model. variant: optional non-empty model variant for add or model (may also use provider/id#variant); requires model on add; rejected for other actions.
  - agent: swarm/<id> definition or native OpenCode primary/all agent id (for example slaves/builder); omit to use the host default. Responses include primaryAgents: primary/all agents with source native or swarm (id, name, mode, description, source); use a listed id as agent on add, or omit agent for the host default.
  - workspace: inherit|share|branch. inherit shares the caller workspace; share is an isolated working copy on branch swarm/<space>/<name>; branch is an isolated clone on branch swarm/<space>/<name>; a non-git root falls back to inherit. Adds with share/branch return workspace landing instructions in workspaceLanding; kill deletes share/branch workspaces. Make commits in your own workspace; land work only by merging the branch into the root workspace (fast-forward or --no-ff).
  - channels: channels for an added peer (everyone is always in main); the first entry is the home channel; channels must exist; default main for owner adds, caller channels for peer adds.
- kill{name, discard_changes?}: pass discard_changes:true only to intentionally cancel unlanded share/branch work by discarding dirty or unmerged changes instead of refusing with WORKSPACE_DIRTY.
- model{name, model, variant?, all?}: all operates on all live peers the caller may manage (owner: all non-owner peers; peer: self plus descendants).
- channel{op, name?, channel?, topic?}: op create|archive|subscribe|unsubscribe|list. name is the member for subscribe/unsubscribe (default: you). Channel names are lowercase, start with a letter, up to 24 of a-z, 0-9, -; not main, all, here. topic is for channel create.
post_message{text, channel?}: post to the board; every peer can read it; messages are tagged with your agent id. Default: your home channel; channel:"main" addresses everyone. Use @name, @group, @#channel, or @all to wake peers. Posting to a channel does not subscribe you to it.
read_board{since?, seqs?, limit?, status?, channel?}: read messages oldest first; each has #seq, author, time, channel, kind. Use since to page messages after that seq, seqs for exact messages (ignoring since and limit); without since you get the most recent (limit default 20). status includes the roster snapshot; channel reads a specific channel (including archived) or "*" for every channel (default: subscribed channels plus main).
swarm_wait{since, mentions_only?}: sleep until another member posts; waiting costs no tokens and wakes you as soon as a message that concerns you arrives. Ends your turn immediately; put any post_message in the same response. since is required: the highest seq you actually read (not the board head), so a message posted while you work wakes you; zero waits for the whole board. mentions_only (default true) wakes only for @you/@group/@all/@#channel; set false to wake for anything posted in your channels.`;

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

${SWARM_TOOL_REFERENCE}

${OWNER}

${RULES_OWNER}`;

const PEER_PROMPT = `${CORE}

${SWARM_TOOL_REFERENCE}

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

${SWARM_TOOL_REFERENCE}

The user's task:
${taskText}

Use the swarm tools to coordinate peers and inspect the board. Keep the user informed with concise progress and a final synthesis citing board message #seq values.`;
}

function escapeTableCell(value) {
  return String(value).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
}

function markdownText(value, fallback = '—') {
  return escapeTableCell(hasValue(value) ? value : fallback);
}

function inlineCode(value, fallback = '—') {
  if (!hasValue(value)) return fallback;
  const text = escapeTableCell(value).replace(/`/g, '\\`');
  return `\`${text}\``;
}

function progressBar(lastReadSeq, headSeq) {
  const total = Number.isFinite(Number(headSeq)) && Number(headSeq) > 0
    ? Math.floor(Number(headSeq))
    : 0;
  const read = Number.isFinite(Number(lastReadSeq)) && Number(lastReadSeq) > 0
    ? Math.floor(Number(lastReadSeq))
    : 0;
  const ratio = total > 0 ? Math.min(1, read / total) : 0;
  const filled = Math.round(ratio * 20);
  return `[${'#'.repeat(filled)}${'-'.repeat(20 - filled)}] ${read}/${total}`;
}

function formatDuration(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value < 0) return '—';
  const totalSeconds = Math.floor(value / 1000);
  if (totalSeconds < 1) return `${Math.max(0, Math.floor(value))}ms`;
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function formatMemberRow(member, headSeq) {
  if (!member || typeof member !== 'object') {
    return '| _(unknown)_ | — | — | — | — | — | — | — | — |';
  }
  const owner = member.addedBy === null;
  const rawName = textOr(member.name, 'unknown');
  const name = `\`@${escapeTableCell(rawName).replace(/`/g, '\\`')}\``;
  const rawState = member.killed === true || member.state === 'killed'
    ? 'killed'
    : textOr(member.state, 'unknown');
  const state = escapeTableCell(rawState);
  const model = inlineCode(member.model);
  const wake = markdownText(member.wakeMode);
  const read = inlineCode(progressBar(member.lastReadSeq, headSeq));
  const nudged = `\`#${Number(member.lastNudgedSeq) || 0}\``;
  const active = rawState === 'working' || rawState === 'waiting';
  const idle = active ? formatDuration(member.idleOrWorkingMs) : '—';
  const workspace = markdownText(member.workspace);
  const channels = Array.isArray(member.channels) && member.channels.length > 0
    ? member.channels.map((channel) => `#${channel}`).join(', ')
    : '#main';
  return `| ${name} _(${owner ? 'owner' : 'peer'})_ | ${state} | ${model} | ${wake} | ${read} | ${nudged} | ${idle} | ${workspace} | ${escapeTableCell(channels)} |`;
}

export function statusText(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') {
    return 'Swarm status: no swarm space available.';
  }
  const space = snapshot.space && typeof snapshot.space === 'object' ? snapshot.space : {};
  const members = Array.isArray(snapshot.members) ? snapshot.members : [];
  const headSeq = Number.isFinite(Number(snapshot.headSeq)) ? Number(snapshot.headSeq) : 0;
  const rawTitle = textOr(space.title, '(untitled)').replace(/\r?\n/g, ' ');
  const title = rawTitle.replace(/([_*`\\])/g, '\\$1');
  const lines = [
    '## Swarm status',
    '',
    `\`space ${textOr(space.id, 'unknown')}\` · **State** \`${textOr(space.state, 'unknown')}\` · **Title** _${title}_`,
    `**Members** ${members.length} · **Board head** \`#${headSeq}\``,
    '',
    '| Member | State | Model | Wake | Read | Nudged | Idle / working | Workspace | Channels |',
    '| :--- | :---: | :--- | :---: | :--- | :---: | :--- | :--- | :--- |',
  ];
  if (members.length === 0) {
    lines.push('| _(no members)_ | — | — | — | — | — | — | — | — |');
  } else {
    for (const member of members) lines.push(formatMemberRow(member, headSeq));
  }
  return lines.join('\n');
}

export const swarmUsageText = 'Usage: /swarm <task>. Use /swarm-status to inspect the swarm or /swarm-close to close it.';

export const noSwarmText = 'No swarm is active in this conversation. Start one with /swarm <task>.';

export const closeText = 'Swarm space closed. No live peers remain; the space is now read-only for new work.';
