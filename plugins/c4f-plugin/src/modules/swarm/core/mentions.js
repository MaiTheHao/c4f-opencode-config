/**
 * Pure, stateless mention parser.
 *
 * @typedef {Object} ParsedMentions
 * @property {string[]} names - Deduped lowercase member names mentioned with `@name`.
 * @property {string[]} channels - Deduped lowercase channel names mentioned with `@#channel` (never `main`).
 * @property {boolean} all - True when `@all` appears.
 */

/**
 * Remove fenced code blocks while preserving line boundaries.
 *
 * @param {string} text
 * @returns {string}
 */
function stripFencedBlocks(text) {
  const lines = text.split('\n');
  const out = [];
  /** @type {{ char: string, len: number } | null} */
  let fence = null;
  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.len) {
        fence = null;
      }
      out.push('');
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      fence = { char: open[1][0], len: open[1].length };
      out.push('');
      continue;
    }
    out.push(rawLine);
  }
  return out.join('\n');
}

/**
 * Remove inline backtick code spans while preserving line boundaries.
 *
 * @param {string} text
 * @returns {string}
 */
function stripInlineCode(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '`') {
      out += text[i];
      i += 1;
      continue;
    }
    let runEnd = i;
    while (runEnd < text.length && text[runEnd] === '`') runEnd += 1;
    const runLength = runEnd - i;
    let cursor = runEnd;
    let closeStart = -1;
    while (cursor < text.length) {
      if (text[cursor] === '`') {
        let end = cursor;
        while (end < text.length && text[end] === '`') end += 1;
        if (end - cursor === runLength) {
          closeStart = cursor;
          break;
        }
        cursor = end;
      } else {
        cursor += 1;
      }
    }
    if (closeStart === -1) {
      out += text.slice(i, runEnd);
      i = runEnd;
      continue;
    }
    const span = text.slice(i, closeStart + runLength);
    out += span.replace(/[^\n]/g, ' ');
    i = closeStart + runLength;
  }
  return out;
}

/**
 * Parse mentions from post/message text.
 *
 * Ignores fenced code blocks and inline backtick spans, matches `@` only at a
 * word start, is case-insensitive, and preserves full member names (so `@dev`
 * and `@dev-1` stay distinct). `@all` sets `all`; `@#channel` ignores `main`.
 *
 * @param {string} text
 * @returns {ParsedMentions}
 */
export function parseMentions(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return { names: [], channels: [], all: false };
  }

  const cleaned = stripInlineCode(stripFencedBlocks(text));
  const names = new Set();
  const channels = new Set();
  let all = false;

  const mention = /(?<![A-Za-z0-9_])@(?:#([A-Za-z][A-Za-z0-9-]*)|([A-Za-z0-9][A-Za-z0-9_-]*))/g;
  let match;
  while ((match = mention.exec(cleaned)) !== null) {
    if (match[1] !== undefined) {
      const channel = match[1].toLowerCase();
      if (channel !== 'main') channels.add(channel);
      continue;
    }
    const name = match[2].toLowerCase();
    if (name === 'all') {
      all = true;
    } else {
      names.add(name);
    }
  }

  return { names: [...names], channels: [...channels], all };
}
