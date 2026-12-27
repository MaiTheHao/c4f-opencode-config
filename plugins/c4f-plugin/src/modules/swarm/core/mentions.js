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
  if (!text.includes('\\')) return text;
  let out = '';
  let chunkStart = 0;
  let i = 0;
  while (i < text.length) {
    if (text[i] === '\\' && i + 1 < text.length) {
      const next = text[i + 1];
      if (next !== '\n' && next !== '\r') {
        if (i > chunkStart) out += text.slice(chunkStart, i);
        out += '  ';
        i += 2;
        chunkStart = i;
        continue;
      }
    }
    i += 1;
  }
  if (chunkStart === 0) return text;
  if (chunkStart < text.length) out += text.slice(chunkStart);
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
function blankNonNewlines(value) {
  return value.replace(/[^\n]/g, ' ');
}

function splitInlineCode(text) {
  if (!text.includes('`')) {
    return { outside: text, code: blankNonNewlines(text) };
  }
  const outsideParts = [];
  const codeParts = [];
  let plainStart = 0;
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '`') {
      i += 1;
      continue;
    }
    if (i > plainStart) {
      const chunk = text.slice(plainStart, i);
      outsideParts.push(chunk);
      codeParts.push(blankNonNewlines(chunk));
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
      outsideParts.push(literal);
      codeParts.push(blankNonNewlines(literal));
      i = runEnd;
      plainStart = i;
      continue;
    }
    const span = text.slice(i, closeStart + runLength);
    outsideParts.push(blankNonNewlines(span));
    codeParts.push(span);
    i = closeStart + runLength;
    plainStart = i;
  }
  if (plainStart < text.length) {
    const chunk = text.slice(plainStart);
    outsideParts.push(chunk);
    codeParts.push(blankNonNewlines(chunk));
  }
  return { outside: outsideParts.join(''), code: codeParts.join('') };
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
function emptyParsed() {
  return { names: [], channels: [], all: false };
}

/**
 * Parse both outside-code and inside-code mentions in one pass.
 *
 * @param {string} text
 * @returns {{ outside: ParsedMentions, code: ParsedMentions }}
 */
export function parseAllMentions(text) {
  if (typeof text !== 'string' || text.length === 0 || !text.includes('@')) {
    return { outside: emptyParsed(), code: emptyParsed() };
  }

  const masked = maskEscapes(text);
  if (!masked.includes('@')) {
    return { outside: emptyParsed(), code: emptyParsed() };
  }
  if (!masked.includes('`') && !masked.includes('~')) {
    return { outside: scanMentions(masked), code: emptyParsed() };
  }

  const fenced = splitFencedBlocks(masked);
  const inline = splitInlineCode(fenced.outside);
  return {
    outside: scanMentions(inline.outside),
    code: mergeParsed(scanMentions(fenced.code), scanMentions(inline.code)),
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
  return parseAllMentions(text).outside;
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
  return parseAllMentions(text).code;
}
