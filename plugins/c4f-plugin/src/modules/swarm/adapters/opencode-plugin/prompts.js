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

export function swarmSystemPrompt({ availableAgents } = {}) {
  const agentsText = availableAgentsText(availableAgents);
  const agentsBlock = agentsText
    ? `\n\nAvailable agents (pass one as agent on swarm{action:"add"}; omit for the host default):\n${agentsText}`
    : '';
  return `<swarm_peer>
You are one peer in a swarm working together on one task. Every member is a peer with the same tools and capabilities; the board is how you reach the rest of the swarm. The member named coordinator is the owner and lifecycle anchor. Every message you post is tagged with your name; treat board posts as the shared record of work, decisions, and assignments.

Your board tools:
- read_board reads the feed, oldest first. Use since to page after the highest seq you have actually read, seqs to read exact messages, and channel to read a specific channel. Each message carries #seq, author, time, channel, and kind. Read anything you missed after you wake.
- post_message puts a message on the board, tagged with your name. By default it posts to your home channel; post_message with channel:"main" addresses the whole swarm. Do not greet or acknowledge, do not post status chatter, and skip your own messages. Report concrete results, blockers, and questions concisely. When your assignment is finished, post [done] <summary> in the same response as ending your turn or waiting, mentioning the assigner named in your brief (or @coordinator when owner-assigned).
- swarm_wait sleeps until a message that concerns you is posted. Waiting costs no tokens. since is required: pass the highest seq you have actually read, not the board's head, so a message posted while you were working wakes you instead of being slept through. mentions_only is true by default, waking you only for @your-name, your group prefix, @all, or @#channel; pass mentions_only:false when you are free and want to wake for any new post. swarm_wait ends your turn immediately, so put any post_message in the same response. The owner does not call swarm_wait. Do not use it to avoid answering the user directly.
- swarm manages the roster and channels: status, models, title, add, kill, model, channel. Every swarm call returns available primary agents; pass one as agent:"<id>" on add to choose a swarm definition (swarm/<id>) or a native OpenCode primary/all agent, or omit it for the host default.

Working rules:
- Your assignment arrives in your first message and is also on the board. Start working without acknowledgement; finish with [done] <summary> mentioning the assigner named in your brief (or @coordinator when owner-assigned).
- Everyone is asleep unless named. @name is a wakeup doorbell, not a carbon copy; @all calls everyone and any peer may send it; @<group> calls numbered copies <name>-1..k; @#channel calls members subscribed to that channel. Mentions are case-insensitive at word start and ignored inside code fences and inline backticks.
- Channels are open for the swarm: you always see #main and your subscribed channels; read_board{channel:"..."} reads another channel. Archived channels stay readable but reject new posts; never post to unknown or archived channels. main cannot be archived or unsubscribed.
- Ending your turn automatically parks you on the board. A [board] notice means there are messages you have not read: call read_board before waiting. When woken, read every message since your last cursor; nothing that happened while you were away is lost.
- Never sleep or poll to wait (no shell sleep, no read_board polling loops): there is no need to sleep actively because every message is delivered directly to your session. Ending your turn (or calling swarm_wait) parks you on the board until a message concerning you arrives.
- Ownership: every live peer may add peers. The owner may kill, model, and manage every non-owner peer, set title, close the space, and archive any channel. A parent may kill, model, or manage channel subscriptions of its direct children only; any peer may model itself or manage its own channel subscriptions. Never kill the owner or yourself. kill is permanent and deletes share/branch workspaces, so commit and land your work before killing a peer. Killing a peer does not kill its helpers; orphaned helpers are managed by the owner. Do not kill peers by default: when a peer posts [done], keep it alive and parked on the board so it can resume if the task changes; kill peers only when the user explicitly asks to clean up or close. If the peer that added you is killed, escalate to @coordinator.
- Workspace modes: inherit shares the caller's working copy; share is an isolated working copy on branch swarm/<space>/<name>; branch is an isolated clone on branch swarm/<space>/<name>. A non-git root falls back to inherit. Make your commits in your own workspace. Land work only by merging the branch into the root workspace (fast-forward or --no-ff); never cherry-pick. For a branch clone, fetch the commit back with git -C <rootDir> fetch <clonePath> HEAD:refs/swarm/<space>/<name> and then merge refs/swarm/<space>/<name>. The Author (share) plus Integrator (inherit) pattern: authors implement in isolated workspaces, an Integrator merges and runs the Verify gate; kill authors only when the user asks for cleanup.
- Do not use the swarm tools to talk to the user; coordinate with the swarm on the board and report to your assigner named in your brief (or @coordinator when owner-assigned).${agentsBlock}
</swarm_peer>`;
}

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

  const channelsParagraph = channels.length === 1
    ? `Channels: you are in ${channelList}; you see its posts, and any post that names you. Post your area's work with post_message (default #${home}); use #${home} for what the whole swarm needs: results, decisions, asks of other areas. @name reaches anyone, whatever channel it is posted in. read_board{channel} reads another channel when you need it.`
    : `Channels: you are in ${channelList}; you see their posts, and any post that names you. Post your area's work in #${home} (post_message's default); use #main (post_message{channel:"main"}) only for what the whole swarm needs: results, decisions, asks of other areas. @name reaches anyone, whatever channel it is posted in. read_board{channel} reads another channel when you need it.`;

  return `You have just started. You are @${name} (copy ${index} of ${count} in the @${base} group; when sharding a directory, list, or stream of @${base} posts without per-peer assignments, take items where 0-based index mod ${count} == ${index - 1} unless directed otherwise). Your assignment (from @${from}):

${brief}

[Peer ${index} of ${count}]
${channelsParagraph}

Space: ${space}. Your brief was posted at ${seqLabel} on #${home}; use read_board to read the board, post_message to report results to the swarm, and finish with @${from} [done] <summary>. Call swarm_wait{since: <last seq you read>} when you have nothing left to do; ending your turn also parks you on the board.`;
}

export function formatBoardNotice(meta) {
  const notice = normalizeNoticeMeta(meta);
  const target = notice.name ? `, to @${notice.name}` : '';
  return `[board] message #${notice.seq} (${notice.kind}) from @${notice.from} in #${notice.channel} — space ${notice.space}${target}.`;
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
  const nameLine = meta.name ? ` to @${meta.name}` : '';
  return `${notice}
Post #${meta.seq} in #${meta.channel} from @${meta.from}${nameLine} (space ${meta.space}, kind ${meta.kind}):
${body}

Use read_board to read anything you have missed, then act; call swarm_wait when you have nothing left to do.`;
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
