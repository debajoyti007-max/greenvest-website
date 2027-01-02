import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import worker, {
  buildCanonicalAuthMessage,
  ecdsaRawToDer,
  isVersionOlder,
  lookupAppOffsets,
  safeSecretEquals
} from './worker.js';

function computeAppSecret(appName) {
  return crypto.createHash('sha256').update(`test-secret:${String(appName || '').trim()}`).digest('hex').slice(0, 48);
}

const FF_APP = 'external kernal';
const FF_SECRET = computeAppSecret('external kernal');
const TEST_ENV = { SUPABASE_SECRET_KEY: 'sb_secret_test_key' };

function createExecCtx() {
  const pending = [];
  return {
    pending,
    waitUntil(promise) {
      pending.push(Promise.resolve(promise));
    },
    async flush() {
      await Promise.all(pending.splice(0));
    }
  };
}

function createMockCache() {
  const store = new Map();
  return {
    store,
    async match(req) {
      const entry = store.get(req.url);
      if (!entry) return undefined;
      return entry.clone();
    },
    async put(req, res) {
      store.set(req.url, res.clone());
    }
  };
}

function makeRegisteredAppsResponse(apps) {
  return new Response(JSON.stringify([{ value: apps }]), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  });
}

function makePolicyResponse(policy) {
  return new Response(JSON.stringify([{ value: policy }]), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  });
}

let ipCounter = 1;
function nextIp() {
  ipCounter += 1;
  return `203.0.113.${ipCounter}`;
}

async function withTestTimeout(promise, label, timeoutMs = 2000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function flushMicrotasks(turns = 8) {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

describe('Unit helpers: safeSecretEquals, isVersionOlder', () => {
  test('safeSecretEquals performs constant-time equality and rejects empties', async () => {
    assert.equal(await safeSecretEquals('abc123', 'abc123'), true);
    assert.equal(await safeSecretEquals('abc123', 'abc124'), false);
    assert.equal(await safeSecretEquals('', ''), false);
    assert.equal(await safeSecretEquals('abc', ''), false);
  });

  test('isVersionOlder handles numeric segments, prefixes, pre-releases, and build metadata', () => {
    assert.equal(isVersionOlder('1.0.0', '1.0.1'), true);
    assert.equal(isVersionOlder('1.2.0', '1.10.0'), true);
    assert.equal(isVersionOlder('v1.0.0', '1.0.0'), false);
    assert.equal(isVersionOlder('2.0.0', '1.9.9'), false);
    assert.equal(isVersionOlder('1.0.0-beta.1', '1.0.0'), true);
    assert.equal(isVersionOlder('1.0.0-alpha.1', '1.0.0-beta.1'), true);
    assert.equal(isVersionOlder('1.0.0-alpha-1', '1.0.0-alpha-2'), true);
    assert.equal(isVersionOlder('1.0.0-RC', '1.0.0-rc'), true);
    assert.equal(isVersionOlder('1.0.0-9007199254740992', '1.0.0-9007199254740993'), true);
    assert.equal(isVersionOlder('9007199254740992.0.0', '9007199254740993.0.0'), true);
    assert.equal(isVersionOlder('1.0.0', '1.0.0-beta.1'), false);
    assert.equal(isVersionOlder('1.0.0+build1', '1.0.0+build2'), false);
  });
});

describe('Gateway fetch handler', () => {
  const originalFetch = globalThis.fetch;
  const originalCachesDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  let mockCache;

  beforeEach(() => {
    mockCache = createMockCache();
    Object.defineProperty(globalThis, 'caches', {
      configurable: true,
      writable: true,
      value: { default: mockCache }
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalCachesDescriptor) {
      Object.defineProperty(globalThis, 'caches', originalCachesDescriptor);
    } else {
      delete globalThis.caches;
    }
  });

  test('OPTIONS preflight returns 204 with CORS and security headers', async () => {
    const req = new Request('https://greenvest.shop/connect', { method: 'OPTIONS' });
    const res = await worker.fetch(req, {}, createExecCtx());
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
    assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
  });

  test('GET /connect returns gateway metadata', async () => {
    const req = new Request('https://greenvest.shop/connect', { method: 'GET' });
    const res = await worker.fetch(req, {}, createExecCtx());
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, true);
    assert.equal(body.service, 'KeyAuth Sovereign Edge Gateway');
  });

  test('PUT returns 405 Method Not Allowed', async () => {
    const req = new Request('https://greenvest.shop/connect', { method: 'PUT' });
    const res = await worker.fetch(req, {}, createExecCtx());
    assert.equal(res.status, 405);
    const body = await res.json();
    assert.equal(body.status, false);
  });

  test('GET ?action=config strips secrets and keeps server_now fresh across cache hits', async () => {
    const ctx = createExecCtx();
    let bootCalls = 0;

    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes('rpc_rymon_public_boot_config')) {
        bootCalls += 1;
        return new Response('Not found', { status: 404 });
      }
      if (target.includes('key=eq.registered_apps')) {
        return makeRegisteredAppsResponse([
          { id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'ACTIVE', version: '2.5.0', download_url: 'https://greenvest.shop/dl', announcement: 'Live' },
          { id: 'maint_app', name: 'Maint App', secret: computeAppSecret('Maint App'), status: 'maintenance', announcement: 'Upgrading DB' }
        ]);
      }
      if (target.includes('key=eq.sovereign_security_policy')) {
        return makePolicyResponse({ apk_force_update: true, apk_latest_version: '2.5.0', apk_min_version: '2.4.0', apk_release_notes: 'Patch' });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    };

    const res1 = await worker.fetch(new Request('https://greenvest.shop/connect?action=config'), TEST_ENV, ctx);
    await ctx.flush();
    assert.equal(res1.status, 200);
    const data1 = await res1.json();
    assert.equal(data1.status, true);
    assert.equal(data1.apps[0].name, FF_APP);
    assert.equal('secret' in data1.apps[0], false);
    assert.equal(data1.policy.apk_force_update, true);
    assert.ok(data1.server_now);

    await new Promise((r) => setTimeout(r, 15));
    const res2 = await worker.fetch(new Request('https://greenvest.shop/connect?action=config'), TEST_ENV, ctx);
    const data2 = await res2.json();
    assert.equal(bootCalls, 1);
    assert.notEqual(data1.server_now, data2.server_now);
  });

  test('Fail closed (503) when SUPABASE_SECRET_KEY binding is missing', async () => {
    const resCfg = await worker.fetch(new Request('https://greenvest.shop/connect?action=config'), {}, createExecCtx());
    assert.equal(resCfg.status, 503);

    const reqPost = new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_key: 'RYMON-FF-1234', serial: 'HWID-1', app: FF_APP, secret: FF_SECRET })
    });
    const resPost = await worker.fetch(reqPost, {}, createExecCtx());
    assert.equal(resPost.status, 503);
  });

  test('POST rejects oversized multi-byte UTF-8 payloads without content-length (413)', async () => {
    const oversized = 'é'.repeat(5000); // > 8192 UTF-8 bytes
    const req = new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_key: oversized })
    });
    const res = await worker.fetch(req, {}, createExecCtx());
    assert.equal(res.status, 413);
  });

  test('POST rejects malformed JSON with 400 Invalid JSON payload', async () => {
    const req = new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: '{"user_key":'
    });
    const res = await worker.fetch(req, {}, createExecCtx());
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.reason, /Invalid JSON/i);
  });

  test('POST blocks revoked MASTER/OWNER bypass keys with 403', async () => {
    const req = new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_key: 'RYMON-MASTER-KEY', serial: 'HWID-1', app: FF_APP, secret: FF_SECRET })
    });
    const res = await worker.fetch(req, {}, createExecCtx());
    assert.equal(res.status, 403);
  });

  test('POST rejects invalid app secret with 401 and does not call verify RPC', async () => {
    const { default: freshWorker } = await import(`./worker.js?badsec=${Date.now()}`);
    const ctx = createExecCtx();
    let rpcCalled = false;
    globalThis.fetch = async (url) => {
      if (String(url).includes('registered_apps')) {
        return makeRegisteredAppsResponse([{ id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'ACTIVE', version: '2.5.0' }]);
      }
      rpcCalled = true;
      throw new Error('Should not reach RPC');
    };

    const req = new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_key: 'RYMON-FF-1234', serial: 'HWID-1', app: FF_APP, secret: 'wrong-secret' })
    });
    const res = await freshWorker.fetch(req, TEST_ENV, ctx);
    await ctx.flush();
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.match(body.reason, /Invalid application credentials/i);
    assert.equal(rpcCalled, false);
  });

  test('POST rejects registered app with missing configured secret (503, no fallback hash)', async () => {
    const { default: freshWorker } = await import(`./worker.js?nosec=${Date.now()}`);
    const ctx = createExecCtx();
    let rpcCalled = false;
    globalThis.fetch = async (url) => {
      if (String(url).includes('registered_apps')) {
        return makeRegisteredAppsResponse([{ id: 'no_sec', name: 'No Secret App', secret: '', status: 'ACTIVE', version: '1.0.0' }]);
      }
      rpcCalled = true;
      throw new Error('Should not reach RPC without configured app secret');
    };

    const req = new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_key: 'RYMON-NOSEC-1',
        serial: 'HWID-1',
        app: 'No Secret App',
        secret: computeAppSecret('No Secret App')
      })
    });
    const res = await freshWorker.fetch(req, TEST_ENV, ctx);
    await ctx.flush();
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.match(body.reason, /configuration is invalid/i);
    assert.equal(rpcCalled, false);
  });

  test('POST rejects unregistered app names with 401 even if secret matches deterministic hash', async () => {
    const { default: freshWorker } = await import(`./worker.js?unreg=${Date.now()}`);
    const ctx = createExecCtx();
    let rpcCalled = false;
    globalThis.fetch = async (url) => {
      if (String(url).includes('registered_apps')) {
        return makeRegisteredAppsResponse([{ id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'ACTIVE', version: '2.5.0' }]);
      }
      rpcCalled = true;
      throw new Error('Should not reach RPC for unregistered app');
    };

    const req = new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_key: 'RYMON-UNREG-1',
        serial: 'HWID-1',
        app: 'Rogue Unregistered App',
        secret: computeAppSecret('Rogue Unregistered App')
      })
    });
    const res = await freshWorker.fetch(req, TEST_ENV, ctx);
    await ctx.flush();
    assert.equal(res.status, 401);
    assert.equal(rpcCalled, false);
  });

  test('POST fails closed with 503 when registered_apps list is empty', async () => {
    const { default: freshWorker } = await import(`./worker.js?emptyapps=${Date.now()}`);
    const ctx = createExecCtx();
    let rpcCalled = false;
    globalThis.fetch = async (url) => {
      if (String(url).includes('registered_apps')) {
        return makeRegisteredAppsResponse([]);
      }
      rpcCalled = true;
      throw new Error('Should not reach RPC when registered_apps is empty');
    };

    const req = new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_key: 'RYMON-FF-1',
        serial: 'HWID-1',
        app: FF_APP,
        secret: FF_SECRET
      })
    });
    const res = await freshWorker.fetch(req, TEST_ENV, ctx);
    await ctx.flush();
    assert.equal(res.status, 503);
    assert.equal(rpcCalled, false);
  });

  test('POST returns 503 when matched app is in MAINTENANCE status', async () => {
    const { default: freshWorker } = await import(`./worker.js?maint=${Date.now()}`);
    const ctx = createExecCtx();
    globalThis.fetch = async (url) => {
      if (String(url).includes('registered_apps')) {
        return makeRegisteredAppsResponse([
          { id: 'maint_app', name: 'Maint App', secret: computeAppSecret('Maint App'), status: 'maintenance', announcement: 'Upgrading DB' }
        ]);
      }
      throw new Error('Should not reach RPC during maintenance');
    };

    const req = new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_key: 'RYMON-MAINT-1',
        serial: 'HWID-1',
        app: 'Maint App',
        secret: computeAppSecret('Maint App')
      })
    });
    const res = await freshWorker.fetch(req, TEST_ENV, ctx);
    await ctx.flush();
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.maintenance, true);
    assert.equal(body.data.announcement, 'Upgrading DB');
  });

  test('L2 cache promotion respects remaining TTL and reloads expired L2 envelopes', async () => {
    const { default: freshWorker } = await import(`./worker.js?l2=${Date.now()}`);
    const ctx = createExecCtx();
    let configFetches = 0;

    // Seed expired envelope directly in L2 cache to verify it is NOT promoted
    await mockCache.put(
      new Request('https://greenvest.shop/__gateway_cache/public_boot_config_v2'),
      new Response(JSON.stringify({
        value: { apps: [{ id: 'stale', name: 'Stale App', status: 'ACTIVE', version: '0.1.0', download_url: '', announcement: '' }], policy: {} },
        expiresAt: Date.now() - 1000
      }), { headers: { 'Content-Type': 'application/json' } })
    );

    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes('rpc_rymon_public_boot_config')) {
        configFetches += 1;
        return new Response(JSON.stringify({
          apps: [{ id: 'fresh', name: 'Fresh App', status: 'ACTIVE', version: '1.2.3', download_url: '', announcement: '' }],
          policy: { apk_force_update: false }
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    };

    const res = await freshWorker.fetch(new Request('https://greenvest.shop/connect?action=config'), TEST_ENV, ctx);
    await ctx.flush();
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(configFetches, 1);
    assert.equal(body.apps[0].name, 'Fresh App');
  });

  test('POST mode=check stops at rpc_rymon_check_status when it returns 200', async () => {
    const { default: freshWorker } = await import(`./worker.js?chk=${Date.now()}`);
    let verifyCalled = false;
    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes('registered_apps')) {
        return makeRegisteredAppsResponse([{ id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'ACTIVE', version: '2.5.0' }]);
      }
      if (target.includes('sovereign_security_policy')) {
        return makePolicyResponse({ apk_force_update: false, apk_latest_version: '2.5.0' });
      }
      if (target.includes('rpc_rymon_check_status')) {
        return new Response(JSON.stringify({ valid: true, key: 'RYMON-FF-CHK', game: FF_APP, status: 'ACTIVE' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (target.includes('rpc_rymon_verify_license')) {
        verifyCalled = true;
      }
      throw new Error(`Unexpected fetch: ${target}`);
    };

    const req = new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'heartbeat',
        user_key: 'RYMON-FF-CHK',
        serial: 'HWID-1',
        app: FF_APP,
        secret: FF_SECRET
      })
    });
    const ctx = createExecCtx();
    const res = await freshWorker.fetch(req, TEST_ENV, ctx);
    await ctx.flush();
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, true);
    assert.equal(verifyCalled, false);
  });

  test('Rate limiter handles >2000 distinct IPs without throwing', async () => {
    const { default: freshWorker } = await import(`./worker.js?flood=${Date.now()}`);
    for (let i = 0; i < 2050; i++) {
      const req = new Request('https://greenvest.shop/connect', {
        method: 'POST',
        headers: { 'cf-connecting-ip': `10.0.${Math.floor(i / 256)}.${i % 256}`, 'Content-Type': 'application/json' },
        body: '{}'
      });
      const res = await freshWorker.fetch(req, {}, createExecCtx());
      assert.equal(res.status, 400);
    }
  });

  test('POST authenticates form-urlencoded request with X-App-Secret and SUPABASE_SECRET_KEY', async () => {
    const { default: freshWorker } = await import(`./worker.js?form=${Date.now()}`);
    let seenHeaders = null;
    let seenRpcBody = null;
    const ctx = createExecCtx();

    globalThis.fetch = async (url, init = {}) => {
      const target = String(url);
      if (target.includes('registered_apps')) {
        return makeRegisteredAppsResponse([{ id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'ACTIVE', version: '2.5.0' }]);
      }
      if (target.includes('sovereign_security_policy')) {
        return makePolicyResponse({ apk_force_update: false, apk_latest_version: '2.5.0', apk_min_version: '2.4.0' });
      }
      if (target.includes('rpc_rymon_verify_license')) {
        seenHeaders = init.headers;
        seenRpcBody = JSON.parse(init.body);
        return new Response(JSON.stringify({
          valid: true,
          key: 'RYMON-FF-ABCD',
          game: FF_APP,
          plan: '7 Days',
          creator: 'debajoyti',
          status: 'ACTIVE',
          is_paused: false,
          devices_used: 1,
          devices_max: 0,
          expires_at: '2026-12-31T00:00:00Z'
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    };

    const req = new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: {
        'cf-connecting-ip': nextIp(),
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-App-Secret': FF_SECRET
      },
      body: new URLSearchParams({
        user_key: 'rymon-ff-abcd',
        serial: 'HWID-999',
        app: FF_APP,
        version: '2.4.9'
      }).toString()
    });

    const res = await freshWorker.fetch(req, { SUPABASE_SECRET_KEY: 'sb_secret_test_key' }, ctx);
    await ctx.flush();
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, true);
    assert.equal(body.data.update_required, true);
    assert.equal(body.data.devices_max, 0);
    assert.equal(seenHeaders.apikey, 'sb_secret_test_key');
    assert.equal(seenHeaders.Authorization, undefined);
    assert.equal(seenRpcBody.p_secret, FF_SECRET);
  });

  test('POST mode=check returns 502 on 404 and NEVER falls back to activating verify RPC', async () => {
    const { default: freshWorker } = await import(`./worker.js?chk404=${Date.now()}`);
    const called = [];
    const ctx = createExecCtx();

    globalThis.fetch = async (url) => {
      const target = String(url);
      called.push(target);
      if (target.includes('registered_apps')) {
        return makeRegisteredAppsResponse([{ id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'ACTIVE', version: '2.5.0' }]);
      }
      if (target.includes('sovereign_security_policy')) {
        return makePolicyResponse({ apk_force_update: false, apk_latest_version: '2.5.0' });
      }
      if (target.includes('rpc_rymon_check_status')) {
        return new Response('Not Found', { status: 404 });
      }
      if (target.includes('rpc_rymon_verify_license')) {
        throw new Error('Check mode must NEVER fall back to mutating verify RPC');
      }
      throw new Error(`Unexpected fetch: ${target}`);
    };

    const req = new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'check',
        user_key: 'RYMON-FF-1111',
        serial: 'HWID-1',
        app: FF_APP,
        secret: FF_SECRET
      })
    });
    const res = await freshWorker.fetch(req, TEST_ENV, ctx);
    await ctx.flush();
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.status, false);
    assert.ok(called.some((u) => u.includes('rpc_rymon_check_status')));
    assert.equal(called.some((u) => u.includes('rpc_rymon_verify_license')), false);
  });

  test('POST enforces apk_force_update against outdated client version before calling RPC', async () => {
    const { default: freshWorker } = await import(`./worker.js?forceupd=${Date.now()}`);
    const ctx = createExecCtx();
    let rpcCalled = false;

    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes('registered_apps')) {
        return makeRegisteredAppsResponse([
          { id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'ACTIVE', version: '2.5.0', download_url: 'https://greenvest.shop/download' }
        ]);
      }
      if (target.includes('sovereign_security_policy')) {
        return makePolicyResponse({
          apk_force_update: true,
          apk_latest_version: '2.6',
          apk_min_version: '2.5',
          apk_release_notes: 'Critical security patch v2.6'
        });
      }
      rpcCalled = true;
      throw new Error(`Should not call RPC when apk_force_update blocks client: ${target}`);
    };

    const req = new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_key: 'RYMON-FF-OLD',
        serial: 'HWID-1',
        app: FF_APP,
        secret: FF_SECRET,
        version: '2.4'
      })
    });
    const res = await freshWorker.fetch(req, TEST_ENV, ctx);
    await ctx.flush();
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, false);
    assert.equal(body.update_required, true);
    assert.equal(body.force_update, true);
    assert.equal(body.data.current_version, '2.6');
    assert.equal(body.data.release_notes, 'Critical security patch v2.6');
    assert.equal(rpcCalled, false);
  });

  test('Rate limiter blocks after 45 POST requests from same IP within 60s', async () => {
    const spamIp = '198.51.100.77';
    for (let i = 0; i < 45; i++) {
      const req = new Request('https://greenvest.shop/connect', {
        method: 'POST',
        headers: { 'cf-connecting-ip': spamIp, 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      const res = await worker.fetch(req, {}, createExecCtx());
      assert.equal(res.status, 400);
    }

    const blockedReq = new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': spamIp, 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    const blockedRes = await worker.fetch(blockedReq, {}, createExecCtx());
    assert.equal(blockedRes.status, 429);
    assert.equal(blockedRes.headers.get('Retry-After'), '60');
  });

  test('GET ?action=config returns uncached 503 during upstream outage and recovers cleanly', async () => {
    const { default: freshWorker } = await import(`./worker.js?outage=${Date.now()}`);
    let failUpstream = true;
    globalThis.fetch = async (url) => {
      const target = String(url);
      if (failUpstream) {
        return new Response('Upstream error', { status: 500 });
      }
      if (target.includes('rpc_rymon_public_boot_config')) {
        return new Response(JSON.stringify({
          apps: [{ id: 'external_kernal_qr5v', name: FF_APP, status: 'ACTIVE', version: '2.5.0', download_url: '', announcement: '' }],
          policy: { apk_force_update: false, apk_latest_version: '2.5.0', apk_min_version: '2.4.0', apk_release_notes: '' }
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    };

    const ctx1 = createExecCtx();
    const res1 = await freshWorker.fetch(new Request('https://greenvest.shop/connect?action=config'), TEST_ENV, ctx1);
    await ctx1.flush();
    assert.equal(res1.status, 503);
    assert.equal(res1.headers.get('Cache-Control'), 'no-store');

    failUpstream = false;
    const ctx2 = createExecCtx();
    const res2 = await freshWorker.fetch(new Request('https://greenvest.shop/connect?action=config'), TEST_ENV, ctx2);
    await ctx2.flush();
    assert.equal(res2.status, 200);
    const body2 = await res2.json();
    assert.equal(body2.status, true);
    assert.equal(body2.apps.length, 1);
  });

  test('POST fails closed with 503 when security policy is unavailable', async () => {
    const { default: freshWorker } = await import(`./worker.js?nopol=${Date.now()}`);
    const ctx = createExecCtx();
    let rpcCalled = false;
    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes('registered_apps')) {
        return makeRegisteredAppsResponse([{ id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'ACTIVE', version: '2.5.0' }]);
      }
      if (target.includes('sovereign_security_policy')) {
        return new Response('DB timeout', { status: 503 });
      }
      rpcCalled = true;
      throw new Error('Should not reach license RPC when security policy is unavailable');
    };

    const req = new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_key: 'RYMON-FF-1',
        serial: 'HWID-1',
        app: FF_APP,
        secret: FF_SECRET,
        version: '2.4.0'
      })
    });
    const res = await freshWorker.fetch(req, TEST_ENV, ctx);
    await ctx.flush();
    assert.equal(res.status, 503);
    assert.equal(rpcCalled, false);
  });

  test('Concurrent registry misses share in-flight refresh and stale reads cannot overwrite newer snapshot', async () => {
    const { default: freshWorker } = await import(`./worker.js?race=${Date.now()}`);
    let fetchCount = 0;
    let releaseFirst;
    let notifyForcedEntered;
    const firstGate = new Promise((r) => { releaseFirst = r; });
    const forcedEntered = new Promise((r) => { notifyForcedEntered = r; });

    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes('registered_apps')) {
        fetchCount += 1;
        const callNum = fetchCount;
        if (callNum === 1) {
          // Slow initial load returning stale pre-maintenance snapshot (before forced miss)
          return makeRegisteredAppsResponse([{ id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'ACTIVE', version: '2.5.0' }]);
        }
        if (callNum === 2) {
          notifyForcedEntered();
          await firstGate;
          return makeRegisteredAppsResponse([
            { id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'ACTIVE', version: '2.5.0' },
            { id: 'new_app', name: 'New App', secret: computeAppSecret('New App'), status: 'ACTIVE', version: '1.0.0' }
          ]);
        }
      }
      if (target.includes('sovereign_security_policy')) {
        return makePolicyResponse({ apk_force_update: false });
      }
      if (target.includes('rpc_rymon_check_status')) {
        return new Response(JSON.stringify({ valid: true, key: 'RYMON-NEW-1', game: 'New App', status: 'ACTIVE' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    };

    // Warm cache with FF_APP only
    const warmCtx = createExecCtx();
    await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'check', user_key: 'RYMON-FF-1', serial: 'HWID-1', app: FF_APP, secret: FF_SECRET })
    }), TEST_ENV, warmCtx);
    await warmCtx.flush();

    // Two concurrent misses for newly registered 'New App' should share the single forced refresh
    const c1 = createExecCtx();
    const c2 = createExecCtx();
    const p1 = freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'check', user_key: 'RYMON-NEW-1', serial: 'HWID-1', app: 'New App', secret: computeAppSecret('New App') })
    }), TEST_ENV, c1);
    await forcedEntered;

    let notifyP2BodyRead;
    const p2BodyRead = new Promise((r) => { notifyP2BodyRead = r; });
    const p2Req = new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'check', user_key: 'RYMON-NEW-1', serial: 'HWID-2', app: 'New App', secret: computeAppSecret('New App') })
    });
    const p2Stream = p2Req.body;
    const origGetReader = p2Stream.getReader.bind(p2Stream);
    p2Stream.getReader = (...args) => {
      const reader = origGetReader(...args);
      const origRead = reader.read.bind(reader);
      reader.read = async () => {
        const chunk = await origRead();
        if (chunk.done) notifyP2BodyRead();
        return chunk;
      };
      return reader;
    };

    const p2 = freshWorker.fetch(p2Req, TEST_ENV, c2);
    await withTestTimeout(p2BodyRead, 'p2BodyRead');
    await flushMicrotasks();

    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    await Promise.all([c1.flush(), c2.flush()]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    const b1 = await r1.json();
    const b2 = await r2.json();
    assert.equal(b1.status, true);
    assert.equal(b2.status, true);
    assert.equal(b1.data.game, 'New App');
    assert.equal(b2.data.game, 'New App');
    assert.equal(fetchCount, 2);
  });

  test('POST fails closed with 503 when sovereign_security_policy row is missing (HTTP 200 empty array)', async () => {
    const { default: freshWorker } = await import(`./worker.js?missingpol=${Date.now()}`);
    const ctx = createExecCtx();
    let rpcCalled = false;
    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes('registered_apps')) {
        return makeRegisteredAppsResponse([{ id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'ACTIVE', version: '2.5.0' }]);
      }
      if (target.includes('sovereign_security_policy')) {
        return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      rpcCalled = true;
      throw new Error('Should not reach license RPC when policy row is missing');
    };

    const req = new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_key: 'RYMON-FF-1', serial: 'HWID-1', app: FF_APP, secret: FF_SECRET, version: '2.4.0' })
    });
    const res = await freshWorker.fetch(req, TEST_ENV, ctx);
    await ctx.flush();
    assert.equal(res.status, 503);
    assert.equal(rpcCalled, false);
  });

  test('POST does not use expired security_policy when refresh fails after TTL expiry', async () => {
    const realNow = Date.now;
    let fakeNow = realNow();
    Date.now = () => fakeNow;
    try {
      const { default: freshWorker } = await import(`./worker.js?exppol=${realNow()}`);
      let failPolicy = false;
      let rpcCount = 0;

      globalThis.fetch = async (url) => {
        const target = String(url);
        if (target.includes('registered_apps')) {
          return makeRegisteredAppsResponse([{ id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'ACTIVE', version: '2.5.0' }]);
        }
        if (target.includes('sovereign_security_policy')) {
          if (failPolicy) return new Response('Timeout', { status: 503 });
          return makePolicyResponse({ apk_force_update: false, apk_latest_version: '2.5.0' });
        }
        if (target.includes('rpc_rymon_check_status')) {
          rpcCount += 1;
          return new Response(JSON.stringify({ valid: true, key: 'RYMON-FF-1', game: FF_APP, status: 'ACTIVE' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        throw new Error(`Unexpected fetch: ${target}`);
      };

      const ctx1 = createExecCtx();
      const res1 = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
        method: 'POST',
        headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'check', user_key: 'RYMON-FF-1', serial: 'HWID-1', app: FF_APP, secret: FF_SECRET, version: '2.4.0' })
      }), TEST_ENV, ctx1);
      await ctx1.flush();
      assert.equal(res1.status, 200);
      assert.equal(rpcCount, 1);

      // Advance clock past CONFIG_TTL_SECONDS (120s) + fail refresh
      fakeNow += 125_000;
      failPolicy = true;

      const ctx2 = createExecCtx();
      const res2 = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
        method: 'POST',
        headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'check', user_key: 'RYMON-FF-1', serial: 'HWID-1', app: FF_APP, secret: FF_SECRET, version: '2.4.0' })
      }), TEST_ENV, ctx2);
      await ctx2.flush();
      assert.equal(res2.status, 503);
      assert.equal(rpcCount, 1);
    } finally {
      Date.now = realNow;
    }
  });

  test('Joiners synchronize and share one bounded recovery load when owner refresh fails', async () => {
    const { default: freshWorker } = await import(`./worker.js?joinrec=${Date.now()}`);
    let policyFetches = 0;
    let releaseFirst;
    let notifyOwnerEntered;
    const gate = new Promise((r) => { releaseFirst = r; });
    const ownerEntered = new Promise((r) => { notifyOwnerEntered = r; });

    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes('registered_apps')) {
        return makeRegisteredAppsResponse([{ id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'ACTIVE', version: '2.5.0' }]);
      }
      if (target.includes('sovereign_security_policy')) {
        policyFetches += 1;
        if (policyFetches === 1) {
          notifyOwnerEntered();
          await gate;
          throw new Error('Owner subrequest canceled');
        }
        return makePolicyResponse({ apk_force_update: false, apk_latest_version: '2.5.0' });
      }
      if (target.includes('rpc_rymon_check_status')) {
        return new Response(JSON.stringify({ valid: true, key: 'RYMON-FF-REC', game: FF_APP, status: 'ACTIVE' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    };

    const c1 = createExecCtx();
    const c2 = createExecCtx();
    const c3 = createExecCtx();
    const p1 = freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'check', user_key: 'RYMON-FF-REC', serial: 'HWID-1', app: FF_APP, secret: FF_SECRET })
    }), TEST_ENV, c1);
    await withTestTimeout(ownerEntered, 'ownerEntered');

    const origDigest = crypto.subtle.digest.bind(crypto.subtle);
    let joinerDigests = 0;
    let notifyJoinersVerified;
    const joinersVerified = new Promise((r) => { notifyJoinersVerified = r; });
    crypto.subtle.digest = async (...args) => {
      const out = await origDigest(...args);
      joinerDigests += 1;
      if (joinerDigests >= 4) {
        notifyJoinersVerified();
      }
      return out;
    };

    try {
      const p2 = freshWorker.fetch(new Request('https://greenvest.shop/connect', {
        method: 'POST',
        headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'check', user_key: 'RYMON-FF-REC', serial: 'HWID-2', app: FF_APP, secret: FF_SECRET })
      }), TEST_ENV, c2);
      const p3 = freshWorker.fetch(new Request('https://greenvest.shop/connect', {
        method: 'POST',
        headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'check', user_key: 'RYMON-FF-REC', serial: 'HWID-3', app: FF_APP, secret: FF_SECRET })
      }), TEST_ENV, c3);

      await withTestTimeout(joinersVerified, 'joinersVerified');
      await flushMicrotasks();
      releaseFirst();
      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      await Promise.all([c1.flush(), c2.flush(), c3.flush()]);
      assert.equal(r1.status, 503);
      assert.equal(r2.status, 200);
      assert.equal(r3.status, 200);
      assert.equal((await r2.json()).status, true);
      assert.equal((await r3.json()).status, true);
      assert.equal(policyFetches, 2);
    } finally {
      crypto.subtle.digest = origDigest;
    }
  });

  test('Sequence guard prevents older delayed registry read from overwriting newer MAINTENANCE snapshot', async () => {
    const realNow = Date.now;
    let fakeNow = realNow();
    Date.now = () => fakeNow;
    try {
      const { default: freshWorker } = await import(`./worker.js?seqguard=${realNow()}`);
      let appCall = 0;
      let releaseOlderRead;
      let notifyOlderEntered;
      const olderReadGate = new Promise((r) => { releaseOlderRead = r; });
      const olderEntered = new Promise((r) => { notifyOlderEntered = r; });

      globalThis.fetch = async (url) => {
        const target = String(url);
        if (target.includes('registered_apps')) {
          appCall += 1;
          if (appCall === 1) {
            return makeRegisteredAppsResponse([{ id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'ACTIVE', version: '2.5.0' }]);
          }
          if (appCall === 2) {
            // Forced refresh read held in flight with stale ACTIVE state
            notifyOlderEntered();
            await olderReadGate;
            return makeRegisteredAppsResponse([{ id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'ACTIVE', version: '2.5.0' }]);
          }
          return makeRegisteredAppsResponse([{ id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'MAINTENANCE', announcement: 'Down now', version: '2.5.0' }]);
        }
        if (target.includes('sovereign_security_policy')) {
          return makePolicyResponse({ apk_force_update: false, apk_latest_version: '2.5.0' });
        }
        if (target.includes('rpc_rymon_check_status')) {
          return new Response(JSON.stringify({ valid: true, key: 'RYMON-FF-1', game: FF_APP, status: 'ACTIVE' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        throw new Error(`Unexpected fetch: ${target}`);
      };

      // 1. Warm initial L1
      const c1 = createExecCtx();
      await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
        method: 'POST',
        headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'check', user_key: 'RYMON-FF-1', serial: 'HWID-1', app: FF_APP, secret: FF_SECRET })
      }), TEST_ENV, c1);
      await c1.flush();

      // 2. Start stalled older forceRefresh (seq=2)
      const c2 = createExecCtx();
      const stalledReq = freshWorker.fetch(new Request('https://greenvest.shop/connect', {
        method: 'POST',
        headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'check', user_key: 'RYMON-FF-1', serial: 'HWID-1', app: 'MissingApp', secret: FF_SECRET })
      }), TEST_ENV, c2);
      await olderEntered;

      // 3. Advance clock past TTL and publish newer MAINTENANCE snapshot (seq=3)
      fakeNow += 125_000;
      const c3 = createExecCtx();
      const maintRes = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
        method: 'POST',
        headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'check', user_key: 'RYMON-FF-1', serial: 'HWID-1', app: FF_APP, secret: FF_SECRET })
      }), TEST_ENV, c3);
      await c3.flush();
      assert.equal(maintRes.status, 503);

      // 4. Release stalled older read; next request MUST still see MAINTENANCE (503)
      releaseOlderRead();
      await stalledReq;
      await c2.flush();

      const c4 = createExecCtx();
      const afterRes = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
        method: 'POST',
        headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'check', user_key: 'RYMON-FF-1', serial: 'HWID-1', app: FF_APP, secret: FF_SECRET })
      }), TEST_ENV, c4);
      await c4.flush();
      assert.equal(afterRes.status, 503);
      assert.equal((await afterRes.json()).maintenance, true);
    } finally {
      Date.now = realNow;
    }
  });

  test('POST requires comparable client version when apk_force_update is enabled and returns 502 on RPC timeout', async () => {
    const { default: freshWorker } = await import(`./worker.js?verreq=${Date.now()}`);
    let rpcCalls = 0;
    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes('registered_apps')) {
        return makeRegisteredAppsResponse([{ id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'ACTIVE', version: '2.5.0' }]);
      }
      if (target.includes('sovereign_security_policy')) {
        return makePolicyResponse({ apk_force_update: true, apk_latest_version: '2.6', apk_min_version: '2.5' });
      }
      if (target.includes('rpc_rymon_verify_license')) {
        rpcCalls += 1;
        throw new Error('The operation timed out');
      }
      throw new Error(`Unexpected fetch: ${target}`);
    };

    const cMissing = createExecCtx();
    const resMissingVer = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_key: 'RYMON-FF-1', serial: 'HWID-1', app: FF_APP, secret: FF_SECRET })
    }), TEST_ENV, cMissing);
    await cMissing.flush();
    assert.equal(resMissingVer.status, 200);
    const bodyMissing = await resMissingVer.json();
    assert.equal(bodyMissing.update_required, true);
    assert.equal(rpcCalls, 0);

    const cTimeout = createExecCtx();
    const resTimeout = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_key: 'RYMON-FF-1', serial: 'HWID-1', app: FF_APP, secret: FF_SECRET, version: '2.6' })
    }), TEST_ENV, cTimeout);
    await cTimeout.flush();
    assert.equal(resTimeout.status, 502);
    assert.equal(rpcCalls, 1);
  });

  test('Blocked IP retains 429 limit even when 2050 other IPs flood the limiter', async () => {
    const { default: freshWorker } = await import(`./worker.js?keepban=${Date.now()}`);
    const attackerIp = '203.0.113.99';
    for (let i = 0; i < 46; i++) {
      await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
        method: 'POST',
        headers: { 'cf-connecting-ip': attackerIp, 'Content-Type': 'application/json' },
        body: '{}'
      }), {}, createExecCtx());
    }
    const verifyBlocked1 = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': attackerIp, 'Content-Type': 'application/json' },
      body: '{}'
    }), {}, createExecCtx());
    assert.equal(verifyBlocked1.status, 429);

    for (let i = 0; i < 2050; i++) {
      await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
        method: 'POST',
        headers: { 'cf-connecting-ip': `192.0.${Math.floor(i / 256)}.${i % 256}`, 'Content-Type': 'application/json' },
        body: '{}'
      }), {}, createExecCtx());
    }

    const verifyStillBlocked = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': attackerIp, 'Content-Type': 'application/json' },
      body: '{}'
    }), {}, createExecCtx());
    assert.equal(verifyStillBlocked.status, 429);
  });

  test('Forwards edge verification hints and coalesces concurrent identical mode=check calls', async () => {
    const { default: freshWorker } = await import(`./worker.js?coalesce=${Date.now()}`);
    let checkRpcCalls = 0;
    let seenPayload = null;
    let markRpcEntered = () => {};
    let releaseCheck;
    const checkGate = new Promise((r) => { releaseCheck = r; });

    globalThis.fetch = async (url, init = {}) => {
      const target = String(url);
      if (target.includes('registered_apps')) {
        return makeRegisteredAppsResponse([{ id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'ACTIVE', version: '2.5.0' }]);
      }
      if (target.includes('sovereign_security_policy')) {
        return makePolicyResponse({
          apk_force_update: false,
          game_facade: '0xEDGE99',
          auto_pause_keys_on_reseller_expiry: false
        });
      }
      if (target.includes('rpc_rymon_check_status')) {
        const parsedBody = JSON.parse(init.body);
        if (parsedBody.p_license_key === 'rymon-ff-coalesce') {
          checkRpcCalls += 1;
          seenPayload = parsedBody;
          markRpcEntered();
          await checkGate;
        }
        return new Response(JSON.stringify({
          valid: true,
          key: 'RYMON-FF-COALESCE',
          game: FF_APP,
          status: 'ACTIVE',
          gf: '0xEDGE99'
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    };

    const makeCheckReq = (ip, ver, key = 'rymon-ff-coalesce') => new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': ip, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'check',
        user_key: key,
        serial: 'HWID-SAME',
        app: FF_APP,
        secret: FF_SECRET,
        version: ver
      })
    });

    // Warm app & policy caches so p1 and p2 synchronize cleanly at the RPC coalescing boundary
    const warmCtx = createExecCtx();
    const warmRes = await freshWorker.fetch(makeCheckReq(nextIp(), '2.5.0', 'rymon-ff-warm'), TEST_ENV, warmCtx);
    await warmCtx.flush();
    assert.equal(warmRes.status, 200);
    checkRpcCalls = 0;

    // Wait until p1 reaches upstream RPC, then instrument p2's safeSecretEquals digest calls
    const rpcEnteredP1 = new Promise((r) => { markRpcEntered = r; });
    const c1 = createExecCtx();
    const c2 = createExecCtx();
    const p1 = freshWorker.fetch(makeCheckReq(nextIp(), '2.4.0'), TEST_ENV, c1);
    await rpcEnteredP1;

    let digestCalls = 0;
    let markSecondCallerVerified = () => {};
    const secondCallerVerified = new Promise((r) => { markSecondCallerVerified = r; });
    const origDigest = crypto.subtle.digest.bind(crypto.subtle);
    crypto.subtle.digest = async (...args) => {
      const out = await origDigest(...args);
      digestCalls += 1;
      if (digestCalls === 2) {
        markSecondCallerVerified();
      }
      return out;
    };

    try {
      const p2 = freshWorker.fetch(makeCheckReq(nextIp(), '2.5.0'), TEST_ENV, c2);
      await secondCallerVerified;
      // Flush microtasks so p2 enters inFlightStatusChecks before checkGate opens
      await Promise.resolve();
      await Promise.resolve();

      releaseCheck();
      const [r1, r2] = await Promise.all([p1, p2]);
      await Promise.all([c1.flush(), c2.flush()]);

      assert.equal(checkRpcCalls, 1);
      assert.equal(seenPayload.p_edge_verified_app, true);
      assert.deepEqual(seenPayload.p_edge_policy, {
        game_facade: '0xEDGE99',
        auto_pause_keys_on_reseller_expiry: false
      });

      const [b1, b2] = await Promise.all([r1.json(), r2.json()]);
      assert.equal(b1.status, true);
      assert.equal(b2.status, true);
      assert.equal(b1.data.update_required, true);
      assert.equal(b2.data.update_required, false);
      assert.equal(b1.data.gf, '0xEDGE99');
    } finally {
      crypto.subtle.digest = origDigest;
    }
  });

  test('Rejects malformed SemVer pre-release/build trailing markers when apk_force_update=true', async () => {
    assert.equal(isVersionOlder('2.6-', '2.5.0'), false);
    assert.equal(isVersionOlder('2.6+', '2.5.0'), false);

    const { default: freshWorker } = await import(`./worker.js?badver=${Date.now()}`);
    let rpcCalls = 0;
    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes('registered_apps')) {
        return makeRegisteredAppsResponse([{ id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'ACTIVE', version: '2.5.0' }]);
      }
      if (target.includes('sovereign_security_policy')) {
        return makePolicyResponse({ apk_force_update: true, apk_latest_version: '2.5.0', apk_min_version: '2.5.0' });
      }
      if (target.includes('rpc_rymon_verify_license')) {
        rpcCalls += 1;
        return new Response(JSON.stringify({ valid: true }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    };

    for (const badVer of ['2.6-', '2.6+']) {
      const ctx = createExecCtx();
      const res = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
        method: 'POST',
        headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_key: 'RYMON-FF-1', serial: 'HWID-1', app: FF_APP, secret: FF_SECRET, version: badVer })
      }), TEST_ENV, ctx);
      await ctx.flush();
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.status, false);
      assert.equal(body.update_required, true);
    }
    assert.equal(rpcCalls, 0);
  });

  test('Live non-blocked IP bucket is not evicted during 2050-IP flood and hits 429 on request #46', async () => {
    const { default: freshWorker } = await import(`./worker.js?livebucket=${Date.now()}`);
    const liveIp = '203.0.113.150';
    for (let i = 0; i < 45; i++) {
      const res = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
        method: 'POST',
        headers: { 'cf-connecting-ip': liveIp, 'Content-Type': 'application/json' },
        body: '{}'
      }), {}, createExecCtx());
      assert.notEqual(res.status, 429);
    }

    for (let i = 0; i < 2050; i++) {
      await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
        method: 'POST',
        headers: { 'cf-connecting-ip': `198.51.${Math.floor(i / 256)}.${i % 256}`, 'Content-Type': 'application/json' },
        body: '{}'
      }), {}, createExecCtx());
    }

    const req46 = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': liveIp, 'Content-Type': 'application/json' },
      body: '{}'
    }), {}, createExecCtx());
    assert.equal(req46.status, 429);
  });

  test('Forwards canonical matchedApp.name when client identifies app by id alias', async () => {
    const { default: freshWorker } = await import(`./worker.js?canonapp=${Date.now()}`);
    let forwardedGame = null;
    globalThis.fetch = async (url, init = {}) => {
      const target = String(url);
      if (target.includes('registered_apps')) {
        return makeRegisteredAppsResponse([{ id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'ACTIVE', version: '2.5.0' }]);
      }
      if (target.includes('sovereign_security_policy')) {
        return makePolicyResponse({ apk_force_update: false });
      }
      if (target.includes('rpc_rymon_check_status')) {
        forwardedGame = JSON.parse(init.body).p_game;
        return new Response(JSON.stringify({ valid: true, key: 'RYMON-ALIAS-1', game: FF_APP, status: 'ACTIVE' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    };

    const ctx = createExecCtx();
    const res = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'check', user_key: 'RYMON-ALIAS-1', serial: 'HWID-1', app: 'external_kernal_qr5v', secret: FF_SECRET })
    }), TEST_ENV, ctx);
    await ctx.flush();
    assert.equal(res.status, 200);
    assert.equal(forwardedGame, FF_APP);
    const body = await res.json();
    assert.equal(body.status, true);
    assert.equal(body.data.game, FF_APP);
  });

  test('Concurrent mode=check calls with distinct edgePolicyHint values do not coalesce', async () => {
    const realNow = Date.now;
    let fakeNow = realNow();
    Date.now = () => fakeNow;
    try {
      const { default: freshWorker } = await import(`./worker.js?policykey=${realNow()}`);
      let policyVersion = 0;
      let checkRpcCalls = 0;
      let releaseFirstCheck;
      let markFirstRpcEntered;
      const firstCheckGate = new Promise((r) => { releaseFirstCheck = r; });
      const firstRpcEntered = new Promise((r) => { markFirstRpcEntered = r; });

      globalThis.fetch = async (url, init = {}) => {
        const target = String(url);
        if (target.includes('registered_apps')) {
          return makeRegisteredAppsResponse([{ id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'ACTIVE', version: '2.5.0' }]);
        }
        if (target.includes('sovereign_security_policy')) {
          policyVersion += 1;
          return makePolicyResponse({
            apk_force_update: false,
            game_facade: policyVersion === 1 ? '0xOLD' : '0xNEW',
            auto_pause_keys_on_reseller_expiry: true
          });
        }
        if (target.includes('rpc_rymon_check_status')) {
          checkRpcCalls += 1;
          const facade = JSON.parse(init.body).p_edge_policy?.game_facade || '';
          if (checkRpcCalls === 1) {
            markFirstRpcEntered();
            await firstCheckGate;
          }
          return new Response(JSON.stringify({ valid: true, key: 'RYMON-POL-1', game: FF_APP, status: 'ACTIVE', gf: facade }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        throw new Error(`Unexpected fetch: ${target}`);
      };

      const makeReq = (ip) => new Request('https://greenvest.shop/connect', {
        method: 'POST',
        headers: { 'cf-connecting-ip': ip, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'check', user_key: 'RYMON-POL-1', serial: 'HWID-1', app: FF_APP, secret: FF_SECRET, version: '2.5.0' })
      });

      const c1 = createExecCtx();
      const c2 = createExecCtx();
      const p1 = freshWorker.fetch(makeReq(nextIp()), TEST_ENV, c1);
      await firstRpcEntered;

      // Advance clock past CONFIG_TTL_SECONDS (120s) so p2 refreshes policy -> 0xNEW
      fakeNow += 125_000;
      const p2 = freshWorker.fetch(makeReq(nextIp()), TEST_ENV, c2);
      const r2 = await p2;
      releaseFirstCheck();
      const r1 = await p1;
      await Promise.all([c1.flush(), c2.flush()]);

      assert.equal(checkRpcCalls, 2);
      assert.equal((await r1.json()).data.gf, '0xOLD');
      assert.equal((await r2.json()).data.gf, '0xNEW');
    } finally {
      Date.now = realNow;
    }
  });

  test('Returns HTTP 502 when upstream RPC returns HTTP 200 with non-object null payload', async () => {
    const { default: freshWorker } = await import(`./worker.js?nullrpc=${Date.now()}`);
    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes('registered_apps')) {
        return makeRegisteredAppsResponse([{ id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'ACTIVE', version: '2.5.0' }]);
      }
      if (target.includes('sovereign_security_policy')) {
        return makePolicyResponse({ apk_force_update: false });
      }
      if (target.includes('rpc_rymon_verify_license')) {
        return new Response('null', { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    };

    const ctx = createExecCtx();
    const res = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_key: 'RYMON-NULL-1', serial: 'HWID-1', app: FF_APP, secret: FF_SECRET, version: '2.5.0' })
    }), TEST_ENV, ctx);
    await ctx.flush();
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.status, false);
  });

  test('Fails closed with 503 when apk_force_update=true and policy version is malformed', async () => {
    const { default: freshWorker } = await import(`./worker.js?badpolicyver=${Date.now()}`);
    let rpcCalls = 0;
    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes('registered_apps')) {
        return makeRegisteredAppsResponse([{ id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'ACTIVE', version: '2.5.0' }]);
      }
      if (target.includes('sovereign_security_policy')) {
        return makePolicyResponse({ apk_force_update: true, apk_latest_version: '2.5.0-', apk_min_version: '2.5.0' });
      }
      if (target.includes('rpc_rymon_verify_license')) {
        rpcCalls += 1;
        return new Response(JSON.stringify({ valid: true }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    };

    const ctx = createExecCtx();
    const res = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_key: 'RYMON-FF-1', serial: 'HWID-1', app: FF_APP, secret: FF_SECRET, version: '1.0.0' })
    }), TEST_ENV, ctx);
    await ctx.flush();
    assert.equal(res.status, 503);
    assert.equal(rpcCalls, 0);
    const body = await res.json();
    assert.equal(body.status, false);
  });

  test('KeyAuth per-app minimum mode lets old+new range run and blocks below min_version', async () => {
    const { default: freshWorker } = await import(`./worker.js?minmode=${Date.now()}`);
    let rpcCalls = 0;
    const loaderSecret = computeAppSecret('PC Loader');

    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes('registered_apps')) {
        return makeRegisteredAppsResponse([
          { id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'ACTIVE', version: '2.5.0' },
          {
            id: 'pc_loader',
            name: 'PC Loader',
            secret: loaderSecret,
            status: 'ACTIVE',
            version: '2.6.0',
            min_version: '2.4.0',
            version_mode: 'minimum',
            force_update: true,
            download_url: 'https://greenvest.shop/loader-v2.6.zip',
            announcement: 'Loader 2.6 adds auto-reconnect'
          }
        ]);
      }
      if (target.includes('sovereign_security_policy')) {
        return makePolicyResponse({ apk_force_update: false, apk_latest_version: '2.5.0' });
      }
      if (target.includes('rpc_rymon_verify_license')) {
        rpcCalls += 1;
        return new Response(JSON.stringify({ valid: true, key: 'RYMON-LOAD-1', game: 'PC Loader', status: 'ACTIVE' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    };

    // 2.5.0 is within allowed [2.4.0 .. 2.6.0] range -> passes with soft update hint & force_update=false
    const ctxOk = createExecCtx();
    const resOk = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_key: 'RYMON-LOAD-1', serial: 'HWID-1', app: 'PC Loader', secret: loaderSecret, version: '2.5.0' })
    }), TEST_ENV, ctxOk);
    await ctxOk.flush();
    assert.equal(resOk.status, 200);
    const bodyOk = await resOk.json();
    assert.equal(bodyOk.status, true);
    assert.equal(bodyOk.data.version_mode, 'minimum');
    assert.equal(bodyOk.data.min_version, '2.4.0');
    assert.equal(bodyOk.data.update_required, true);
    assert.equal(bodyOk.data.force_update, false);
    assert.equal(rpcCalls, 1);

    // 2.3.9 is below min_version 2.4.0 -> blocked before Supabase RPC (rpcCalls unchanged)
    const ctxOld = createExecCtx();
    const resOld = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_key: 'RYMON-LOAD-1', serial: 'HWID-1', app: 'PC Loader', secret: loaderSecret, version: '2.3.9' })
    }), TEST_ENV, ctxOld);
    await ctxOld.flush();
    assert.equal(resOld.status, 200);
    const bodyOld = await resOld.json();
    assert.equal(bodyOld.status, false);
    assert.equal(bodyOld.update_required, true);
    assert.equal(bodyOld.force_update, true);
    assert.equal(bodyOld.data.download_url, 'https://greenvest.shop/loader-v2.6.zip');
    assert.equal(rpcCalls, 1);
  });

  test('KeyAuth per-app strict mode blocks older builds per app without affecting optional apps', async () => {
    const { default: freshWorker } = await import(`./worker.js?strictmode=${Date.now()}`);
    let rpcCalls = 0;
    const strictSecret = computeAppSecret('Strict Tool');
    const optSecret = computeAppSecret('Optional Tool');

    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes('registered_apps')) {
        return makeRegisteredAppsResponse([
          { id: 'strict_tool', name: 'Strict Tool', secret: strictSecret, status: 'ACTIVE', version: '3.0.0', min_version: '2.0.0', version_mode: 'strict', force_update: true },
          { id: 'opt_tool', name: 'Optional Tool', secret: optSecret, status: 'ACTIVE', version: '3.0.0', min_version: '3.0.0', version_mode: 'optional', force_update: false }
        ]);
      }
      if (target.includes('sovereign_security_policy')) {
        return makePolicyResponse({ apk_force_update: false });
      }
      if (target.includes('rpc_rymon_verify_license')) {
        rpcCalls += 1;
        return new Response(JSON.stringify({ valid: true, key: 'RYMON-KEY-1', game: 'Optional Tool', status: 'ACTIVE' }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    };

    const resStrictOld = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_key: 'RYMON-KEY-1', serial: 'HWID-1', app: 'Strict Tool', secret: strictSecret, version: '2.9.0' })
    }), TEST_ENV, createExecCtx());
    const strictBody = await resStrictOld.json();
    assert.equal(strictBody.status, false);
    assert.equal(strictBody.force_update, true);
    assert.equal(rpcCalls, 0);

    const resOptOld = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_key: 'RYMON-KEY-1', serial: 'HWID-1', app: 'Optional Tool', secret: optSecret, version: '1.0.0' })
    }), TEST_ENV, createExecCtx());
    const optBody = await resOptOld.json();
    assert.equal(optBody.status, true);
    assert.equal(optBody.data.update_required, true);
    assert.equal(optBody.data.force_update, false);
    assert.equal(rpcCalls, 1);
  });

  test('Edge mode=version checks app version and maintenance with 0 Supabase RPC calls', async () => {
    const { default: freshWorker } = await import(`./worker.js?edgemode=${Date.now()}`);
    let rpcCalls = 0;
    let appState = { id: 'edge_app', name: 'Edge App', secret: computeAppSecret('Edge App'), status: 'ACTIVE', version: '1.2.0', min_version: '1.0.0', version_mode: 'minimum', force_update: true };

    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes('registered_apps')) {
        return makeRegisteredAppsResponse([appState]);
      }
      if (target.includes('sovereign_security_policy')) {
        return makePolicyResponse({ apk_force_update: false });
      }
      rpcCalls += 1;
      throw new Error(`mode=version must never call Supabase RPCs: ${target}`);
    };

    const resPass = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'version', app: 'Edge App', secret: appState.secret, version: '1.1.0' })
    }), TEST_ENV, createExecCtx());
    assert.equal(resPass.status, 200);
    const bodyPass = await resPass.json();
    assert.equal(bodyPass.status, true);
    assert.equal(bodyPass.edge_only, true);
    assert.equal(bodyPass.data.update_required, true);
    assert.equal(bodyPass.data.force_update, false);

    const resFail = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'version', app: 'Edge App', secret: appState.secret, version: '0.9.0' })
    }), TEST_ENV, createExecCtx());
    assert.equal(resFail.status, 200);
    const bodyFail = await resFail.json();
    assert.equal(bodyFail.status, false);
    assert.equal(bodyFail.force_update, true);
    assert.equal(rpcCalls, 0);
  });

  test('Fails closed with 503 when min_version in minimum mode is malformed', async () => {
    const { default: freshWorker } = await import(`./worker.js?badminver=${Date.now()}`);
    const secret = computeAppSecret('Min Bad App');
    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes('registered_apps')) {
        return makeRegisteredAppsResponse([
          { id: 'min_bad', name: 'Min Bad App', secret, status: 'ACTIVE', version: '2.0.0', min_version: '1.5-', version_mode: 'minimum', force_update: true }
        ]);
      }
      if (target.includes('sovereign_security_policy')) {
        return makePolicyResponse({ apk_force_update: false });
      }
      throw new Error(`Unexpected RPC call: ${target}`);
    };

    const res = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_key: 'RYMON-1', serial: 'HWID-1', app: 'Min Bad App', secret, version: '2.0.0' })
    }), TEST_ENV, createExecCtx());
    assert.equal(res.status, 503);
  });

  test('Global external kernal apk_force_update does NOT block newly added custom apps', async () => {
    const { default: freshWorker } = await import(`./worker.js?customiso=${Date.now()}`);
    const customSecret = computeAppSecret('Brand New Tool');
    let rpcCalls = 0;

    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes('registered_apps')) {
        return makeRegisteredAppsResponse([
          { id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'ACTIVE', version: '2.6.0' },
          { id: 'brand_new_tool', name: 'Brand New Tool', secret: customSecret, status: 'ACTIVE', version: '2.0.0' }
        ]);
      }
      if (target.includes('sovereign_security_policy')) {
        return makePolicyResponse({
          apk_force_update: true,
          apk_latest_version: '2.6.0',
          apk_release_notes: 'external kernal release note'
        });
      }
      if (target.includes('rpc_rymon_verify_license')) {
        rpcCalls += 1;
        return new Response(JSON.stringify({ valid: true, key: 'RYMON-TOOL-1', game: 'Brand New Tool', status: 'ACTIVE' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    };

    const res = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_key: 'RYMON-TOOL-1', serial: 'HWID-1', app: 'Brand New Tool', secret: customSecret, version: '1.0.0' })
    }), TEST_ENV, createExecCtx());
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, true);
    assert.equal(body.data.version_mode, 'optional');
    assert.equal(body.data.force_update, false);
    assert.equal(body.data.release_notes, '');
    assert.equal(rpcCalls, 1);
  });

  test('Explicit external kernal minimum mode without min_version ignores legacy policy.apk_min_version', async () => {
    const { default: freshWorker } = await import(`./worker.js?expmin=${Date.now()}`);
    let rpcCalls = 0;

    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes('registered_apps')) {
        return makeRegisteredAppsResponse([
          { id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'ACTIVE', version: '3.0.0', version_mode: 'minimum' }
        ]);
      }
      if (target.includes('sovereign_security_policy')) {
        return makePolicyResponse({
          apk_force_update: true,
          apk_latest_version: '3.0.0',
          apk_min_version: '1.0.0'
        });
      }
      rpcCalls += 1;
      throw new Error(`Unexpected RPC call: ${target}`);
    };

    const res = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_key: 'RYMON-1', serial: 'HWID-1', app: FF_APP, secret: FF_SECRET, version: '2.0.0' })
    }), TEST_ENV, createExecCtx());
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, false);
    assert.equal(body.force_update, true);
    assert.equal(body.data.min_version, '3.0.0');
    assert.equal(rpcCalls, 0);
  });

  test('Overflow bucket preserves count when primary map capacity opens up mid-window', async () => {
    const realNow = Date.now;
    let fakeNow = realNow();
    Date.now = () => fakeNow;
    try {
      const { default: freshWorker } = await import(`./worker.js?ovpromote=${realNow()}`);
      // Fill primary map (2000 buckets) at t=0
      for (let i = 0; i < 2000; i++) {
        await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
          method: 'POST',
          headers: { 'cf-connecting-ip': `198.18.${Math.floor(i / 256)}.${i % 256}`, 'Content-Type': 'application/json' },
          body: '{}'
        }), {}, createExecCtx());
      }

      // At t=30s, ovIp exhausts its 45 requests inside overflow slot
      fakeNow += 30_000;
      const ovIp = '203.0.113.222';
      for (let i = 0; i < 45; i++) {
        const res = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
          method: 'POST',
          headers: { 'cf-connecting-ip': ovIp, 'Content-Type': 'application/json' },
          body: '{}'
        }), {}, createExecCtx());
        assert.notEqual(res.status, 429);
      }

      // At t=61s, primary t=0 buckets expire and prune; ovIp's overflow window (t=30..90s) is still live!
      fakeNow += 31_000;
      const req46 = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
        method: 'POST',
        headers: { 'cf-connecting-ip': ovIp, 'Content-Type': 'application/json' },
        body: '{}'
      }), {}, createExecCtx());
      assert.equal(req46.status, 429);
    } finally {
      Date.now = realNow;
    }
  });

  test('Legacy primary app fallback with apk_min_version < apk_latest_version allows min version and blocks older', async () => {
    const { default: freshWorker } = await import(`./worker.js?minfallback=${Date.now()}`);
    let rpcCalls = 0;

    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes('registered_apps')) {
        return makeRegisteredAppsResponse([
          { id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'ACTIVE', version: '2.5.0' }
        ]);
      }
      if (target.includes('sovereign_security_policy')) {
        return makePolicyResponse({
          apk_force_update: true,
          apk_latest_version: '2.6',
          apk_min_version: '2.5',
          apk_release_notes: 'Patch v2.6 available'
        });
      }
      if (target.includes('rpc_rymon_verify_license')) {
        rpcCalls += 1;
        return new Response(JSON.stringify({ valid: true, key: 'RYMON-1', game: FF_APP, status: 'ACTIVE' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    };

    const allowedRes = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_key: 'RYMON-1', serial: 'HWID-1', app: FF_APP, secret: FF_SECRET, version: '2.5' })
    }), TEST_ENV, createExecCtx());
    assert.equal(allowedRes.status, 200);
    const allowedBody = await allowedRes.json();
    assert.equal(allowedBody.status, true);
    assert.equal(allowedBody.data.update_required, true);
    assert.equal(allowedBody.data.force_update, false);
    assert.equal(allowedBody.data.version_mode, 'minimum');
    assert.equal(allowedBody.data.min_version, '2.5');
    assert.equal(rpcCalls, 1);

    const blockedRes = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_key: 'RYMON-1', serial: 'HWID-1', app: FF_APP, secret: FF_SECRET, version: '2.4' })
    }), TEST_ENV, createExecCtx());
    assert.equal(blockedRes.status, 200);
    const blockedBody = await blockedRes.json();
    assert.equal(blockedBody.status, false);
    assert.equal(blockedBody.update_required, true);
    assert.equal(blockedBody.force_update, true);
    assert.equal(rpcCalls, 1);
  });

  test('Strict v1.0.0 -> v1.1.1 enforcement blocks old 1.0/1.0.0 & missing version per app with isolated custom apps', async () => {
    const { default: freshWorker } = await import(`./worker.js?strict100=${Date.now()}`);
    let rpcCalls = 0;
    const customSecret = computeAppSecret('Private Mod');
    let customVersion = '1.0.0';

    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes('registered_apps')) {
        return makeRegisteredAppsResponse([
          { id: 'external_kernal_qr5v', name: FF_APP, secret: FF_SECRET, status: 'ACTIVE', version: '2.0.0', min_version: '2.0.0', version_mode: 'strict', force_update: true },
          { id: 'private_mod', name: 'Private Mod', secret: customSecret, status: 'ACTIVE', version: customVersion, min_version: customVersion, version_mode: 'strict', force_update: true }
        ]);
      }
      if (target.includes('sovereign_security_policy')) {
        return makePolicyResponse({
          apk_force_update: true,
          apk_latest_version: '2.0.0',
          apk_min_version: '2.0.0',
          apk_release_notes: 'Strict v2.0.0'
        });
      }
      if (target.includes('rpc_rymon_verify_license')) {
        rpcCalls += 1;
        return new Response(JSON.stringify({ valid: true, key: 'RYMON-MOD-1', game: 'Private Mod', status: 'ACTIVE' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    };

    // Custom app at 1.0.0 allows 1.0.0 even while external kernal is at strict 2.0.0, and rejects blank version
    const ok100 = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_key: 'RYMON-MOD-1', serial: 'HWID-1', app: 'Private Mod', secret: customSecret, version: '1.0.0' })
    }), TEST_ENV, createExecCtx());
    assert.equal((await ok100.json()).status, true);
    assert.equal(rpcCalls, 1);

    const blankBlocked = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_key: 'RYMON-MOD-1', serial: 'HWID-1', app: 'Private Mod', secret: customSecret })
    }), TEST_ENV, createExecCtx());
    const blankBody = await blankBlocked.json();
    assert.equal(blankBody.status, false);
    assert.equal(blankBody.force_update, true);
    assert.equal(rpcCalls, 1);

    // After bumping custom app to 1.1.1 in a fresh cache window, old 1.0 & 1.0.0 builds are blocked immediately
    customVersion = '1.1.1';
    const { default: updatedWorker } = await import(`./worker.js?strict111=${Date.now()}`);
    const oldBlocked = await updatedWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_key: 'RYMON-MOD-1', serial: 'HWID-1', app: 'Private Mod', secret: customSecret, version: '1.0' })
    }), TEST_ENV, createExecCtx());
    const oldBody = await oldBlocked.json();
    assert.equal(oldBody.status, false);
    assert.equal(oldBody.update_required, true);
    assert.equal(oldBody.force_update, true);
    assert.equal(rpcCalls, 1);

    const ok111 = await updatedWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_key: 'RYMON-MOD-1', serial: 'HWID-1', app: 'Private Mod', secret: customSecret, version: '1.1.1' })
    }), TEST_ENV, createExecCtx());
    assert.equal((await ok111.json()).status, true);
    assert.equal(rpcCalls, 2);
  });
});

describe('Edge Gateway AI Copilot Mode (Gemini + Workers AI Fallback)', () => {
  test('rejects unauthenticated AI calls cleanly without calling upstream AI', async () => {
    let fetchCalled = false;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      fetchCalled = true;
      return new Response('{}', { status: 200 });
    };
    try {
      const res = await worker.fetch(new Request('https://greenvest.shop/connect?mode=ai', {
        method: 'POST',
        headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'ai', prompt: 'Mint 1 key' })
      }), TEST_ENV, createExecCtx());
      assert.equal(res.status, 401);
      assert.equal(fetchCalled, false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('rejects invalid sessions or streamer role for AI requests', async () => {
    const origFetch = globalThis.fetch;
    let upstreamCount = 0;
    globalThis.fetch = async (url) => {
      upstreamCount += 1;
      if (String(url).includes('rpc_rymon_get_account')) {
        return new Response(JSON.stringify({
          found: true,
          auth_error: false,
          username: 'viewer1',
          role: 'streamer',
          status: 'ACTIVE'
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected upstream call: ${url}`);
    };
    try {
      const res = await worker.fetch(new Request('https://greenvest.shop/connect?mode=ai', {
        method: 'POST',
        headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json', 'X-Session-Token': 'tok-streamer' },
        body: JSON.stringify({
          mode: 'ai',
          username: 'viewer1',
          prompt: 'How many keys exist?'
        })
      }), TEST_ENV, createExecCtx());
      assert.equal(res.status, 403);
      assert.equal(upstreamCount, 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('uses Gemini Interactions API first and extracts structured proposal JSON', async () => {
    const origFetch = globalThis.fetch;
    let geminiHeaders = null;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('rpc_rymon_get_account')) {
        return new Response(JSON.stringify({
          found: true,
          auth_error: false,
          username: 'debajoyti',
          role: 'owner',
          status: 'ACTIVE'
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('generativelanguage.googleapis.com/v1beta/interactions')) {
        geminiHeaders = init?.headers;
        return new Response(JSON.stringify({
          steps: [
            { type: 'thought', content: [{ type: 'text', text: 'thinking' }] },
            {
              type: 'model_output',
              content: [{
                type: 'text',
                text: JSON.stringify({
                  reply: 'Ready to mint 3 keys for external kernal.',
                  proposal: {
                    action: 'mint_keys',
                    title: 'Mint 3× 7 Days external kernal',
                    summary: 'Generate 3 keys for 7 Days',
                    riskLevel: 'moderate',
                    params: { game: 'external kernal', duration: '7 Days', quantity: 3, devicesMax: 1 }
                  }
                })
              }]
            }
          ]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    };
    try {
      const res = await worker.fetch(new Request('https://greenvest.shop/connect?mode=ai', {
        method: 'POST',
        headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json', 'X-Session-Token': 'owner-sess-1' },
        body: JSON.stringify({
          mode: 'ai',
          username: 'debajoyti',
          prompt: 'Mint 3 external kernal 7 day keys'
        })
      }), { ...TEST_ENV, GEMINI_API_KEY: 'test-gemini-key-only' }, createExecCtx());
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.status, true);
      assert.equal(data.provider, 'gemini');
      assert.equal(data.model, 'gemini-4-hydrogen');
      assert.equal(data.proposal?.action, 'mint_keys');
      assert.equal(geminiHeaders?.['x-goog-api-key'], 'test-gemini-key-only');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('falls back to Cloudflare Workers AI when Gemini returns 429 and enforces reseller RBAC', async () => {
    const origFetch = globalThis.fetch;
    let cfCalled = false;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('rpc_rymon_get_account')) {
        return new Response(JSON.stringify({
          found: true,
          auth_error: false,
          username: 'vivek',
          role: 'reseller',
          status: 'ACTIVE',
          expires_at: '2099-01-01T00:00:00Z'
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('generativelanguage.googleapis.com/v1beta/interactions')) {
        return new Response('Rate limited', { status: 429 });
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    };
    const mockEnv = {
      ...TEST_ENV,
      GEMINI_API_KEY: 'test-gemini-key-only',
      AI: {
        async run() {
          cfCalled = true;
          return {
            response: JSON.stringify({
              reply: 'Attempting update',
              proposal: {
                action: 'update_app_version',
                title: 'Update external kernal',
                summary: 'Update app',
                riskLevel: 'high',
                params: { appName: 'external kernal', version: '2.0.0' }
              }
            })
          };
        }
      }
    };
    try {
      const res = await worker.fetch(new Request('https://greenvest.shop/connect?mode=ai', {
        method: 'POST',
        headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json', 'X-Session-Token': 'reseller-sess-1' },
        body: JSON.stringify({
          mode: 'ai',
          username: 'vivek',
          prompt: 'Update external kernal to 2.0.0'
        })
      }), mockEnv, createExecCtx());
      assert.equal(res.status, 200);
      assert.equal(cfCalled, true);
      const data = await res.json();
      assert.equal(data.status, true);
      assert.equal(data.provider, 'cloudflare-ai');
      assert.equal(data.proposal, null);
      assert.match(data.reply, /Root Owner/i);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('preserves AiContextSummary fields forwarded to AI provider', async () => {
    const origFetch = globalThis.fetch;
    let capturedInput = null;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('rpc_rymon_get_account')) {
        return new Response(JSON.stringify({
          found: true,
          auth_error: false,
          username: 'debajoyti',
          role: 'owner',
          is_root_owner: true,
          status: 'ACTIVE'
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('generativelanguage.googleapis.com/v1beta/interactions')) {
        const body = JSON.parse(String(init?.body || '{}'));
        capturedInput = JSON.parse(String(body.input || '{}'));
        return new Response(JSON.stringify({
          output_text: JSON.stringify({ reply: 'All stats checked.', proposal: null })
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    };
    try {
      const res = await worker.fetch(new Request('https://greenvest.shop/connect?mode=ai', {
        method: 'POST',
        headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json', 'X-Session-Token': 'owner-sess-ctx' },
        body: JSON.stringify({
          mode: 'ai',
          username: 'debajoyti',
          prompt: 'Check balance and expiring users',
          context: {
            walletBalance: 4200,
            accounts: [{ username: 'r1', role: 'reseller' }],
            expiringUsersSoon: [{ username: 'r1', role: 'reseller', expiresAt: '2027-01-03T00:00:00Z', hoursLeft: 12 }],
            sampleKeys: [{ licenseKey: 'RYM-1' }],
            injectedUnknownKey: 'should-be-dropped'
          }
        })
      }), { ...TEST_ENV, GEMINI_API_KEY: 'test-gemini-key-only' }, createExecCtx());
      assert.equal(res.status, 200);
      assert.equal(capturedInput?.dashboardContext?.walletBalance, 4200);
      assert.equal(capturedInput?.dashboardContext?.accounts?.length, 1);
      assert.equal(capturedInput?.dashboardContext?.expiringUsersSoon?.length, 1);
      assert.equal(capturedInput?.dashboardContext?.sampleKeys?.length, 1);
      assert.equal('injectedUnknownKey' in (capturedInput?.dashboardContext || {}), false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('strips unexpected secret fields returned by rpc_rymon_public_boot_config', async () => {
    const { default: freshWorker } = await import(`./worker.js?bootstrip=${Date.now()}`);
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url).includes('rpc_rymon_public_boot_config')) {
        return new Response(JSON.stringify({
          apps: [{ id: 'app_1', name: 'Test App', status: 'ACTIVE', version: '1.2.0', secret: 'MUST_NOT_LEAK' }],
          policy: { apk_force_update: true, apk_latest_version: '1.2.0', private_note: 'secret' }
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };
    try {
      const res = await freshWorker.fetch(new Request('https://greenvest.shop/connect?action=config', {
        method: 'GET',
        headers: { 'cf-connecting-ip': nextIp() }
      }), TEST_ENV, createExecCtx());
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal('secret' in data.apps[0], false);
      assert.equal('private_note' in data.policy, false);
      assert.equal(data.apps[0].name, 'Test App');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('Server-side offsets & ECDSA-P256 signed auth envelope', () => {
  const originalFetch = globalThis.fetch;
  const originalCachesDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  const { publicKey: testPubKey, privateKey: testPrivKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1'
  });
  const testPrivJwk = JSON.stringify(testPrivKey.export({ format: 'jwk' }));
  const testOffsets = {
    external_kernal_qr5v: {
      '1.0.0': { GameFacade: '0xAACF380', HWBP_X_A: '0x72F4F18', HWBP_Y_A: '0x80164C4' }
    },
    ff_india: {
      '1.0.0': { GameFacade: '0xA973748' }
    }
  };
  const customAppSecret = computeAppSecret('Other Tool');
  const testApps = [
    {
      id: 'external_kernal_qr5v',
      name: 'external kernal',
      status: 'ACTIVE',
      secret: FF_SECRET,
      version: '1.0.0',
      min_version: '1.0.0',
      version_mode: 'strict',
      force_update: true
    },
    {
      id: 'other_tool',
      name: 'Other Tool',
      status: 'ACTIVE',
      secret: customAppSecret,
      version: '1.0.0',
      min_version: '1.0.0',
      version_mode: 'strict',
      force_update: true
    }
  ];

  function decryptOffsets(offsetsEnc, { appSecret, verifiedKey, serial, nonce, appName }) {
    const parts = offsetsEnc.split('.');
    assert.equal(parts.length, 3);
    const iv = Buffer.from(parts[0], 'base64');
    const ct = Buffer.from(parts[1], 'base64');
    const tag = Buffer.from(parts[2], 'base64');
    const key = crypto.createHash('sha256').update(`${appSecret}|${verifiedKey}|${serial}|${nonce}`).digest();
    const aad = Buffer.from(`v1|${nonce}|${verifiedKey}|${serial}|${appName}`);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return JSON.parse(Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8'));
  }

  function verifySignature(data, nonce, serial) {
    const offsetsDigestHex = data.offsets_enc
      ? crypto.createHash('sha256').update(data.offsets_enc).digest('hex')
      : '';
    const msg = buildCanonicalAuthMessage({
      nonce,
      verifiedKey: String(data.key || '').trim().toUpperCase(),
      serial,
      appName: String(data.app || '').trim(),
      expStr: String(data.expiry || 'Never'),
      serverNow: String(data.server_now || ''),
      offsetsDigestHex
    });
    return crypto.verify(
      'sha256',
      Buffer.from(msg),
      testPubKey,
      Buffer.from(data.auth_sig, 'base64')
    );
  }

  beforeEach(() => {
    Object.defineProperty(globalThis, 'caches', {
      configurable: true,
      writable: true,
      value: { default: createMockCache() }
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalCachesDescriptor) {
      Object.defineProperty(globalThis, 'caches', originalCachesDescriptor);
    } else {
      delete globalThis.caches;
    }
  });

  test('lookupAppOffsets strictly isolates by app id and exact version', () => {
    const env = { APP_OFFSETS_JSON: JSON.stringify(testOffsets) };
    assert.deepEqual(lookupAppOffsets(env, { id: 'external_kernal_qr5v', name: 'external kernal' }, '1.0.0'), testOffsets.external_kernal_qr5v['1.0.0']);
    assert.deepEqual(lookupAppOffsets(env, { id: 'external_kernal_qr5v', name: 'external kernal' }, 'v1.0.0'), testOffsets.external_kernal_qr5v['1.0.0']);
    assert.equal(lookupAppOffsets(env, { id: 'external_kernal_qr5v', name: 'external kernal' }, '1.0.1'), null);
    assert.equal(lookupAppOffsets(env, { id: 'other_tool', name: 'Other Tool' }, '1.0.0'), null);
    assert.equal(lookupAppOffsets(env, { id: '__proto__', name: '__proto__' }, '1.0.0'), null);
    assert.equal(lookupAppOffsets(env, { id: 'external_kernal_qr5v', name: 'external kernal' }, ''), null);
  });

  test('ecdsaRawToDer produces valid DER signature bytes with leading-zero/sign handling', () => {
    const raw = new Uint8Array(64);
    raw[0] = 0x80; // forces 0x00 sign pad
    raw[32] = 0x00;
    raw[33] = 0x01; // strips leading zero
    const der = ecdsaRawToDer(raw);
    assert.equal(der[0], 0x30);
    assert.equal(der[2], 0x02);
    assert.equal(der[3], 33);
    assert.equal(der[4], 0x00);
    assert.equal(der[5], 0x80);
  });

  test('delivers encrypted & signed offsets only on full valid login for matching app', async () => {
    const { default: freshWorker } = await import(`./worker.js?offsets=${Date.now()}`);
    const nonce = '0123456789abcdef0123456789abcdef';
    const serial = 'android_id:1234567890abcdef';
    const serverNow = '2026-12-19T05:00:00.000Z';
    const expiresAt = '2027-01-19T05:00:00.000Z';
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('key=eq.registered_apps')) return makeRegisteredAppsResponse(testApps);
      if (u.includes('key=eq.sovereign_security_policy')) {
        return makePolicyResponse({ apk_latest_version: '1.0.0', apk_min_version: '1.0.0', apk_force_update: true });
      }
      if (u.includes('rpc_rymon_verify_license') || u.includes('rpc_rymon_check_status')) {
        const bodyGame = u.includes('check') ? 'external kernal' : 'external kernal';
        return new Response(JSON.stringify({
          valid: true,
          key: 'RYM-TEST-1234',
          game: bodyGame,
          status: 'ACTIVE',
          expires_at: expiresAt,
          server_now: serverNow,
          devices_used: 1,
          devices_max: 1
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected URL: ${u}`);
    };
    const env = {
      ...TEST_ENV,
      APP_OFFSETS_JSON: JSON.stringify(testOffsets),
      AUTH_SIGNING_KEY_JWK: testPrivJwk
    };

    // 1. Full login for external_kernal_qr5v -> receives AES-GCM offsets_enc + valid ECDSA auth_sig
    const loginRes = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_key: 'rym-test-1234',
        serial,
        app: FF_APP,
        secret: FF_SECRET,
        version: '1.0.0',
        nonce
      })
    }), env, createExecCtx());
    assert.equal(loginRes.status, 200);
    const loginJson = await loginRes.json();
    assert.equal(loginJson.status, true);
    assert.ok(loginJson.data.offsets_enc);
    assert.ok(loginJson.data.auth_sig);
    assert.equal(verifySignature(loginJson.data, nonce, serial), true);
    assert.equal(verifySignature({ ...loginJson.data, expiry: '2099-01-01T00:00:00.000Z' }, nonce, serial), false);
    const decrypted = decryptOffsets(loginJson.data.offsets_enc, {
      appSecret: FF_SECRET,
      verifiedKey: 'RYM-TEST-1234',
      serial,
      nonce,
      appName: FF_APP
    });
    assert.deepEqual(decrypted, testOffsets.external_kernal_qr5v['1.0.0']);
    assert.throws(() => decryptOffsets(loginJson.data.offsets_enc, {
      appSecret: FF_SECRET,
      verifiedKey: 'RYM-TEST-1234',
      serial: 'android_id:wrongdevice',
      nonce,
      appName: FF_APP
    }));

    // 2. Heartbeat mode=check -> valid auth_sig, NO offsets_enc leaked
    const checkNonce = 'fedcba9876543210fedcba9876543210';
    const checkRes = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_key: 'rym-test-1234',
        serial,
        app: FF_APP,
        secret: FF_SECRET,
        version: '1.0.0',
        nonce: checkNonce,
        mode: 'check'
      })
    }), env, createExecCtx());
    assert.equal(checkRes.status, 200);
    const checkJson = await checkRes.json();
    assert.equal(checkJson.data.offsets_enc, undefined);
    assert.equal(verifySignature(checkJson.data, checkNonce, serial), true);

    // 3. Other app without offsets -> NO offsets_enc leaked
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('key=eq.registered_apps')) return makeRegisteredAppsResponse(testApps);
      if (u.includes('key=eq.sovereign_security_policy')) {
        return makePolicyResponse({ apk_latest_version: '1.0.0', apk_min_version: '1.0.0', apk_force_update: true });
      }
      if (u.includes('rpc_rymon_verify_license')) {
        return new Response(JSON.stringify({
          valid: true,
          key: 'RYM-OTHER-1',
          game: 'Other Tool',
          status: 'ACTIVE',
          expires_at: expiresAt,
          server_now: serverNow,
          devices_used: 1,
          devices_max: 1
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected URL: ${u}`);
    };
    const otherRes = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_key: 'rym-other-1',
        serial,
        app: 'Other Tool',
        secret: customAppSecret,
        version: '1.0.0',
        nonce
      })
    }), env, createExecCtx());
    assert.equal(otherRes.status, 200);
    const otherJson = await otherRes.json();
    assert.equal(otherJson.data.offsets_enc, undefined);
    assert.equal(verifySignature(otherJson.data, nonce, serial), true);

    // 4. Edge mode=version -> NEVER returns offsets_enc or auth_sig
    const verRes = await freshWorker.fetch(new Request('https://greenvest.shop/connect', {
      method: 'POST',
      headers: { 'cf-connecting-ip': nextIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        app: FF_APP,
        secret: FF_SECRET,
        version: '1.0.0',
        nonce,
        mode: 'version'
      })
    }), env, createExecCtx());
    assert.equal(verRes.status, 200);
    const verJson = await verRes.json();
    assert.equal(verJson.data.offsets_enc, undefined);
    assert.equal(verJson.data.auth_sig, undefined);
  });
});
