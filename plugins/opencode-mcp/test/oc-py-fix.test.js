import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SYNC_PY = fileURLToPath(new URL('../../../cross-harness/sync.py', import.meta.url));
const SKILL_MD = fileURLToPath(new URL('../../../cross-harness/opencode/SKILL.md', import.meta.url));

function runPython(args, options = {}) {
  const env = { ...process.env };
  if (options.clearHarnessEnv) {
    delete env.CLAUDE_CONFIG_DIR;
    delete env.CODEX_HOME;
    delete env.ANTIGRAVITY_CONFIG_DIR;
    delete env.XDG_STATE_HOME;
    delete env.OPENCODE_MCP_STATE_FILE;
    delete env.OPENCODE_MCP_URL;
    delete env.OPENCODE_MCP_TOKEN;
  }
  return spawnSync('python3', args, {
    encoding: 'utf8',
    timeout: options.timeout ?? 20000,
    input: options.input ?? '',
    env: { ...env, ...(options.env ?? {}) },
  });
}

test('sync.py compiles cleanly (py_compile)', async (t) => {
  const pycache = await mkdtemp(join(tmpdir(), 'opencode-mcp-pycache-'));
  t.after(() => rm(pycache, { recursive: true, force: true }));
  const res = runPython(['-m', 'py_compile', SYNC_PY], {
    env: { PYTHONPYCACHEPREFIX: pycache },
  });
  assert.equal(res.status, 0, `py_compile failed for ${SYNC_PY}: ${res.stderr}`);
});

test('sync.py --help exposes --print-mcp, --mcp-config, --sync-mcp, --harnesses, --all', () => {
  const res = runPython([SYNC_PY, '--help']);
  assert.equal(res.status, 0, `sync.py --help failed: ${res.stderr}`);
  assert.match(res.stdout, /--print-mcp/);
  assert.match(res.stdout, /--mcp-config/);
  assert.match(res.stdout, /--sync-mcp/);
  assert.match(res.stdout, /--harnesses/);
  assert.match(res.stdout, /--all/);
  assert.match(res.stdout, /--mcp-transport/);
});

test('sync.py --print-mcp prints harness snippets, stdio proxy, and opencode.jsonc warning', () => {
  const res = runPython([SYNC_PY, '--print-mcp']);
  assert.equal(res.status, 0, `sync.py --print-mcp failed: ${res.stderr}`);
  const out = res.stdout;
  assert.match(out, /antigravity/i);
  assert.match(out, /claude code/i);
  assert.match(out, /codex/i);
  assert.match(out, /cursor/i);
  assert.match(out, /stdio/i);
  assert.match(out, /proxy|mcp-stdio/i);
  assert.match(out, /opencode\.jsonc/i);
  assert.match(out, /never|do not|don't|must not|warning/i);
  assert.match(out, /http:\/\/127\.0\.0\.1/i);

  const alias = runPython([SYNC_PY, '--mcp-config']);
  assert.equal(alias.status, 0, `sync.py --mcp-config failed: ${alias.stderr}`);
  assert.match(alias.stdout, /cursor/i);
});

test('sync.py --sync-mcp safely merges JSON and TOML configs, preserves existing entries/comments, and is idempotent', async (t) => {
  const fakeHome = await mkdtemp(join(tmpdir(), 'opencode-sync-home-'));
  t.after(() => rm(fakeHome, { recursive: true, force: true }));

  // Pre-seed Antigravity JSON with another MCP server + symlink test
  const agRealDir = join(fakeHome, '.gemini', 'real-config');
  const agConfigDir = join(fakeHome, '.gemini', 'config');
  await mkdir(agRealDir, { recursive: true });
  await mkdir(agConfigDir, { recursive: true });
  const agRealFile = join(agRealDir, 'mcp_config.json');
  await writeFile(
    agRealFile,
    JSON.stringify({ mcpServers: { existing: { command: 'echo', args: ['hi'] } }, otherKey: true }, null, 2),
  );
  const agSymlink = join(agConfigDir, 'mcp_config.json');
  await symlink(agRealFile, agSymlink);

  // Pre-seed Claude JSON with existing settings and another MCP server
  const claudeFile = join(fakeHome, '.claude.json');
  await writeFile(
    claudeFile,
    JSON.stringify({ numStartups: 5, mcpServers: { stitch: { type: 'stdio', command: 'stitch' } } }, null, 2),
  );

  // Pre-seed Codex TOML with comments, top-level keys, and another MCP server
  const codexDir = join(fakeHome, '.codex');
  await mkdir(codexDir, { recursive: true });
  const codexFile = join(codexDir, 'config.toml');
  await writeFile(
    codexFile,
    [
      '# User codex config',
      'model = "o3"',
      '',
      '[mcp_servers.other]',
      'command = "other-mcp"',
      '',
      '[projects."/tmp/demo"]',
      'trust_level = "trusted"',
      '',
    ].join('\n'),
  );

  // First sync: creates opencode MCP entries
  const first = runPython(
    [SYNC_PY, '--sync-mcp', '--harnesses', 'antigravity,claude,codex', '--home', fakeHome],
    { clearHarnessEnv: true },
  );
  assert.equal(first.status, 0, `first --sync-mcp failed:\nstdout=${first.stdout}\nstderr=${first.stderr}`);
  assert.match(first.stdout, /CREATED/);

  // Verify Antigravity JSON preserved existing server, top-level key, AND symlink
  const agParsed = JSON.parse(await readFile(agRealFile, 'utf8'));
  assert.deepEqual(agParsed.mcpServers.existing, { command: 'echo', args: ['hi'] });
  assert.equal(agParsed.otherKey, true);
  assert.equal(agParsed.mcpServers.opencode.command, 'node');
  assert.match(agParsed.mcpServers.opencode.args[0], /mcp-stdio\.js$/);

  // Verify Claude JSON preserved numStartups and stitch server
  const claudeParsed = JSON.parse(await readFile(claudeFile, 'utf8'));
  assert.equal(claudeParsed.numStartups, 5);
  assert.deepEqual(claudeParsed.mcpServers.stitch, { type: 'stdio', command: 'stitch' });
  assert.equal(claudeParsed.mcpServers.opencode.type, 'stdio');
  assert.equal(claudeParsed.mcpServers.opencode.command, 'node');

  // Verify Codex TOML preserved comment, model, other server, and projects table
  const codexText = await readFile(codexFile, 'utf8');
  assert.match(codexText, /# User codex config/);
  assert.match(codexText, /\[mcp_servers\.other\]/);
  assert.match(codexText, /\[projects\."\/tmp\/demo"\]/);
  assert.match(codexText, /\[mcp_servers\.opencode\]/);
  assert.match(codexText, /command = "node"/);

  // Second sync: idempotent (UP-TO-DATE everywhere)
  const second = runPython(
    [SYNC_PY, '--sync-mcp', '--harnesses', 'antigravity,claude,codex', '--home', fakeHome],
    { clearHarnessEnv: true },
  );
  assert.equal(second.status, 0, `second --sync-mcp failed:\n${second.stderr}`);
  assert.match(second.stdout, /UP-TO-DATE/);
  assert.doesNotMatch(second.stdout, /CREATED|UPDATED|FAILED/);

  // Full --all sync: also mirrors SKILL.md into all 3 harnesses
  const full = runPython([SYNC_PY, '--all', '--home', fakeHome], { clearHarnessEnv: true });
  assert.equal(full.status, 0, `--all sync failed:\n${full.stderr}`);
  assert.ok(existsSync(join(fakeHome, '.gemini', 'config', 'skills', 'opencode', 'SKILL.md')));
  assert.ok(existsSync(join(fakeHome, '.claude', 'skills', 'opencode', 'SKILL.md')));
  assert.ok(existsSync(join(fakeHome, '.codex', 'skills', 'opencode', 'SKILL.md')));
});

test('sync.py refuses to write MCP config into opencode.json or opencode.jsonc (self-recursion guard)', () => {
  const script = `
import importlib.util, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("sync_mod", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
for bad in ("/tmp/opencode.json", "/tmp/opencode.jsonc"):
    try:
        mod.sync_mcp_json(Path(bad), "opencode", {"command": "node"})
    except ValueError as exc:
        assert "self-recursion" in str(exc).lower()
    else:
        raise AssertionError(f"Expected ValueError for {bad}")
print("ok")
`;
  const res = runPython(['-c', script, SYNC_PY]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /ok/);
});

test('SKILL.md is 20-30 lines and contains the key behavioral rules', async () => {
  const content = await readFile(SKILL_MD, 'utf8');
  const wc = spawnSync('wc', ['-l', SKILL_MD], { encoding: 'utf8' });
  assert.equal(wc.status, 0, wc.stderr);
  const lineCount = Number.parseInt(wc.stdout.trim().split(/\s+/)[0], 10);
  assert.ok(
    lineCount >= 20 && lineCount <= 30,
    `SKILL.md must be 20-30 lines (wc -l), got ${lineCount}`,
  );

  const lower = content.toLowerCase();
  assert.match(lower, /opencode_catalog|opencode:\/\/catalog/, 'mentions catalog discovery');
  assert.match(lower, /general/, 'mentions default general agent');
  assert.match(lower, /opencode_command/, 'mentions opencode_command');
  assert.match(lower, /swarm/, 'mentions /swarm');
  assert.match(lower, /sessionid/, 'mentions sessionID reporting/reuse');
  assert.match(lower, /opencode_session/, 'mentions opencode_session');
  assert.match(lower, /running/, 'mentions running status handling');
  assert.match(lower, /permission_required/, 'mentions permission_required');
  assert.match(lower, /approve/, 'mentions approve');
  assert.match(lower, /reject/, 'mentions reject');
  assert.match(lower, /allowall/, 'mentions allowAll safety');
  assert.match(lower, /absolute/, 'mentions explicit absolute dir');
  assert.match(lower, /failed/, 'mentions failed sessions');
  assert.match(lower, /interrupted/, 'mentions interrupted sessions');
  assert.match(lower, /delegat|opencode mcp/i, 'mentions delegation to OpenCode MCP');
  assert.match(lower, /name:\s*opencode/, 'keeps valid frontmatter name');
});
