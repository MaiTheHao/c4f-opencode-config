import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  moduleDirFrom,
  moduleRootFrom,
  resolveInstallRoot,
} from '../../src/shared/paths.js';

test('moduleDirFrom/moduleRootFrom resolve the module directory', () => {
  const setupUrl = new URL('../../src/setup.js', import.meta.url);
  const dir = moduleDirFrom(setupUrl.href);
  assert.match(dir, /plugins[\\/]c4f-plugin[\\/]src$/);
  assert.match(moduleRootFrom(setupUrl.href), /plugins[\\/]c4f-plugin$/);
});

test('resolveInstallRoot finds the repo root with shipped module assets', () => {
  const setupUrl = new URL('../../src/setup.js', import.meta.url);
  const root = resolveInstallRoot(setupUrl.href);
  assert.ok(existsSync(join(root, 'package.json')));
  assert.ok(existsSync(join(root, 'plugins', 'c4f-plugin', 'index.js')));

  const moduleUrl = new URL('../../src/modules/model-insights/index.js', import.meta.url);
  const moduleDir = moduleDirFrom(moduleUrl.href);
  assert.ok(existsSync(join(moduleDir, 'model_insights.json')));
  assert.ok(existsSync(join(moduleDir, 'model_insights.override.example.json')));
});
