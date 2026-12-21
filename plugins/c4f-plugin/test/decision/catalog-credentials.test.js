import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { normalizeDecisionOptions } from '../../src/modules/decision/core/options.js';
import { readStoreDbCredential } from '../../src/modules/decision/credentials/sources/sqlite-store-source.js';
import {
  createCredentialResolver,
  isCredentialRejected,
} from '../../src/modules/decision/credentials/index.js';
import { createCatalogResolver } from '../../src/modules/decision/catalog/index.js';

async function tempDir(t, prefix = 'c4f-decision-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function resolveLogin(resolver, providerID) {
  return resolver.resolve(providerID);
}

test('storeDbExtractsLiveOauthOverStaticKeyAndSkipsExpired', async (t) => {
  const root = await tempDir(t);
  const dataDir = join(root, 'opencode');
  await mkdir(dataDir, { recursive: true });
  const dbPath = join(dataDir, 'opencode-stable.db');
  const now = 1_800_000_000_000;

  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE auth (id INTEGER PRIMARY KEY, integration_id TEXT, value TEXT, active INTEGER);
      CREATE TABLE kv (k TEXT, v TEXT);
    `);
    const insert = db.prepare('INSERT INTO auth (integration_id, value, active) VALUES (?, ?, ?)');
    insert.run('opencode', JSON.stringify({ type: 'key', key: 'sk-static-aaaaaaaaaaaaaaaaaaaa' }), 1);
    insert.run('opencode', JSON.stringify({
      type: 'oauth',
      access: 'oauth-expired-bbbbbbbbbbbbbbbbb',
      expires: Math.floor((now - 60_000) / 1000),
    }), 1);
    insert.run('opencode', JSON.stringify({
      type: 'oauth',
      access: 'oauth-inactive-ccccccccccccccc',
      expires: now + 3_600_000,
    }), 0);
    insert.run('opencode', JSON.stringify({
      type: 'oauth',
      access: 'oauth-live-ddddddddddddddddd',
      expires: now + 3_600_000,
    }), 1);
    insert.run('anthropic', JSON.stringify({
      type: 'oauth',
      access: 'other-provider-eeeeeeeeeeeeeeee',
      expires: now + 3_600_000,
    }), 1);
    insert.run('custom', JSON.stringify({ type: 'key', key: 'sk-custom-ffffffffffffffffff' }), 1);
    db.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').run('noise', 'x'.repeat(100));
  } finally {
    db.close();
  }

  const env = { XDG_DATA_HOME: root };
  const clock = { now: () => now };

  const opencode = await readStoreDbCredential('opencode', { env, clock });
  assert.ok(opencode);
  assert.equal(opencode.integrationID, 'opencode');
  assert.equal(opencode.key, 'oauth-live-ddddddddddddddddd');
  assert.equal(opencode.kind, 'oauth');
  assert.equal(opencode.expiresAt, now + 3_600_000);

  const custom = await readStoreDbCredential('custom', { env, clock });
  assert.equal(custom.key, 'sk-custom-ffffffffffffffffff');
  assert.equal(custom.kind, 'key');
  assert.equal(custom.integrationID, 'custom');

  assert.equal(await readStoreDbCredential('does-not-exist', { env, clock }), undefined);
  const inactiveIgnored = await readStoreDbCredential('opencode', {
    env,
    clock: { now: () => now },
  });
  assert.notEqual(inactiveIgnored.key, 'oauth-inactive-ccccccccccccccc');
});

test('credentialChainHonorsTierOrderAndOpencodeGoMapping', async (t) => {
  const root = await tempDir(t);
  const envBase = { XDG_DATA_HOME: root, HOME: root };

  // Tier 1: registry apiKey with {env:VAR} template wins over host/CLI/store/env.
  let hostCalls = 0;
  let execCalls = 0;
  let storeCalls = 0;
  const registryOptions = normalizeDecisionOptions(
    { providers: { opencode: { apiKey: '{env:MY_OPENCODE_KEY}' } } },
    { ...envBase, MY_OPENCODE_KEY: 'registry-key-1111111111111111', OPENCODE_API_KEY: 'env-open-key-zzzzzzzzzzzzzzzz' },
  );
  const registryResolver = createCredentialResolver({
    options: registryOptions,
    env: { ...envBase, MY_OPENCODE_KEY: 'registry-key-1111111111111111', OPENCODE_API_KEY: 'env-open-key-zzzzzzzzzzzzzzzz' },
    ctx: {
      integration: {
        connection: {
          active: async () => {
            hostCalls += 1;
            return { id: 'conn' };
          },
          resolve: async () => ({ key: 'host-key-never-used-xxxxxxxxxxxx' }),
        },
      },
    },
    execFileFn: async () => {
      execCalls += 1;
      return { stdout: '[]' };
    },
    readStoreDb: async () => {
      storeCalls += 1;
      return undefined;
    },
  });
  const registryCred = await resolveLogin(registryResolver, 'opencode');
  assert.equal(registryCred.key, 'registry-key-1111111111111111');
  assert.equal(registryCred.source, 'registry');
  assert.equal(registryCred.kind, 'key');
  assert.equal(hostCalls, 0);
  assert.equal(execCalls, 0);
  assert.equal(storeCalls, 0);

  // Unresolved {env:VAR} placeholder falls through to tier 2 host integration.
  const missingEnvOptions = normalizeDecisionOptions(
    { providers: { opencode: { apiKey: '{env:MISSING_VAR}' } } },
    { ...envBase, OPENCODE_API_KEY: 'env-open-key-zzzzzzzzzzzzzzzz' },
  );
  const hostResolver = createCredentialResolver({
    options: missingEnvOptions,
    env: { ...envBase, OPENCODE_API_KEY: 'env-open-key-zzzzzzzzzzzzzzzz' },
    ctx: {
      integration: {
        connection: {
          active: async (id) => ({ integrationID: id }),
          resolve: async () => ({
            type: 'oauth',
            access: 'host-oauth-key-3333333333333333',
            expires: 9_999_999_999_999,
          }),
        },
      },
    },
    execFileFn: async () => {
      execCalls += 1;
      return { stdout: '[]' };
    },
    readStoreDb: async () => undefined,
  });
  const hostCred = await resolveLogin(hostResolver, 'opencode');
  assert.equal(hostCred.key, 'host-oauth-key-3333333333333333');
  assert.equal(hostCred.source, 'host-integration');
  assert.equal(hostCred.kind, 'oauth');

  // Tier 2 subprocess: skips binary without a matching entry, tries next binary,
  // maps opencode-go onto CLI integration "opencode".
  const cliCalls = [];
  const cliEnv = { ...envBase, OPENCODE_GO_API_KEY: 'env-go-key-must-lose-zzzzzzzz' };
  const authDir = join(root, 'opencode');
  await mkdir(authDir, { recursive: true });
  await writeFile(join(authDir, 'auth.json'), JSON.stringify({
    opencode: { key: 'auth-json-opencode-must-lose-zzzzzz' },
    'opencode-go': { key: 'auth-json-go-must-lose-zzzzzzzzzzz' },
  }));
  const cliOptions = normalizeDecisionOptions({}, cliEnv);
  const cliResolver = createCredentialResolver({
    options: cliOptions,
    env: cliEnv,
    ctx: {},
    execFileFn: async (bin, args, options) => {
      cliCalls.push({ bin, args, options });
      if (bin === 'opencode') {
        return {
          stdout: JSON.stringify([
            { integrationID: 'other', active: true, value: { type: 'key', key: 'wrong-integration-key-zzzzzz' } },
          ]),
        };
      }
      if (bin === 'opencode2') {
        return {
          stdout: JSON.stringify([
            {
              integrationID: 'opencode',
              active: true,
              value: { type: 'key', key: 'cli-shared-key-5555555555555555' },
            },
          ]),
        };
      }
      throw Object.assign(new Error('not found'), { code: 'ENOENT' });
    },
    readStoreDb: async () => undefined,
  });
  const goCred = await resolveLogin(cliResolver, 'opencode-go');
  assert.equal(goCred.key, 'cli-shared-key-5555555555555555');
  assert.equal(goCred.source, 'cli-store');
  assert.equal(goCred.cliIntegration, 'opencode');
  assert.equal(cliCalls.length, 2);
  assert.deepEqual(cliCalls[0].args, ['auth', 'export']);
  assert.equal(cliCalls[0].options.shell, false);
  assert.equal(cliCalls[0].options.timeout, 15_000);

  // SQLite fallback when all subprocess binaries fail.
  const sqliteResolver = createCredentialResolver({
    options: normalizeDecisionOptions({}, envBase),
    env: envBase,
    ctx: {},
    execFileFn: async () => {
      throw Object.assign(new Error('missing binary'), { code: 'ENOENT' });
    },
    readStoreDb: async (integrationID) => {
      assert.equal(integrationID, 'opencode');
      return {
        integrationID: 'opencode',
        key: 'sqlite-key-6666666666666666',
        kind: 'key',
      };
    },
  });
  const sqliteCred = await resolveLogin(sqliteResolver, 'opencode');
  assert.equal(sqliteCred.key, 'sqlite-key-6666666666666666');
  assert.equal(sqliteCred.source, 'cli-store');

  // Tier 3 legacy auth.json: opencode-go uses auth.json["opencode-go"].
  const legacyResolver = createCredentialResolver({
    options: normalizeDecisionOptions({}, cliEnv),
    env: cliEnv,
    ctx: {},
    execFileFn: async () => ({ stdout: '[]' }),
    readStoreDb: async () => undefined,
  });
  const legacyCred = await resolveLogin(legacyResolver, 'opencode-go');
  assert.equal(legacyCred.key, 'auth-json-go-must-lose-zzzzzzzzzzz');
  assert.equal(legacyCred.source, 'auth-json');

  // Tier 4 provider-isolated env vars.
  const noFileEnv = { XDG_DATA_HOME: join(root, 'empty-xdg'), HOME: root };
  const envResolver = createCredentialResolver({
    options: normalizeDecisionOptions({
      providers: { custom: { apiKeyEnv: 'CUSTOM_PROVIDER_KEY' } },
    }, noFileEnv),
    env: {
      ...noFileEnv,
      OPENCODE_API_KEY: 'env-opencode-key-1111111111111',
      OPENCODE_GO_API_KEY: 'env-opencode-go-key-222222222222',
      OPENAI_API_KEY: 'env-openai-key-3333333333333333',
      GEMINI_API_KEY: 'env-gemini-key-4444444444444444',
      GOOGLE_API_KEY: 'env-google-key-5555555555555555',
      CUSTOM_PROVIDER_KEY: 'env-custom-key-6666666666666666',
    },
    ctx: {},
    execFileFn: async () => ({ stdout: '[]' }),
    readStoreDb: async () => undefined,
  });
  assert.equal((await envResolver.resolve('opencode')).key, 'env-opencode-key-1111111111111');
  assert.equal((await envResolver.resolve('opencode-go')).key, 'env-opencode-go-key-222222222222');
  assert.equal((await envResolver.resolve('openai')).key, 'env-openai-key-3333333333333333');
  assert.equal((await envResolver.resolve('google')).key, 'env-gemini-key-4444444444444444');
  assert.equal((await envResolver.resolve('custom')).key, 'env-custom-key-6666666666666666');
  assert.equal((await envResolver.resolve('google')).source, 'env');

  // GOOGLE_API_KEY fallback when GEMINI_API_KEY is absent.
  const googleFallbackResolver = createCredentialResolver({
    options: normalizeDecisionOptions({}, noFileEnv),
    env: { ...noFileEnv, GOOGLE_API_KEY: 'env-google-only-777777777777777' },
    ctx: {},
    execFileFn: async () => ({ stdout: '[]' }),
    readStoreDb: async () => undefined,
  });
  assert.equal(
    (await googleFallbackResolver.resolve('google')).key,
    'env-google-only-777777777777777',
  );

  // Provider isolation: OpenAI's key never answers for google or opencode.
  const isolationResolver = createCredentialResolver({
    options: normalizeDecisionOptions({}, noFileEnv),
    env: { ...noFileEnv, OPENAI_API_KEY: 'env-openai-only-888888888888888' },
    ctx: {},
    execFileFn: async () => ({ stdout: '[]' }),
    readStoreDb: async () => undefined,
  });
  assert.equal((await isolationResolver.resolve('openai')).key, 'env-openai-only-888888888888888');
  assert.equal(await isolationResolver.resolve('google'), undefined);
  assert.equal(await isolationResolver.resolve('opencode'), undefined);
});

test('credentialInvalidationAndRejectionRules', async (t) => {
  assert.equal(isCredentialRejected(401, 'anything'), true);
  assert.equal(isCredentialRejected(undefined, 'API key expired'), true);
  assert.equal(isCredentialRejected(undefined, 'token was revoked'), true);
  assert.equal(isCredentialRejected(400, 'credential is invalid'), true);
  assert.equal(isCredentialRejected(422, 'Upstream request failed: Endpoint is unavailable'), false);
  assert.equal(isCredentialRejected(422, 'Upstream request failed'), false);
  assert.equal(isCredentialRejected(429, 'rate limit exceeded'), false);
  assert.equal(isCredentialRejected(500, 'internal error'), false);

  const root = await tempDir(t);
  const env = { XDG_DATA_HOME: join(root, 'empty'), HOME: root };
  let tokenVersion = 1;
  let execCalls = 0;
  const resolver = createCredentialResolver({
    options: normalizeDecisionOptions({}, env),
    env,
    ctx: {},
    execFileFn: async () => {
      execCalls += 1;
      return {
        stdout: JSON.stringify([
          {
            integrationID: 'opencode',
            active: true,
            value: { type: 'key', key: `cli-token-version-${tokenVersion}-zzzzzzzzzzzz` },
          },
        ]),
      };
    },
    readStoreDb: async () => undefined,
  });

  const first = await resolveLogin(resolver, 'opencode-go');
  assert.equal(first.key, 'cli-token-version-1-zzzzzzzzzzzz');
  assert.equal(execCalls, 1);
  assert.equal((await resolver.resolve('opencode-go')).key, first.key);
  assert.equal(execCalls, 1, 'cached credential reused');

  tokenVersion = 2;
  resolver.invalidate('opencode-go');
  const refreshed = await resolveLogin(resolver, 'opencode-go');
  assert.equal(refreshed.key, 'cli-token-version-2-zzzzzzzzzzzz');
  assert.equal(execCalls, 2, 'invalidate cleared the CLI integration cache');

  const meta = resolver.describeSource('opencode-go');
  assert.equal(meta.configured, true);
  assert.equal(meta.source, 'cli-store');
  assert.equal(meta.kind, 'key');
  const metaKeys = Object.keys(meta).filter((key) => meta[key] !== undefined).sort();
  assert.deepEqual(metaKeys, ['configured', 'kind', 'source']);
  assert.equal(JSON.stringify(meta).includes('cli-token-version'), false);
  assert.equal(Object.hasOwn(meta, 'key'), false);
  assert.equal(Object.hasOwn(meta, 'token'), false);
  assert.deepEqual(resolver.describeSource('unknown-provider'), {
    configured: false,
    source: undefined,
    kind: undefined,
    expiresAt: undefined,
  });

  resolver.clearAll();
  await resolver.resolve('opencode-go');
  assert.equal(execCalls, 3, 'clearAll clears all cached credentials');

  // Cache fingerprints include OPENCODE_BIN so a changed env does not reuse a dead cache entry.
  const fingerprinted = { ...env, OPENCODE_BIN: 'bin-one' };
  let binCalls = 0;
  const fingerprintResolver = createCredentialResolver({
    options: normalizeDecisionOptions({}, fingerprinted),
    env: fingerprinted,
    ctx: {},
    execFileFn: async (bin) => {
      binCalls += 1;
      return {
        stdout: JSON.stringify([
          { integrationID: 'opencode', active: true, value: { type: 'key', key: `bin-token-${bin}-zzzzzzzzzzzzzz` } },
        ]),
      };
    },
    readStoreDb: async () => undefined,
  });
  assert.equal((await fingerprintResolver.resolve('opencode')).key, 'bin-token-bin-one-zzzzzzzzzzzzzz');
  fingerprinted.OPENCODE_BIN = 'bin-two';
  assert.equal((await fingerprintResolver.resolve('opencode')).key, 'bin-token-bin-two-zzzzzzzzzzzzzz');
  assert.equal(binCalls, 2);
});

test('catalogDiscoversFourSourcesAndPreservesCacheOnTransientFailure', async (t) => {
  const goBody = {
    data: [
      {
        id: 'jev-1.14',
        type: 'decision',
        name: 'Jev 1.14',
        api: { systemone: { base_url: 'https://go.example.test/v1' } },
      },
      { id: 'chat-only', type: 'chat', name: 'Chat only' },
    ],
  };
  const modelsDevBody = {
    api: 'https://trap-root.example/v1',
    providers: {
      opencode: {
        name: 'OpenCode',
        api: 'https://trap-provider.example/v1',
        models: {
          'jev-1.13-free': {
            type: 'decision',
            name: 'Jev Free',
            provider: { api: 'https://models-opencode.example/v1' },
          },
          'chat-model': {
            type: 'chat',
            name: 'Chat',
            provider: { api: 'https://trap-model.example/v1' },
          },
        },
      },
      'opencode-go': {
        name: 'OpenCode Go',
        api: 'https://trap-go-provider.example/v1',
        models: {
          'jev-1.14': {
            type: 'decision',
            name: 'Jev Go',
            provider: { api: 'https://models-go.example/v1' },
          },
        },
      },
    },
  };

  const directory = '/workspace/demo';
  let failNetwork = false;
  let goFetchCount = 0;
  let catalogFetchCount = 0;
  const fetchFn = async (url) => {
    if (url === 'https://opencode.ai/inference/go/v1/models') {
      goFetchCount += 1;
      if (failNetwork) throw new Error('ECONNRESET');
      return { ok: true, json: async () => goBody };
    }
    if (url === 'https://models.dev/catalog.json?type=decision') {
      catalogFetchCount += 1;
      if (failNetwork) throw new Error('ECONNRESET');
      return { ok: true, json: async () => modelsDevBody };
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  const storageMap = new Map();
  const storage = {
    get: async (key) => storageMap.get(key),
    set: async (key, value) => storageMap.set(key, value),
    remove: async (key) => storageMap.delete(key),
  };
  let providerListCalls = [];
  let failCatalog = false;
  const ctx = {
    location: { directory },
    storage,
    provider: {
      list: async (args) => {
        providerListCalls.push(args);
        if (failCatalog) throw new Error('provider registry unavailable');
        if (args?.location) {
          throw new Error('invalid input: unknown field location (schema validation failed)');
        }
        return {
          data: [
            {
              provider: {
                id: 'opencode',
                settings: { baseURL: 'https://trap-registry.example/v1' },
                models: [{ id: 'trap-model', type: 'decision' }],
              },
            },
            {
              provider: {
                id: 'acme',
                settings: { baseURL: 'https://acme.example.test/v1', apiKey: '{env:ACME_KEY}' },
                models: {
                  'decision-x': { type: 'decision', name: 'Decision X' },
                },
              },
            },
          ],
        };
      },
    },
    model: {
      list: async (args) => {
        assert.deepEqual(args?.types, ['decision']);
        if (failCatalog) throw new Error('model catalog unavailable');
        return {
          data: [
            { id: 'gemini-decision-1', providerID: 'google', name: 'Gemini Decision' },
            { id: 'gpt-6-luna', providerID: 'openai', name: 'GPT Luna' },
          ],
        };
      },
    },
  };

  const options = normalizeDecisionOptions(
    {
      models: ['opencode/jev-1.13-free', 'opencode-go/jev-1.14', 'openai/gpt-6-luna', 'google/gemini-decision-1'],
      providers: { acme: {} },
    },
    {},
  );
  const catalog = createCatalogResolver({ options, ctx, fetchFn });

  const [opencodeTarget, goTarget] = await Promise.all([
    catalog.targetFor('opencode/jev-1.13-free'),
    catalog.targetFor('opencode-go/jev-1.14'),
  ]);
  assert.equal(goFetchCount, 1, 'single-flight dedup for GO limits');
  assert.equal(catalogFetchCount, 1, 'single-flight dedup for models.dev');

  assert.equal(opencodeTarget.providerID, 'opencode');
  assert.equal(opencodeTarget.id, 'jev-1.13-free');
  assert.equal(opencodeTarget.canonicalRef, 'opencode/jev-1.13-free');
  assert.equal(opencodeTarget.protocol, 'systemone');
  assert.equal(opencodeTarget.endpoint, 'https://models-opencode.example/v1/systemone');
  assert.equal(opencodeTarget.endpoint.includes('trap'), false);
  assert.equal(opencodeTarget.maxContextTokens, 60_000);

  assert.equal(goTarget.providerID, 'opencode-go');
  assert.equal(goTarget.endpoint, 'https://go.example.test/v1/systemone');
  assert.equal(goTarget.protocol, 'systemone');

  const geminiTarget = await catalog.targetFor('gemini/gemini-decision-1');
  assert.equal(geminiTarget.providerID, 'google');
  assert.equal(geminiTarget.canonicalRef, 'google/gemini-decision-1');
  assert.equal(geminiTarget.protocol, 'google-decisions');
  assert.equal(
    geminiTarget.endpoint,
    'https://generativelanguage.googleapis.com/v1beta/decisions',
  );
  assert.equal(geminiTarget.maxContextTokens, 262_144);

  const openaiTarget = await catalog.targetFor('openai/gpt-6-luna');
  assert.equal(openaiTarget.protocol, 'openai-decisions');
  assert.equal(openaiTarget.endpoint, 'https://api.openai.com/v1/decisions');
  assert.equal(openaiTarget.maxContextTokens, 128_000);

  const acmeTarget = await catalog.targetFor('acme/decision-x');
  assert.equal(acmeTarget.providerID, 'acme');
  assert.equal(acmeTarget.id, 'decision-x');
  assert.equal(acmeTarget.endpoint, 'https://acme.example.test/v1/systemone');

  const longContextTarget = await catalog.targetFor('opencode/jev-1.13-free', { longContext: true });
  assert.equal(longContextTarget.maxContextTokens, 250_000);

  // registry lookup prefers location-scoped call and retries without location on schema error
  const scopedIndex = providerListCalls.findIndex((args) => args?.location?.directory === directory);
  const unscopedIndex = providerListCalls.findIndex((args) => args && !args.location);
  assert.ok(scopedIndex >= 0, 'provider.list called with location scope first');
  assert.ok(unscopedIndex > scopedIndex, 'provider.list retried without location on schema error');

  assert.ok(storageMap.has('decision-catalog'), 'models.dev snapshot stored');
  assert.equal(JSON.stringify(storageMap.get('decision-catalog')).includes('trap-provider.example'), true);

  const listed = await catalog.listModels();
  const refs = new Set(listed.map((entry) => entry.canonicalRef));
  for (const expected of [
    'opencode/jev-1.13-free',
    'opencode-go/jev-1.14',
    'openai/gpt-6-luna',
    'google/gemini-decision-1',
    'acme/decision-x',
  ]) {
    assert.equal(refs.has(expected), true, `listModels includes ${expected}`);
  }

  // Transient refresh failure preserves every previously discovered target.
  failNetwork = true;
  failCatalog = true;
  await catalog.refresh();
  const preservedOpenCode = await catalog.targetFor('opencode/jev-1.13-free');
  assert.equal(preservedOpenCode.endpoint, 'https://models-opencode.example/v1/systemone');
  const preservedGo = await catalog.targetFor('opencode-go/jev-1.14');
  assert.equal(preservedGo.endpoint, 'https://go.example.test/v1/systemone');
  const preservedAcme = await catalog.targetFor('acme/decision-x');
  assert.equal(preservedAcme.endpoint, 'https://acme.example.test/v1/systemone');

  // Offline cold start uses the decision-catalog snapshot and baked route fallbacks.
  const offlineStorage = new Map([['decision-catalog', modelsDevBody]]);
  const offlineCtx = {
    location: { directory },
    storage: {
      get: async (key) => offlineStorage.get(key),
      set: async (key, value) => offlineStorage.set(key, value),
      remove: async (key) => offlineStorage.delete(key),
    },
    provider: { list: async () => { throw new Error('offline'); } },
    model: { list: async () => { throw new Error('offline'); } },
  };
  const offlineCatalog = createCatalogResolver({
    options: normalizeDecisionOptions({}, {}),
    ctx: offlineCtx,
    fetchFn: async () => {
      throw new Error('ENOTFOUND');
    },
  });
  const offlineOpenCode = await offlineCatalog.targetFor('opencode/jev-1.13-free');
  assert.equal(offlineOpenCode.endpoint, 'https://models-opencode.example/v1/systemone');
  const offlineGo = await offlineCatalog.targetFor('opencode-go/jev-1.14');
  assert.equal(offlineGo.endpoint, 'https://opencode.ai/inference/go/v1/systemone');

  const bareOfflineCatalog = createCatalogResolver({
    options: normalizeDecisionOptions({}, {}),
    ctx: { location: { directory } },
    fetchFn: async () => {
      throw new Error('ENOTFOUND');
    },
  });
  const bakedConsole = await bareOfflineCatalog.targetFor('opencode/anything');
  assert.equal(bakedConsole.endpoint, 'https://opencode.ai/inference/systemone/v1/systemone');
});
