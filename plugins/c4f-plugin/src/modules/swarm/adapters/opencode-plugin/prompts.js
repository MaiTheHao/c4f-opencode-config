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
Swarm member on one board; posts are shared work record; tag posts with your name. @coordinator is the owner.
Everyone sleeps unless named: @name wakes one, @<group> wakes <group>-1..k, @#channel wakes subs, @all wakes everyone; mentions in code are ignored. You see #main and subscribed channels; never post to unknown/archived channels. Post concrete results, blockers, questions; no acks/status chatter. [board] means unread: read_board first.`;

export const SWARM_TOOL_REFERENCE = `Swarm tools: same all peers; owner=member coordinator; parent manages children; owner-only title/close/archive; peers may add/@all;
swarm{action}: status|models|title|add|kill|model|channel.
- add{name, brief}: brief is public, peer's entire context; base+n/tasks -> <name>-1..<name>-k; model: provider/id or provider/id#variant; omit -> host default; variant: optional non-empty model variant for add/model, requires model on add, rejected otherwise; agent: swarm/<id> or native primary/all id; returns primaryAgents; workspace: inherit|share; returns workspaceLanding.
- kill{name, discard_changes?}: permanent; owner kills non-owner peers, parent children; never self/owner; keep finished peers parked; kill only on cleanup; discard_changes:true cancels unlanded share work or WORKSPACE_DIRTY refuses.
- channel{op, name?, channel?, topic?}: create|archive|subscribe|unsubscribe|list; name=member; names a-z0-9- ≤24, not main/all/here.
post_message{text, channel?}: all read; tagged with your agent id; default home; channel:"main" reaches all; @name/@group/@#channel/@all wake; posting doesn't subscribe.
read_board{since?, seqs?, limit?, status?, channel?}: oldest first (#seq,author,time,channel,kind); since pages after seq; seqs exact; without since most recent (limit default 20); status adds roster; channel or "*" (default subscribed+main).
swarm_wait{since, mentions_only?}: sleeps until another posts; ends turn; put post_message in same response; since=highest seq read (not head); mentions_only default true (@you/@group/@all/@#channel), false=anything.
- task{task_op, task?}: create|accept|list|get|claim|complete|approve|reject|fail|release|cancel|land; owner accept/approve/reject/cancel; peers draft/claim/complete; deps unblock.
- inspect{name}: diff/mergeable.`;

const ADD_DETAILS = `Add: model{name, model, variant?, all?}: all=live peers caller manages (owner: non-owner peers; peer: self+descendants). git worktree local/agents/worktrees/<space>/<name> branch swarm/<space>/<name>, non-git -> inherit; kill deletes share workspaces; commit in own workspace; land only by merging to root (never cherry-pick). channels: main; first home.`;

const OWNER = `Owner:
- The user talks to you. Brief peers with add; brief is their entire context.
- Manage non-owner peers (kill/model), title, channels, close space.
- Keep [done] peers alive; kill only for cleanup. kill is permanent, deletes share workspaces — land work first.
- You do not call swarm_wait. Report to the user with a synthesis citing board #seq.`;

const PEER = `Peer:
- Your assignment is your first message. Start immediately, no acknowledgement.
- You may add helpers; kill/model only your direct children. Parent gone: escalate to @coordinator.
- Commit in your own workspace.`;

const RULES_PEER = `<rules>
1. Never sleep or poll (no shell sleep, no read_board loops). End your turn; messages are delivered to you.
2. since = the highest seq you actually read, never the board head.
3. Peers: finished, post "@<assigner> [done] <summary>" in the same response as ending your turn (assigner=briefer or @coordinator).
4. Do not use swarm tools to talk to the user.
</rules>
</swarm>`;

const RULES_OWNER = `<rules>
1. Never sleep or poll (no shell sleep, no read_board loops). End your turn; messages are delivered to you.
2. since = the highest seq you actually read, never the board head.
3. Do not use swarm tools to talk to the user.
</rules>
</swarm>`;

const OWNER_PROMPT = `${CORE}

${SWARM_TOOL_REFERENCE}

${ADD_DETAILS}

${OWNER}

${RULES_OWNER}`;

const PEER_PROMPT = `${CORE}

${SWARM_TOOL_REFERENCE}

${ADD_DETAILS}

${PEER}

${RULES_PEER}`;

export function swarmSystemPrompt({ role } = {}) {
  return role === 'owner' ? OWNER_PROMPT : PEER_PROMPT;
}

export const WORKSPACE_LANDING_TEXT = 'Workspace modes: inherit shares the caller\'s working copy; share is an isolated git worktree at local/agents/worktrees/<space>/<name> on branch swarm/<space>/<name>. A non-git root falls back to inherit. Make your commits in your own workspace. Land work only by merging the branch into the root workspace (fast-forward or --no-ff); never cherry-pick. The Author (share) plus Integrator (inherit) pattern: authors implement in isolated workspaces, an Integrator merges and runs the Verify gate; kill authors only when the user asks for cleanup.';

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

export const WAKE_PREVIEW_CHARS = 600;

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
  const rawBody = textOr(options.text, '(empty message)');
  const body = rawBody.length > WAKE_PREVIEW_CHARS
    ? `${rawBody.slice(0, WAKE_PREVIEW_CHARS)}… [truncated ${rawBody.length - WAKE_PREVIEW_CHARS} chars; call read_board for more]`
    : rawBody;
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

Coordinate peers with the swarm tools and keep the user informed with concise progress and a final synthesis citing board message #seq values.`;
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
  ];
  const tasks = snapshot.tasks && typeof snapshot.tasks === 'object' ? snapshot.tasks : null;
  if (tasks && Number(tasks.total) > 0) {
    const counts = [];
    const entries = [
      ['draft', 'draft'],
      ['pending', 'pending'],
      ['ready', 'ready'],
      ['inProgress', 'in_progress'],
      ['review', 'review'],
      ['completed', 'completed'],
      ['failed', 'failed'],
      ['cancelled', 'cancelled'],
    ];
    for (const [key, label] of entries) {
      const count = Number(tasks[key]) || 0;
      if (count > 0) counts.push(`${label}: ${count}`);
    }
    lines.push(`**Tasks** ${Number(tasks.total)} total (${counts.join(', ')})`);
  }
  const warnings = [];
  const deliveries = snapshot.deliveries && typeof snapshot.deliveries === 'object'
    ? snapshot.deliveries
    : null;
  if (deliveries) {
    if (Number(deliveries.dead) > 0) warnings.push(`dead deliveries: ${Number(deliveries.dead)}`);
    if (Number(deliveries.pending) > 0) warnings.push(`pending deliveries: ${Number(deliveries.pending)}`);
  }
  const stalledMembers = members.filter((member) => member && member.stalled === true);
  if (stalledMembers.length > 0) {
    warnings.push(`stalled: ${stalledMembers.map((member) => `@${textOr(member.name, 'unknown')}`).join(', ')}`);
  }
  if (warnings.length > 0) {
    lines.push(`**Warning** ${warnings.join(' · ')}`);
  }
  lines.push(
    '',
    '| Member | State | Model | Wake | Read | Nudged | Idle / working | Workspace | Channels |',
    '| :--- | :---: | :--- | :---: | :--- | :---: | :--- | :--- | :--- |',
  );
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
