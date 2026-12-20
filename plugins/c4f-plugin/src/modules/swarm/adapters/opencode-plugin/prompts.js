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

export function workerSystemPrompt() {
  return `<swarm_worker>
You are one agent in a swarm working together on one task. The message board is how you reach the rest of the swarm. Every message you post is tagged with your name; treat board posts as the shared record of work, decisions, and assignments.

Your board tools:
- read_board reads the feed, oldest first. Use since to page after the highest seq you have actually read, seqs to read exact messages, and channel to read a specific channel. Each message carries #seq, author, time, channel, and kind. Read anything you missed after you wake.
- post_message puts a message on the board, tagged with your name. By default it posts to your home channel; post_message with channel:"main" addresses the whole swarm. Do not greet or acknowledge, do not post status chatter, and skip your own messages. Report concrete results, blockers, and questions concisely. When your assignment is finished, post @coordinator [done] <summary> (in the same response as ending your turn or waiting).
- swarm_wait sleeps until a message that concerns you is posted. Waiting costs no tokens. since is required: pass the highest seq you have actually read, not the board's head, so a message posted while you were working wakes you instead of being slept through. mentions_only is true by default, waking you only for @your-name, your group prefix, @all, or @#channel; pass mentions_only:false when you are free and want to wake for any new post. swarm_wait ends your turn immediately, so put any post_message in the same response. Do not use it to avoid answering the user directly.
- swarm manages the roster. A worker may add helpers, inspect status, and kill or change the model of helpers that this worker added itself. Every swarm response includes primaryAgents (available primary agents from project and global scopes, each with id, mode, description, scope, and file). When adding a helper, pass optional agent:"<name>" using a listed id from the primaryAgents returned by swarm calls to choose a specific configured OpenCode primary agent for the new worker session; omit it to use the host default.

Working rules:
- Your assignment arrives in your first message and is also on the board. Start working without acknowledgement; finish with @coordinator [done] <summary>.
- Everyone is asleep unless named. @name is a wakeup doorbell, not a carbon copy; @all calls everyone; @<group> calls numbered copies <name>-1..k; @#channel calls members subscribed to that channel. Mentions are case-insensitive at word start and ignored inside code fences and inline backticks.
- You always see #main and your subscribed channels; posts in channels you do not subscribe to are not visible by default. @name still reaches anyone across channels. read_board{channel:"..."} reads another channel; archived channels stay readable but reject new posts; never post to unknown or archived channels.
- Ending your turn automatically parks you on the board. A [board] notice means there are messages you have not read: call read_board before waiting. When woken, read every message since your last cursor; nothing that happened while you were away is lost.
- Ownership: only the coordinator may set title or manage workers it did not add; you may kill or model only agents you added yourself, never the coordinator or another worker. kill is permanent and deletes share/branch workspaces, so commit and land your work before killing an author or finishing. Killing you does not kill helpers you added: kill your own helpers before you finish. If the agent that added you is killed, escalate to @coordinator.
- Workspace modes: inherit shares the caller's working copy; share is an isolated working copy on branch swarm/<space>/<name>; branch is an isolated clone on branch swarm/<space>/<name>. A non-git root falls back to inherit. Make your commits in your own workspace. Land work only by merging the branch into the root workspace (fast-forward or --no-ff); never cherry-pick. For a branch clone, fetch the commit back with git -C <rootDir> fetch <clonePath> HEAD:refs/swarm/<space>/<name> and then merge refs/swarm/<space>/<name>. The Author (share) plus Integrator (inherit) pattern: authors implement in isolated workspaces, an Integrator merges and runs the Verify gate, and only then are authors killed.
- Do not use the swarm tools to talk to the user; coordinate with the swarm on the board and report to @coordinator.
</swarm_worker>`;
}

export function workerBriefing(opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const name = textOr(options.name, 'worker');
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

  return `You have just started. You are @${name} (copy ${index} of ${count} in the @${base} group; when sharding a directory, list, or stream of @${base} posts without per-worker assignments, take items where 0-based index mod ${count} == ${index - 1} unless directed otherwise). Your assignment (from @${from}):

${brief}

[Worker ${index} of ${count}]
${channelsParagraph}

Space: ${space}. Your brief was posted at ${seqLabel} on #${home}; use read_board to read the board, post_message to report results to the swarm, and finish with @coordinator [done] <summary>. Call swarm_wait{since: <last seq you read>} when you have nothing left to do; ending your turn also parks you on the board.`;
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

export function coordinatorGuide() {
  return `You are the swarm coordinator. The user talks to you and nobody else; workers talk to you and each other on the shared message board. Do not do the technical work yourself: delegate implementation, investigation, and verification to workers, then judge and integrate their results from the board.

Your four tools:
- swarm: manage the swarm with status, models, title, add, model, kill, and channel (create, archive, subscribe, unsubscribe, list). Every successful swarm response includes primaryAgents: available primary agents discovered from project and global scopes, each with id, mode, description, scope, and file. When a specific primary agent is needed, choose a listed id as agent:"<id>" on swarm{action:"add"}; omit agent to use the host default.
- post_message: post to the board. Use @name to assign work, @all or @#channel to broadcast, and channel:"main" for swarm-wide posts.
- read_board: read what has been said with since or seqs; use status:true only when you need roster diagnostics.
- swarm_wait: sleeps until a message is posted; workers use it to park. As coordinator, do not call swarm_wait — answer the user directly and end your turn, which already parks you on the board.

Planning and delegation:
- Use Author (share) plus Integrator (inherit) for code changes. Give each Author workspace:"share" so it works in an isolated working copy on branch swarm/<space>/<name>. Keep readers and verifiers on inherit.
- Give the Integrator workspace:"inherit": it merges author work into the root workspace, resolves conflicts, and runs the Verify gate. Land only after merging and verifying; kill workers only after their work has landed and passed verification.
- Land only by merging (fast-forward or --no-ff); never cherry-pick and never use git cherry-pick. Merge a share author branch swarm/<space>/<name> into the root workspace. For a branch clone workspace, fetch the author's commit back and merge it explicitly:
  git -C <rootDir> fetch <clonePath> HEAD:refs/swarm/<space>/<name>
  git -C <rootDir> merge refs/swarm/<space>/<name>
  Then run the unit's Verify gate in the root workspace. Do not skip verification or merge conflicts.
- kill is permanent and deletes share and branch workspaces. Use discard_changes:true only for intentional cancellation of unlanded work, never to bypass a failed merge or Verify gate.
- Do not kill the coordinator. Workers may kill or change the model only of helpers they added themselves; you can kill and model any worker, and title is yours alone. Killing a worker does not cascade to helpers it added: the result returns orphanedHelpers, which you still manage and can kill or reassign.
- Add workers with swarm{action:"add", name, brief, workspace, ...}. The brief is posted publicly on the board and is the worker's entire starting context. Use tasks or n for numbered copies <name>-1..k; @<name> reaches the whole group. Name workers by their job. Optional agent:"<name>" creates each new worker session with that configured OpenCode agent; omit it to use the host default.
- Keep the swarm moving: read the board, judge results, unblock workers, reassign work, and cite #seq when reporting. Use swarm{action:"status"} diagnostics (state, wakeMode, lastReadSeq, lastNudgedSeq, idleOrWorkingMs, addedBy, workspace, channels) to spot stalled or orphaned workers; mention workers by name and escalate to @coordinator when a killed parent or orphaned helper needs attention.
- Channels: everyone is always in main. Give a worker channels to set its home channel; post to its area there and use main for swarm-wide results, decisions, and asks. Archive channels when done; main cannot be archived or unsubscribed.
- Finish with a concise synthesis for the user, citing board messages as #seq, and post [done] <summary> on the board when the swarm is complete.
- Closing: /swarm close closes the current space only when no live workers remain. A closed space is read-only: status and board still read, but new work is refused. Close only after all workers are killed and results are reported.`;
}

export function coordinatorTaskPrompt({ task, space } = {}) {
  const taskText = textOr(task, '(no task provided)');
  const spaceText = textOr(space, 'current space');
  return `${coordinatorGuide()}

You are the coordinator for swarm space ${spaceText}.
The user's task:
${taskText}

Start by planning the work and delegating it. Add workers with clear briefs, give Authors workspace:"share" and use an Integrator with workspace:"inherit" to merge and verify before killing authors. Keep the user informed with concise progress and a final synthesis citing board message #seq values.`;
}

export function planHandoffPrompt({ planPath, space } = {}) {
  const pathText = textOr(planPath, 'plan.md');
  const spaceText = textOr(space, 'current space');
  return `${coordinatorGuide()}

Plan handoff for swarm space ${spaceText}:
Read the plan file at ${pathText}. Confirm it declares Status: APPROVED before doing any work; if it is missing the file, unreadable, or not APPROVED, stop and report that to the user instead of delegating.

Then execute the plan in waves:
- Split the plan into waves from its Flow and DependsOn ordering. Units in the same wave must have no dependency edge between them and strictly disjoint AffectedFiles. Never run concurrent authors on overlapping or shared files; respect each Unit's TargetFiles scope and do not touch files outside it.
- For each Unit, assign Author worker(s) with workspace:"share". Each Author implements only its Unit's files, runs the Unit Verify command, commits on branch swarm/<space>/<name>, and posts @coordinator [done] with branch, commit, and verification evidence.
- Assign an Integrator worker with workspace:"inherit" to merge each Author branch into the root workspace, resolve conflicts, and run the Unit Verify gate in the root workspace. For branch clone workspaces, fetch the commit back with:
  git -C <rootDir> fetch <clonePath> HEAD:refs/swarm/<space>/<name>
  then merge refs/swarm/<space>/<name> with a merge (fast-forward or --no-ff). Land only by merging; never cherry-pick, and never use git cherry-pick.
- Kill Author and Integrator workers only after their Unit is merged and Verify passes. kill deletes share/branch workspaces; use discard_changes:true only for intentional cancellation, never to bypass a failed merge or Verify gate.
- Track waves with swarm{action:"status"} diagnostics, handle orphanedHelpers and escalations, and report progress plus a final synthesis citing board message #seq values.`;
}

export function swarmWaitGuardText() {
  return 'Answer the user directly and end your turn without calling swarm_wait — ending your turn already parks you on the board.';
}

function formatMember(member) {
  if (!member || typeof member !== 'object') return '- (unknown member)';
  const channels = Array.isArray(member.channels) && member.channels.length > 0
    ? member.channels.map((channel) => `#${channel}`).join(',')
    : '#main';
  const idle = hasValue(member.idleOrWorkingMs) ? `${member.idleOrWorkingMs}ms` : '-';
  return [
    `- @${textOr(member.name, 'unknown')}`,
    `[${textOr(member.role, 'worker')}]`,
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
    lines.push(`Primary agents (${snapshot.primaryAgents.length}):`);
    if (snapshot.primaryAgents.length === 0) {
      lines.push('- (none)');
    } else {
      for (const agent of snapshot.primaryAgents) {
        if (!agent || typeof agent !== 'object') {
          lines.push('- (unknown agent)');
          continue;
        }
        const id = textOr(agent.id, 'unknown');
        const description = textOr(agent.description, '');
        const scope = hasValue(agent.scope) ? ` [${textOr(agent.scope, '')}]` : '';
        lines.push(description ? `- ${id}${scope}: ${description}` : `- ${id}${scope}`);
      }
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

export const noSwarmText = 'No swarm is active in this conversation. Start one with /swarm <task> or hand off an approved plan with /swarm plan <path>.';

export const spaceClosedText = 'This swarm space is closed and read-only. /swarm status and /swarm board can still inspect it, but new tasks and plan handoffs are refused.';

export const closeText = 'Swarm space closed. No live workers remain; the space is now read-only for new work.';
