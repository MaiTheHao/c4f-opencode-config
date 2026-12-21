/**
 * Pure, stateless mention parser.
 *
 * @typedef {Object} ParsedMentions
 * @property {string[]} names - Deduped lowercase member names mentioned with `@name`.
 * @property {string[]} channels - Deduped lowercase channel names mentioned with `@#channel` (never `main`).
 * @property {boolean} all - True when `@all` appears.
 */

/**
 * Mask backslash-escaped characters so they cannot start mentions or code spans.
 * Preserves length and line boundaries (escaped newlines are left untouched).
 *
 * @param {string} text
 * @returns {string}
 */
function maskEscapes(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) {
      const next = text[i + 1];
      if (next !== '\n' && next !== '\r') {
        out += '  ';
        i += 2;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Split fenced code blocks out of the text while preserving line boundaries.
 * Returns the text outside fences and the text inside fences (fence delimiter
 * lines blanked in both).
 *
 * @param {string} text
 * @returns {{ outside: string, code: string }}
 */
function splitFencedBlocks(text) {
  const lines = text.split('\n');
  const outside = [];
  const code = [];
  /** @type {{ char: string, len: number } | null} */
  let fence = null;
  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.len) {
        fence = null;
        outside.push('');
        code.push('');
        continue;
      }
      outside.push('');
      code.push(rawLine);
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      fence = { char: open[1][0], len: open[1].length };
      outside.push('');
      code.push('');
      continue;
    }
    outside.push(rawLine);
    code.push('');
  }
  return { outside: outside.join('\n'), code: code.join('\n') };
}

/**
 * Split inline backtick code spans out of the text while preserving line boundaries.
 * Returns the text outside spans and the text inside spans.
 *
 * @param {string} text
 * @returns {{ outside: string, code: string }}
 */
function splitInlineCode(text) {
  let outside = '';
  let code = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '`') {
      const ch = text[i];
      outside += ch;
      code += ch === '\n' ? '\n' : ' ';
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
      const literal = text.slice(i, runEnd);
      outside += literal;
      code += literal.replace(/[^\n]/g, ' ');
      i = runEnd;
      continue;
    }
    const span = text.slice(i, closeStart + runLength);
    outside += span.replace(/[^\n]/g, ' ');
    code += span;
    i = closeStart + runLength;
  }
  return { outside, code };
}

/**
 * Scan already-cleaned text for mentions.
 *
 * @param {string} cleaned
 * @returns {ParsedMentions}
 */
function scanMentions(cleaned) {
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

function mergeParsed(a, b) {
  return {
    names: [...new Set([...a.names, ...b.names])],
    channels: [...new Set([...a.channels, ...b.channels])],
    all: a.all || b.all,
  };
}

/**
 * Parse mentions from post/message text.
 *
 * Ignores fenced code blocks and inline backtick spans, honors backslash escapes
 * (`\@name` and escaped backticks are literal), matches `@` only at a word
 * start, is case-insensitive, and preserves full member names (so `@dev` and
 * `@dev-1` stay distinct). `@all` sets `all`; `@#channel` ignores `main`.
 *
 * @param {string} text
 * @returns {ParsedMentions}
 */
export function parseMentions(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return { names: [], channels: [], all: false };
  }

  const masked = maskEscapes(text);
  const fenced = splitFencedBlocks(masked);
  const inline = splitInlineCode(fenced.outside);
  return scanMentions(inline.outside);
}

/**
 * Parse mentions that appear inside fenced code blocks or inline backtick spans.
 * These mentions are ignored for wake purposes; callers use this to warn authors
 * who accidentally wrapped a real mention in code formatting.
 *
 * @param {string} text
 * @returns {ParsedMentions}
 */
export function parseCodeMentions(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return { names: [], channels: [], all: false };
  }

  const masked = maskEscapes(text);
  const fenced = splitFencedBlocks(masked);
  const inline = splitInlineCode(fenced.outside);
  return mergeParsed(scanMentions(fenced.code), scanMentions(inline.code));
}
