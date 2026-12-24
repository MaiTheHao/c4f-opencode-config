import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readJsonFile,
  readJsonResult,
  writeJsonAtomic,
  writeJsonAtomicResult,
} from '../../src/shared/fs.js';

test('readJsonResult distinguishes ok, missing, invalid and error', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'c4f-fs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const okFile = join(dir, 'ok.json');
  await writeFile(okFile, JSON.stringify({ a: 1 }));
  assert.deepEqual(await readJsonResult(okFile), {
    status: 'ok',
    value: { a: 1 },
    error: undefined,
  });

  const missing = await readJsonResult(join(dir, 'missing.json'));
  assert.equal(missing.status, 'missing');
  assert.equal(missing.value, undefined);
  assert.equal(missing.error?.code, 'ENOENT');

  const invalidFile = join(dir, 'bad.json');
  await writeFile(invalidFile, '{not json');
  const invalid = await readJsonResult(invalidFile);
  assert.equal(invalid.status, 'invalid');
  assert.equal(invalid.value, undefined);
  assert.ok(invalid.error instanceof Error);

  const error = await readJsonResult(dir);
  assert.equal(error.status, 'error');
  assert.equal(error.value, undefined);
  assert.ok(error.error instanceof Error);
});

test('writeJsonAtomicResult reports success and failure without throwing', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'c4f-fs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, 'nested', 'state.json');

  const ok = await writeJsonAtomicResult(target, { version: 1 });
  assert.deepEqual(ok, { ok: true, error: undefined });
  assert.deepEqual(await readJsonResult(target), {
    status: 'ok',
    value: { version: 1 },
    error: undefined,
  });

  const blocker = join(dir, 'blocker');
  await writeFile(blocker, 'file');
  const failed = await writeJsonAtomicResult(join(blocker, 'state.json'), { x: 1 });
  assert.equal(failed.ok, false);
  assert.ok(failed.error instanceof Error);
});

test('backward-compatible readJsonFile and writeJsonAtomic aliases remain usable', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'c4f-fs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'alias', 'a.json');
  assert.equal(await writeJsonAtomic(file, { ok: true }), true);
  assert.deepEqual(await readJsonFile(file), { ok: true });
  assert.equal(await readJsonFile(join(dir, 'missing.json')), undefined);
  await mkdir(join(dir, 'deeper'), { recursive: true });
  await writeFile(file, 'bad');
  assert.equal(await readJsonFile(file), undefined);
});
