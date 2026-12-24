import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LEAF_AGENT_IDS, isLeafAgent } from '../../src/shared/agents.js';

const AGENTS_DIR = fileURLToPath(new URL('../../../../agents/', import.meta.url));

async function listMarkdownFiles(dir) {
  const out = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...await listMarkdownFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(full);
    }
  }
  return out;
}

function isLeafDefinition(text) {
  const frontmatter = text.split('---')[1] ?? '';
  const isSubagent = /^mode:\s*subagent\s*$/m.test(frontmatter);
  const deniesSubagent = /action:\s*subagent\s*,\s*resource:\s*'[^']*'\s*,\s*effect:\s*deny/.test(frontmatter);
  return isSubagent && deniesSubagent;
}

test('LEAF_AGENT_IDS matches the 9 agent files that deny subagent dispatch', async () => {
  const files = await listMarkdownFiles(AGENTS_DIR);
  const leafFiles = [];
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    if (isLeafDefinition(text)) {
      leafFiles.push(relative(AGENTS_DIR, file).replaceAll('\\', '/').replace(/\.md$/, ''));
    }
  }
  assert.equal(leafFiles.length, 9);
  assert.deepEqual([...LEAF_AGENT_IDS].sort(), leafFiles.sort());
  assert.equal(LEAF_AGENT_IDS.size, 9);
});

test('isLeafAgent accepts string ids and {id|name} objects', () => {
  for (const id of LEAF_AGENT_IDS) {
    assert.equal(isLeafAgent(id), true);
    assert.equal(isLeafAgent({ id }), true);
    assert.equal(isLeafAgent({ name: id }), true);
  }
  assert.equal(isLeafAgent('slaves/builder'), false);
  assert.equal(isLeafAgent('research'), false);
  assert.equal(isLeafAgent(undefined), false);
  assert.equal(isLeafAgent(null), false);
  assert.equal(isLeafAgent(42), false);
});
