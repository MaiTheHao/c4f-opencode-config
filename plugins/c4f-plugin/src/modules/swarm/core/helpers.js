import { parseMentions } from './mentions.js';

export function resolveClock(clock, fallback = () => Date.now()) {
  if (typeof clock === 'function') return clock;
  if (clock && typeof clock.now === 'function') return () => clock.now();
  return fallback;
}

export function matchesMemberName(memberName, mentionName) {
  if (memberName === mentionName) return true;
  if (!memberName.startsWith(`${mentionName}-`)) return false;
  const suffix = memberName.slice(mentionName.length + 1);
  if (!/^\d+$/.test(suffix)) return false;
  return Number(suffix) > 0;
}

export function messageMentionsMember(message, member, membersByName = null, subscriptionChannels = null) {
  const memberName = typeof member === 'string' ? member : member?.name;
  const parsed = parseMentions(message?.text ?? '');
  if (parsed.all) return true;
  if (memberName && parsed.names.some((name) => matchesMemberName(memberName, name))) return true;
  if (subscriptionChannels
    && parsed.channels.some((channel) => subscriptionChannels.has(channel))) {
    return true;
  }
  if (memberName === 'coordinator' && membersByName) {
    const author = membersByName.get(message?.from);
    if (author && author.addedBy !== null && author.addedBy) {
      const parent = membersByName.get(author.addedBy);
      if (parent && parent.killed && parsed.names.includes(author.addedBy)) return true;
    }
  }
  return false;
}

export function channelMinSeqFor(subscriptions = []) {
  const channelMinSeq = {};
  for (const sub of subscriptions) {
    channelMinSeq[sub.channel] = sub.subscribedAtSeq;
  }
  return channelMinSeq;
}

export function normalizeSubscriptions(list) {
  const out = [];
  const seen = new Set();
  for (const sub of list ?? []) {
    if (!sub || typeof sub.channel !== 'string' || seen.has(sub.channel)) continue;
    seen.add(sub.channel);
    const threshold = Number(sub.subscribedAtSeq ?? sub.subscribed_at_seq ?? 0);
    out.push({
      channel: sub.channel,
      subscribedAtSeq: Number.isFinite(threshold) ? threshold : 0,
      isHome: Boolean(sub.isHome ?? sub.is_home),
    });
  }
  if (!seen.has('main')) {
    out.push({ channel: 'main', subscribedAtSeq: 0, isHome: false });
  }
  return out;
}

export function errorReason(err) {
  if (!err) return 'wake_failed';
  return err.message ?? String(err);
}

export function workspaceBranch(space, name) {
  return `swarm/${space}/${name}`;
}

export function toWorkspaceTarget({ space, mode, path, name, branch, rootDir }) {
  return {
    space,
    mode,
    path,
    name,
    branch: branch === undefined ? workspaceBranch(space, name) : branch,
    rootDir,
  };
}

export function truncateMessages(messages, maxBytes) {
  const list = Array.isArray(messages) ? messages : [];
  if (list.length === 0) return { messages: [], truncated: false };
  const kept = [list[0]];
  for (let i = 1; i < list.length; i += 1) {
    const candidate = [...kept, list[i]];
    const bytes = Buffer.byteLength(JSON.stringify(candidate), 'utf8');
    if (bytes <= maxBytes) {
      kept.push(list[i]);
    } else {
      return { messages: kept, truncated: true };
    }
  }
  return { messages: kept, truncated: false };
}
