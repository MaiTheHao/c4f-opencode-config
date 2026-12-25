import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

export const AGENT_SUBDIRS = ['agents', 'agent'];

function dedupeDirs(dirs, platform = process.platform) {
  const seen = new Set();
  const out = [];
  for (const d of dirs) {
    if (!d) continue;
    const resolved = path.resolve(d);
    const key = platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

// Global config candidate dirs, in priority order.
export function defaultGlobalDirs({
  env = process.env,
  platform = process.platform,
  homedir = os.homedir(),
} = {}) {
  const envVars = env ?? {};
  if (envVars.OPENCODE_CONFIG_DIR) return [path.resolve(envVars.OPENCODE_CONFIG_DIR)];
  const home = typeof homedir === 'function' ? homedir() : homedir;
  const dirs = [];
  if (envVars.XDG_CONFIG_HOME) dirs.push(path.join(envVars.XDG_CONFIG_HOME, 'opencode'));
  dirs.push(path.join(home, '.config', 'opencode'));
  if (platform === 'win32') {
    // Some OpenCode builds resolve %APPDATA%\opencode on Windows.
    if (envVars.APPDATA) dirs.push(path.join(envVars.APPDATA, 'opencode'));
  } else if (platform === 'darwin') {
    dirs.push(path.join(home, 'Library', 'Application Support', 'opencode'));
  }
  return dedupeDirs(dirs, platform);
}

function parseBlockHeader(rest) {
  const trimmed = rest.replace(/[ \t]+#.*$/, '').trim();
  if (trimmed.length === 0) return null;
  const style = trimmed[0];
  if (style !== '|' && style !== '>') return null;
  const mods = trimmed.slice(1);
  if (!/^(?:[+-]?[1-9]?|[1-9]?[+-]?)$/.test(mods)) return null;
  const chomp = mods.includes('-') ? 'strip' : mods.includes('+') ? 'keep' : 'clip';
  const indentMatch = mods.match(/[1-9]/);
  const indent = indentMatch ? Number(indentMatch[0]) : null;
  return { style, chomp, indent };
}

function collectIndentedLines(lines, startIndex, explicitIndent) {
  const raw = [];
  for (let i = startIndex; i < lines.length; i++) {
    const line = lines[i];
    if (/^[ \t]*$/.test(line)) {
      raw.push('');
      continue;
    }
    const indent = line.match(/^[ \t]*/)[0].length;
    if (explicitIndent !== null) {
      if (indent < explicitIndent) break;
    } else if (indent === 0) {
      break;
    }
    raw.push(line);
  }
  return raw;
}

function dedentLines(raw, explicitIndent) {
  const nonEmpty = raw.filter((line) => line !== '');
  if (nonEmpty.length === 0) return raw.map(() => '');
  let cut = explicitIndent;
  if (cut === null) {
    cut = Math.min(...nonEmpty.map((line) => line.match(/^[ \t]*/)[0].length));
  }
  return raw.map((line) => {
    if (line === '') return '';
    return line.slice(Math.min(cut, line.length));
  });
}

function foldBlockLines(lines) {
  let out = '';
  let pendingBlank = 0;
  let started = false;
  for (const line of lines) {
    if (line === '') {
      if (started) pendingBlank += 1;
      continue;
    }
    if (!started) {
      out = line;
      started = true;
      pendingBlank = 0;
    } else if (pendingBlank > 0) {
      out += '\n'.repeat(pendingBlank) + line;
      pendingBlank = 0;
    } else {
      out += ` ${line}`;
    }
  }
  return out;
}

function joinBlockScalar(lines, style, chomp) {
  let lastNonBlank = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i] !== '') {
      lastNonBlank = i;
      break;
    }
  }
  if (lastNonBlank < 0) return '';
  const contentLines = lines.slice(0, lastNonBlank + 1);
  const trailingBlanks = lines.length - 1 - lastNonBlank;
  const base = style === '>' ? foldBlockLines(contentLines) : contentLines.join('\n');
  let suffix = '';
  if (chomp === 'strip') suffix = '';
  else if (chomp === 'keep') suffix = '\n'.repeat(1 + trailingBlanks);
  else suffix = '\n';
  return (base + suffix).trim();
}

function unquoteInline(value) {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function parseDescription(body) {
  const lines = body.split(/\r?\n/);
  let descIndex = -1;
  let rest = '';
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('description:')) {
      descIndex = i;
      rest = lines[i].slice('description:'.length);
      break;
    }
  }
  if (descIndex === -1) return null;

  const block = parseBlockHeader(rest);
  if (block) {
    const raw = collectIndentedLines(lines, descIndex + 1, block.indent);
    const dedented = dedentLines(raw, block.indent);
    return joinBlockScalar(dedented, block.style, block.chomp);
  }

  if (rest.trim().length > 0) {
    return unquoteInline(rest);
  }

  // Empty value: allow indented plain continuation lines, but stop before
  // the next top-level key so e.g. `mode:` is never consumed.
  const raw = collectIndentedLines(lines, descIndex + 1, null);
  if (raw.length === 0) return '';
  const dedented = dedentLines(raw, null);
  return foldBlockLines(dedented).trim();
}

export function parseFrontmatter(src) {
  const text = String(src).replace(/^\uFEFF/, ''); // strip UTF-8 BOM
  const m = text.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---/);
  const fm = { mode: 'all', description: '' };
  if (!m) return fm;
  const body = m[1];
  const mode = body.match(/^mode:\s*(\S+)\s*$/m);
  if (mode) fm.mode = mode[1].replace(/^['"]|['"]$/g, '').toLowerCase();
  const description = parseDescription(body);
  if (description !== null) fm.description = description;
  return fm;
}

async function isDir(p) {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function walk(dir) {
  const out = [];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walk(full));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) out.push(full);
  }
  return out;
}

function toAgentId(dir, file) {
  return path.relative(dir, file).replace(/\.md$/i, '').split(path.sep).join('/');
}

async function scanDirs(dirs, scope) {
  const rows = [];
  for (const dir of dirs) {
    if (!(await isDir(dir))) continue;
    for (const file of await walk(dir)) {
      let content;
      try {
        content = await fs.readFile(file, 'utf8');
      } catch {
        continue;
      }
      const fm = parseFrontmatter(content);
      rows.push({
        id: toAgentId(dir, file),
        mode: fm.mode,
        description: fm.description,
        scope,
        file,
      });
    }
  }
  return rows;
}

const DISCOVERY_CACHE = new Map();
const DISCOVERY_TTL_MS = 60000;
const DISCOVERY_CACHE_MAX = 8;

function cacheKey(options) {
  const opts = options && typeof options === 'object' ? options : {};
  return JSON.stringify({
    filter: opts.filter === 'all' ? 'all' : 'primary',
    projectOnly: Boolean(opts.projectOnly),
    globalOnly: Boolean(opts.globalOnly),
    platform: opts.platform ?? process.platform,
    globalDirs: opts.globalDirs ?? opts.global ?? null,
    projectDir: opts.projectDir ?? opts.cwd ?? process.cwd(),
  });
}

export function clearDiscoveryCache() {
  DISCOVERY_CACHE.clear();
}

export async function discoverAgents(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const now = typeof opts.now === 'function' ? opts.now() : Date.now();
  const key = cacheKey(opts);
  const cached = DISCOVERY_CACHE.get(key);
  if (cached && now - cached.at < (Number(opts.ttlMs) > 0 ? Number(opts.ttlMs) : DISCOVERY_TTL_MS)) {
    return cached.result;
  }

  const filter = opts.filter === 'all' ? 'all' : 'primary';
  const projectOnly = Boolean(opts.projectOnly);
  const globalOnly = Boolean(opts.globalOnly);
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const homedir = opts.homedir ?? os.homedir();

  const overrideRaw = opts.globalDirs ?? opts.global;
  let globalDirs;
  if (overrideRaw !== undefined && overrideRaw !== null) {
    const entries = Array.isArray(overrideRaw) ? overrideRaw : [overrideRaw];
    globalDirs = dedupeDirs(
      entries.map((d) => d ?? ''),
      platform,
    );
  } else {
    globalDirs = defaultGlobalDirs({ env, platform, homedir });
  }

  const projectDir = path.resolve(opts.projectDir ?? opts.cwd ?? process.cwd());

  const globalRows = projectOnly
    ? []
    : await scanDirs(
        globalDirs.flatMap((d) => AGENT_SUBDIRS.map((s) => path.join(d, s))),
        'global',
      );

  const projectAgentDirs = [];
  if (!globalOnly) {
    let dir = projectDir;
    for (;;) {
      for (const sub of AGENT_SUBDIRS) {
        const agentDir = path.join(dir, '.opencode', sub);
        if (await isDir(agentDir)) projectAgentDirs.push(agentDir);
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  const projectRows = await scanDirs(projectAgentDirs, 'project');

  const merged = new Map();
  const shadowed = [];
  for (const r of projectRows) {
    const existing = merged.get(r.id);
    if (existing && existing.scope === 'project') continue;
    if (existing && existing.scope === 'global') shadowed.push(existing);
    merged.set(r.id, r);
  }
  for (const r of globalRows) {
    if (!merged.has(r.id)) merged.set(r.id, r);
    else shadowed.push(r);
  }

  const agents = [...merged.values()]
    .filter((a) => filter === 'all' || a.mode === 'primary' || a.mode === 'all')
    .sort((a, b) => a.id.localeCompare(b.id) || a.scope.localeCompare(b.scope));

  const result = {
    platform,
    filter,
    globalDirs,
    projectDir,
    projectAgentDirs,
    agents,
    shadowed,
  };
  DISCOVERY_CACHE.delete(key);
  DISCOVERY_CACHE.set(key, { at: now, result });
  while (DISCOVERY_CACHE.size > DISCOVERY_CACHE_MAX) {
    const oldest = DISCOVERY_CACHE.keys().next().value;
    if (oldest === undefined) break;
    DISCOVERY_CACHE.delete(oldest);
  }
  return result;
}

export async function listAgents(options = {}) {
  const result = await discoverAgents(options);
  return result.agents;
}
