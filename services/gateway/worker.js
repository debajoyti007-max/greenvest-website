const SUPABASE_URL = 'https://zvjqpigduyvczidzafus.supabase.co';
const SUPABASE_VERIFY_RPC = `${SUPABASE_URL}/rest/v1/rpc/rpc_rymon_verify_license`;
const SUPABASE_CHECK_RPC = `${SUPABASE_URL}/rest/v1/rpc/rpc_rymon_check_status`;
const SUPABASE_BOOT_RPC = `${SUPABASE_URL}/rest/v1/rpc/rpc_rymon_public_boot_config`;
const SUPABASE_ACCOUNT_RPC = `${SUPABASE_URL}/rest/v1/rpc/rpc_rymon_get_account`;
const GEMINI_INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const GEMINI_DEFAULT_MODEL = 'gemini-4-hydrogen';
const WORKERS_AI_DEFAULT_MODEL = '@cf/meta/llama-3.1-8b-instruct';

const CONFIG_TTL_SECONDS = 120;
const APPS_MISS_REFRESH_COOLDOWN_MS = 15_000;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQ = 45;
const RATE_LIMIT_MAX_BUCKETS = 2000;
const AI_RATE_LIMIT_MAX_REQ = 15;
const AI_RATE_LIMIT_MAX_BUCKETS = 500;
const MAX_BODY_BYTES = 8192;
const MAX_AI_BODY_BYTES = 24_576;
const UPSTREAM_TIMEOUT_MS = 10_000;
const AI_GEMINI_TIMEOUT_MS = 7_500;
const AI_WORKERS_TIMEOUT_MS = 5_000;
const MAX_STALE_AUTH_MS = 300_000;

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-App-Secret, X-Session-Token',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains'
};

const AI_ALLOWED_ORIGINS = new Set([
  'https://greenvest.shop',
  'https://www.greenvest.shop',
  'http://localhost:3000',
  'http://localhost:5173'
]);

function buildAiCorsHeaders(request) {
  const origin = String(request?.headers?.get('Origin') || '').trim();
  const base = {
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Session-Token',
    'Vary': 'Origin',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  };
  if (origin && AI_ALLOWED_ORIGINS.has(origin)) {
    base['Access-Control-Allow-Origin'] = origin;
  }
  return base;
}

function aiJsonResponse(request, payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...buildAiCorsHeaders(request), ...extraHeaders }
  });
}

const jsonHeaders = {
  ...corsHeaders,
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store'
};

// Isolate-local L1 cache (storing { value, expiresAt }) + Cloudflare caches.default (L2)
const l1Cache = new Map();
const inFlightRefreshes = new Map();
const inFlightRecoveries = new Map();
const inFlightStatusChecks = new Map();
const refreshSeqByKey = new Map();
const publishedSeqByKey = new Map();
const ipRateBuckets = new Map();
const OVERFLOW_BUCKET_SLOTS = 256;
const overflowRateBuckets = new Array(OVERFLOW_BUCKET_SLOTS);
let lastRateSweepMs = 0;
let lastAppsMissRefreshMs = 0;
let inFlightForcedAppsRefresh = null;
let cachedOffsetsRaw = '';
let cachedOffsetsMap = null;
let cachedSigningKeyRaw = '';
let cachedSigningKeyPromise = null;

function isValidClientNonce(nonce) {
  return typeof nonce === 'string' && /^[0-9a-f]{32,64}$/i.test(nonce);
}

function bytesToBase64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < arr.length; i += chunk) {
    binary += String.fromCharCode(...arr.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function sha256Bytes(text) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text))));
}

async function sha256Hex(text) {
  const digest = await sha256Bytes(text);
  let hex = '';
  for (let i = 0; i < digest.length; i += 1) {
    hex += digest[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/** Convert a 64-byte IEEE P1363 ECDSA P-256 signature (r||s) to ASN.1 DER for OpenSSL. */
export function ecdsaRawToDer(rawSig) {
  const bytes = rawSig instanceof Uint8Array ? rawSig : new Uint8Array(rawSig);
  if (bytes.length !== 64) {
    throw new Error('Expected 64-byte P-256 IEEE P1363 signature');
  }
  const encodeInt = (slice) => {
    let start = 0;
    while (start < slice.length - 1 && slice[start] === 0) {
      start += 1;
    }
    const trimmed = slice.subarray(start);
    const needsPad = (trimmed[0] & 0x80) !== 0;
    const out = new Uint8Array(2 + (needsPad ? 1 : 0) + trimmed.length);
    out[0] = 0x02;
    out[1] = (needsPad ? 1 : 0) + trimmed.length;
    if (needsPad) {
      out[2] = 0x00;
      out.set(trimmed, 3);
    } else {
      out.set(trimmed, 2);
    }
    return out;
  };
  const rDer = encodeInt(bytes.subarray(0, 32));
  const sDer = encodeInt(bytes.subarray(32, 64));
  const der = new Uint8Array(2 + rDer.length + sDer.length);
  der[0] = 0x30;
  der[1] = rDer.length + sDer.length;
  der.set(rDer, 2);
  der.set(sDer, 2 + rDer.length);
  return der;
}

function parseOffsetsConfig(env) {
  const raw = env && typeof env.APP_OFFSETS_JSON === 'string' ? env.APP_OFFSETS_JSON.trim() : '';
  if (!raw) return null;
  if (raw === cachedOffsetsRaw && cachedOffsetsMap !== null) {
    return cachedOffsetsMap;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      cachedOffsetsRaw = raw;
      cachedOffsetsMap = null;
      return null;
    }
    cachedOffsetsRaw = raw;
    cachedOffsetsMap = parsed;
    return parsed;
  } catch (err) {
    console.error(JSON.stringify({
      message: 'invalid APP_OFFSETS_JSON secret',
      error: err instanceof Error ? err.message : String(err)
    }));
    cachedOffsetsRaw = raw;
    cachedOffsetsMap = null;
    return null;
  }
}

/** Look up offsets strictly by matchedApp.id (or name if id missing) and exact clientVersion. */
export function lookupAppOffsets(env, matchedApp, clientVersion) {
  const config = parseOffsetsConfig(env);
  if (!config || !matchedApp) return null;
  const appIdKey = String(matchedApp.id || '').trim().toLowerCase();
  const appNameKey = String(matchedApp.name || '').trim().toLowerCase();
  const key = appIdKey || appNameKey;
  if (!key) return null;

  const entry = Object.prototype.hasOwnProperty.call(config, key) ? config[key] : null;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;

  const verRaw = String(clientVersion || '').trim();
  const verNoV = verRaw.replace(/^v/i, '');
  if (!verRaw) return null;

  const verOffsets = Object.prototype.hasOwnProperty.call(entry, verRaw)
    ? entry[verRaw]
    : (Object.prototype.hasOwnProperty.call(entry, verNoV) ? entry[verNoV] : null);
  if (!verOffsets || typeof verOffsets !== 'object' || Array.isArray(verOffsets)) return null;
  if (Object.keys(verOffsets).length === 0) return null;
  return verOffsets;
}

async function getSigningPrivateKey(env) {
  const raw = env && typeof env.AUTH_SIGNING_KEY_JWK === 'string' ? env.AUTH_SIGNING_KEY_JWK.trim() : '';
  if (!raw) return null;
  if (raw === cachedSigningKeyRaw && cachedSigningKeyPromise) {
    return cachedSigningKeyPromise;
  }
  cachedSigningKeyRaw = raw;
  cachedSigningKeyPromise = (async () => {
    try {
      const jwk = JSON.parse(raw);
      return await crypto.subtle.importKey(
        'jwk',
        jwk,
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['sign']
      );
    } catch (err) {
      console.error(JSON.stringify({
        message: 'invalid AUTH_SIGNING_KEY_JWK secret',
        error: err instanceof Error ? err.message : String(err)
      }));
      cachedSigningKeyPromise = null;
      return null;
    }
  })();
  return cachedSigningKeyPromise;
}

export function buildCanonicalAuthMessage({ nonce, verifiedKey, serial, appName, expStr, serverNow, offsetsDigestHex }) {
  return `v1|${nonce}|${verifiedKey}|${serial}|${appName}|${expStr}|${serverNow}|${offsetsDigestHex || ''}`;
}

export async function encryptOffsetsPayload(offsetsObj, { appSecret, verifiedKey, serial, nonce, appName }) {
  const keyBytes = await sha256Bytes(`${appSecret}|${verifiedKey}|${serial}|${nonce}`);
  const cryptoKey = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = new TextEncoder().encode(`v1|${nonce}|${verifiedKey}|${serial}|${appName}`);
  const plaintext = new TextEncoder().encode(JSON.stringify(offsetsObj));
  const combined = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 }, cryptoKey, plaintext)
  );
  const ct = combined.subarray(0, combined.length - 16);
  const tag = combined.subarray(combined.length - 16);
  return `${bytesToBase64(iv)}.${bytesToBase64(ct)}.${bytesToBase64(tag)}`;
}

async function attachSecurityEnvelope(payload, env, { isCheckMode, matchedApp, clientVersion, serial, nonce, appSecret }) {
  if (!payload || !payload.data || !isValidClientNonce(nonce)) {
    return payload;
  }
  const verifiedKey = String(payload.data.key || '').trim().toUpperCase();
  const appName = String(payload.data.app || '').trim();
  const expStr = String(payload.data.expiry || 'Never');
  const serverNow = String(payload.data.server_now || '');

  let offsetsEnc = '';
  if (!isCheckMode) {
    const offsetsObj = lookupAppOffsets(env, matchedApp, clientVersion);
    if (offsetsObj) {
      offsetsEnc = await encryptOffsetsPayload(offsetsObj, {
        appSecret,
        verifiedKey,
        serial,
        nonce,
        appName
      });
      payload.data.offsets_enc = offsetsEnc;
    }
  }

  const signingKey = await getSigningPrivateKey(env);
  if (signingKey) {
    const offsetsDigestHex = offsetsEnc ? await sha256Hex(offsetsEnc) : '';
    const message = buildCanonicalAuthMessage({
      nonce,
      verifiedKey,
      serial,
      appName,
      expStr,
      serverNow,
      offsetsDigestHex
    });
    const rawSig = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      signingKey,
      new TextEncoder().encode(message)
    );
    payload.data.auth_sig = bytesToBase64(ecdsaRawToDer(rawSig));
  }

  return payload;
}

/** Build a JSON response with CORS, security, and default no-store headers. */
function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...jsonHeaders, ...extraHeaders }
  });
}

/** Drain or cancel an unused fetch response body so outgoing socket slots are released. */
async function cancelResponseBody(res) {
  try {
    if (res && res.body && !res.bodyUsed) {
      await res.body.cancel();
    }
  } catch {}
}

/** Strip ASCII control characters and enforce field length bounds. */
function sanitizeField(val, maxLen = 128) {
  if (val === undefined || val === null) return '';
  return Array.from(String(val))
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 32 && code !== 127;
    })
    .join('')
    .trim()
    .slice(0, maxLen);
}

/** Constant-time secret verification over SHA-256 digests. */
export async function safeSecretEquals(provided, expected) {
  const s1 = String(provided || '');
  const s2 = String(expected || '');
  const encoder = new TextEncoder();
  const [h1, h2] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(s1)),
    crypto.subtle.digest('SHA-256', encoder.encode(s2))
  ]);

  let equal;
  if (typeof crypto.subtle.timingSafeEqual === 'function') {
    equal = crypto.subtle.timingSafeEqual(h1, h2);
  } else {
    const b1 = new Uint8Array(h1);
    const b2 = new Uint8Array(h2);
    let diff = b1.length ^ b2.length;
    for (let i = 0; i < b1.length; i++) {
      diff |= b1[i] ^ b2[i];
    }
    equal = diff === 0;
  }
  return s1.length > 0 && s2.length > 0 && equal;
}

/** Extract leading digit string of a version core segment without precision loss. */
function extractDigitPrefix(segment) {
  const match = String(segment || '').match(/^\d+/);
  return match ? match[0] : '0';
}

/** Compare two non-negative base-10 integer strings exactly (arbitrary length). */
function compareDigitStrings(aRaw, bRaw) {
  const a = String(aRaw || '').replace(/^0+(?=\d)/, '') || '0';
  const b = String(bRaw || '').replace(/^0+(?=\d)/, '') || '0';
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** Compare two pre-release identifiers according to SemVer precedence. */
function comparePreRelease(curPre, reqPre) {
  if (!curPre && !reqPre) return 0;
  if (curPre && !reqPre) return -1;
  if (!curPre && reqPre) return 1;

  const aParts = curPre.split('.');
  const bParts = reqPre.split('.');
  const len = Math.max(aParts.length, bParts.length);

  for (let i = 0; i < len; i++) {
    const a = aParts[i];
    const b = bParts[i];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    const aNum = /^\d+$/.test(a);
    const bNum = /^\d+$/.test(b);
    if (aNum && bNum) {
      const diff = compareDigitStrings(a, b);
      if (diff !== 0) return diff;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (a !== b) {
      return a < b ? -1 : 1;
    }
  }
  return 0;
}

/** Validate dot-separated pre-release identifiers (strictly non-empty SemVer tokens). */
function isValidPreRelease(pre) {
  if (!pre) return false;
  return pre.split('.').every((part) => /^[0-9A-Za-z-]+$/.test(part));
}

/** Split a SemVer string into [core, preRelease], rejecting malformed trailing suffixes. */
function splitSemVer(raw) {
  const trimmed = String(raw || '').trim().replace(/^v/i, '');
  const plusIdx = trimmed.indexOf('+');
  const beforeBuild = plusIdx === -1 ? trimmed : trimmed.slice(0, plusIdx);
  const buildMeta = plusIdx === -1 ? '' : trimmed.slice(plusIdx + 1);
  if (plusIdx !== -1 && (!buildMeta || !buildMeta.split('.').every((part) => /^[0-9A-Za-z-]+$/.test(part)))) {
    return ['', ''];
  }
  const dashIdx = beforeBuild.indexOf('-');
  if (dashIdx === -1) return [beforeBuild, ''];
  const core = beforeBuild.slice(0, dashIdx);
  const pre = beforeBuild.slice(dashIdx + 1);
  if (!isValidPreRelease(pre)) {
    return ['', ''];
  }
  return [core, pre];
}

/** Return true when `raw` has a valid SemVer core + optional well-formed pre-release/build suffix. */
function isComparableVersion(raw) {
  const [core] = splitSemVer(raw);
  return /^\d+(?:\.\d+)*$/.test(core);
}

/** Return true when `current` is strictly older than `required` (SemVer-aware). */
export function isVersionOlder(current, required) {
  const [curCore, curPre] = splitSemVer(current);
  const [reqCore, reqPre] = splitSemVer(required);
  if (!curCore || !reqCore) return false;
  if (curCore === reqCore && curPre === reqPre) {
    return false;
  }

  const curParts = curCore.split('.');
  const reqParts = reqCore.split('.');
  const len = Math.max(curParts.length, reqParts.length);

  for (let i = 0; i < len; i++) {
    const diff = compareDigitStrings(extractDigitPrefix(curParts[i]), extractDigitPrefix(reqParts[i]));
    if (diff < 0) return true;
    if (diff > 0) return false;
  }
  return comparePreRelease(curPre, reqPre) < 0;
}

function pruneExpiredRateBuckets(now) {
  lastRateSweepMs = now;
  for (const [k, entry] of ipRateBuckets.entries()) {
    if (now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
      ipRateBuckets.delete(k);
    }
  }
}

function hashRateKey(key) {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h = Math.imul((h ^ key.charCodeAt(i)) | 0, 0x01000193) >>> 0;
  }
  return h % OVERFLOW_BUCKET_SLOTS;
}

/** Best-effort isolate-local per-IP fixed-window rate limiter that preserves all live buckets cleanly. */
function isRateLimited(ip) {
  const now = Date.now();
  const key = ip || 'unknown';
  const existing = ipRateBuckets.get(key);

  if (existing && now - existing.windowStart <= RATE_LIMIT_WINDOW_MS) {
    existing.count += 1;
    return existing.count > RATE_LIMIT_MAX_REQ;
  }

  if (ipRateBuckets.size > 200 && now - lastRateSweepMs > RATE_LIMIT_WINDOW_MS) {
    pruneExpiredRateBuckets(now);
  }

  const slot = hashRateKey(key);
  const ov = overflowRateBuckets[slot];
  const hasLiveOverflow = Boolean(ov && now - ov.windowStart <= RATE_LIMIT_WINDOW_MS);

  if (ipRateBuckets.size >= RATE_LIMIT_MAX_BUCKETS) {
    pruneExpiredRateBuckets(now);
    if (ipRateBuckets.size >= RATE_LIMIT_MAX_BUCKETS) {
      // Never evict live per-IP buckets; track overflow traffic in bounded sharded window slots.
      if (hasLiveOverflow) {
        ov.count += 1;
        return ov.count > RATE_LIMIT_MAX_REQ;
      }
      overflowRateBuckets[slot] = { windowStart: now, count: 1 };
      return false;
    }
  }

  // Carry forward live overflow window count when primary-map capacity frees up mid-window.
  if (hasLiveOverflow) {
    ov.count += 1;
    const promoted = { windowStart: ov.windowStart, count: ov.count };
    ipRateBuckets.set(key, promoted);
    return promoted.count > RATE_LIMIT_MAX_REQ;
  }

  ipRateBuckets.set(key, { windowStart: now, count: 1 });
  return false;
}

function getSupabaseSecretKey(env) {
  return env && env.SUPABASE_SECRET_KEY ? String(env.SUPABASE_SECRET_KEY).trim() : '';
}

function buildSupabaseHeaders(env, extraHeaders = {}) {
  const secretKey = getSupabaseSecretKey(env);
  if (!secretKey) {
    throw new Error('SUPABASE_SECRET_KEY binding is missing');
  }
  // Modern sb_secret_* keys authenticate via apikey only (not Authorization: Bearer JWT)
  return {
    'apikey': secretKey,
    'User-Agent': 'Rymon-Edge-Gateway/1.0',
    ...extraHeaders
  };
}

async function supabaseGetConfigRow(key, env) {
  try {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/rymon_system_config?key=eq.${encodeURIComponent(key)}&select=value`,
      {
        headers: buildSupabaseHeaders(env),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
      }
    );
    if (!res.ok) {
      await cancelResponseBody(res);
      return { ok: false, value: null };
    }
    const data = await res.json();
    return {
      ok: true,
      value: Array.isArray(data) && data[0] ? data[0].value : null
    };
  } catch (err) {
    console.error(JSON.stringify({
      message: 'supabase config fetch failed',
      key,
      error: err instanceof Error ? err.message : String(err)
    }));
    return { ok: false, value: null };
  }
}

async function callSupabaseRpc(url, payload, env) {
  return fetch(url, {
    method: 'POST',
    headers: buildSupabaseHeaders(env, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
  });
}

/** Execute and parse an upstream Supabase RPC call cleanly without leaking unread streams. */
async function executeParsedRpc(url, payload, env) {
  let rpcResponse;
  try {
    rpcResponse = await callSupabaseRpc(url, payload, env);
  } catch (err) {
    return { transportError: err instanceof Error ? err.message : String(err) };
  }

  if (!rpcResponse.ok) {
    const status = rpcResponse.status;
    await cancelResponseBody(rpcResponse);
    return { httpErrorStatus: status };
  }

  try {
    const rpcResult = await rpcResponse.json();
    return { ok: true, rpcResult };
  } catch (err) {
    return { parseError: err instanceof Error ? err.message : String(err) };
  }
}

/** Deduplicate identical concurrent read-only status/heartbeat checks safely across disconnects. */
async function runCoalescedCheckRpc(dedupeKey, payload, env, ctx) {
  const existing = inFlightStatusChecks.get(dedupeKey);
  if (existing) {
    try {
      return await existing;
    } catch {
      return executeParsedRpc(SUPABASE_CHECK_RPC, payload, env);
    }
  }
  const promise = executeParsedRpc(SUPABASE_CHECK_RPC, payload, env).finally(() => {
    if (inFlightStatusChecks.get(dedupeKey) === promise) {
      inFlightStatusChecks.delete(dedupeKey);
    }
  });
  inFlightStatusChecks.set(dedupeKey, promise);
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(promise.catch(() => {}));
  }
  return promise;
}

function nextCacheSeq(cacheKeyName) {
  const next = (refreshSeqByKey.get(cacheKeyName) || 0) + 1;
  refreshSeqByKey.set(cacheKeyName, next);
  return next;
}

async function publishEdgeCacheEnvelope(cacheKeyName, ttlSeconds, ctx, value, readSeq, useSharedL2 = true) {
  if (readSeq < (publishedSeqByKey.get(cacheKeyName) || 0)) {
    return false;
  }
  publishedSeqByKey.set(cacheKeyName, readSeq);
  const envelope = { value, expiresAt: Date.now() + ttlSeconds * 1000 };
  l1Cache.set(cacheKeyName, envelope);
  const cache = useSharedL2 && typeof caches !== 'undefined' ? caches.default : null;
  if (cache) {
    const cacheReq = new Request(`https://greenvest.shop/__gateway_cache/${cacheKeyName}`);
    const toCache = new Response(JSON.stringify(envelope), {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': `public, max-age=${ttlSeconds}`
      }
    });
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(Promise.resolve(cache.put(cacheReq, toCache)).catch(() => {}));
    } else {
      await cache.put(cacheReq, toCache).catch(() => {});
    }
  }
  return true;
}

function getUsableL1Value(cacheKeyName, allowStale) {
  const entry = l1Cache.get(cacheKeyName);
  if (!entry) return null;
  const now = Date.now();
  if (entry.expiresAt > now) {
    return entry.value;
  }
  if (allowStale && now - entry.expiresAt <= MAX_STALE_AUTH_MS) {
    return entry.value;
  }
  return null;
}

async function runTrackedLoad(cacheKeyName, ttlSeconds, ctx, loaderFn, allowStale, useSharedL2 = true) {
  const readSeq = nextCacheSeq(cacheKeyName);
  try {
    const fresh = await loaderFn();
    if (fresh !== null && fresh !== undefined) {
      const published = await publishEdgeCacheEnvelope(cacheKeyName, ttlSeconds, ctx, fresh, readSeq, useSharedL2);
      if (published) return fresh;
      const newer = getUsableL1Value(cacheKeyName, allowStale);
      return newer !== null && newer !== undefined ? newer : fresh;
    }
  } catch (err) {
    console.error(JSON.stringify({
      message: 'edge cache loader failed',
      cacheKey: cacheKeyName,
      error: err instanceof Error ? err.message : String(err)
    }));
  }
  return null;
}

/**
 * Cache with per-key in-flight deduplication, sequence guard, bounded recovery on
 * owner cancelation, and opt-out of shared L2 for security-sensitive auth config.
 */
async function fetchEdgeCached(
  cacheKeyName,
  ttlSeconds,
  ctx,
  loaderFn,
  options = { allowStale: true, useSharedL2: true }
) {
  const allowStale = options?.allowStale !== false;
  const useSharedL2 = options?.useSharedL2 !== false;
  const l1 = l1Cache.get(cacheKeyName);
  if (l1 && l1.expiresAt > Date.now()) {
    return l1.value;
  }

  const cache = useSharedL2 && typeof caches !== 'undefined' ? caches.default : null;
  const cacheReq = cache ? new Request(`https://greenvest.shop/__gateway_cache/${cacheKeyName}`) : null;

  if (cache && cacheReq) {
    const localPubEpoch = publishedSeqByKey.get(cacheKeyName) || 0;
    try {
      const cachedRes = await cache.match(cacheReq);
      if ((publishedSeqByKey.get(cacheKeyName) || 0) !== localPubEpoch) {
        const localWinner = getUsableL1Value(cacheKeyName, allowStale);
        if (localWinner !== null && localWinner !== undefined) return localWinner;
      }
      if (cachedRes) {
        const envelope = await cachedRes.json();
        if ((publishedSeqByKey.get(cacheKeyName) || 0) !== localPubEpoch) {
          const localWinner = getUsableL1Value(cacheKeyName, allowStale);
          if (localWinner !== null && localWinner !== undefined) return localWinner;
        }
        if (envelope && typeof envelope.expiresAt === 'number' && envelope.expiresAt > Date.now()) {
          l1Cache.set(cacheKeyName, { value: envelope.value, expiresAt: envelope.expiresAt });
          return envelope.value;
        }
      }
    } catch {}
  }

  const existingRefresh = inFlightRefreshes.get(cacheKeyName);
  if (existingRefresh) {
    const joined = await existingRefresh;
    if (joined !== null && joined !== undefined) return joined;
    // Share one bounded recovery fetch across waiting joiners if refresh owner failed/disconnected
    let recoveryPromise = inFlightRecoveries.get(cacheKeyName);
    if (!recoveryPromise) {
      recoveryPromise = runTrackedLoad(cacheKeyName, ttlSeconds, ctx, loaderFn, allowStale, useSharedL2);
      inFlightRecoveries.set(cacheKeyName, recoveryPromise);
    }
    try {
      const recovered = await recoveryPromise;
      if (recovered !== null && recovered !== undefined) return recovered;
    } finally {
      if (inFlightRecoveries.get(cacheKeyName) === recoveryPromise) {
        inFlightRecoveries.delete(cacheKeyName);
      }
    }
    return getUsableL1Value(cacheKeyName, allowStale);
  }

  const refreshPromise = runTrackedLoad(cacheKeyName, ttlSeconds, ctx, loaderFn, allowStale, useSharedL2);
  inFlightRefreshes.set(cacheKeyName, refreshPromise);
  try {
    const fresh = await refreshPromise;
    if (fresh !== null && fresh !== undefined) {
      return fresh;
    }
  } finally {
    if (inFlightRefreshes.get(cacheKeyName) === refreshPromise) {
      inFlightRefreshes.delete(cacheKeyName);
    }
  }

  return getUsableL1Value(cacheKeyName, allowStale);
}

async function getRegisteredApps(ctx, env, forceRefresh = false) {
  if (forceRefresh) {
    if (inFlightForcedAppsRefresh) {
      return inFlightForcedAppsRefresh;
    }
    if (Date.now() - lastAppsMissRefreshMs < APPS_MISS_REFRESH_COOLDOWN_MS) {
      return null;
    }
    lastAppsMissRefreshMs = Date.now();
    const readSeq = nextCacheSeq('registered_apps_v3');
    inFlightForcedAppsRefresh = (async () => {
      const res = await supabaseGetConfigRow('registered_apps', env);
      if (res.ok && Array.isArray(res.value)) {
        const published = await publishEdgeCacheEnvelope('registered_apps_v3', CONFIG_TTL_SECONDS, ctx, res.value, readSeq, false);
        if (published) return res.value;
        const newerL1 = l1Cache.get('registered_apps_v3');
        return newerL1 ? newerL1.value : res.value;
      }
      return null;
    })();
    try {
      return await inFlightForcedAppsRefresh;
    } finally {
      inFlightForcedAppsRefresh = null;
    }
  }

  const apps = await fetchEdgeCached(
    'registered_apps_v3',
    CONFIG_TTL_SECONDS,
    ctx,
    async () => {
      const res = await supabaseGetConfigRow('registered_apps', env);
      if (!res.ok) return null;
      return Array.isArray(res.value) ? res.value : [];
    },
    { allowStale: true, useSharedL2: false }
  );
  return Array.isArray(apps) ? apps : null;
}

async function getSecurityPolicy(ctx, env) {
  const policy = await fetchEdgeCached(
    'security_policy_v3',
    CONFIG_TTL_SECONDS,
    ctx,
    async () => {
      const res = await supabaseGetConfigRow('sovereign_security_policy', env);
      if (!res.ok || !res.value || typeof res.value !== 'object' || Array.isArray(res.value)) {
        return null;
      }
      return res.value;
    },
    { allowStale: false, useSharedL2: false }
  );
  return policy && typeof policy === 'object' && !Array.isArray(policy) ? policy : null;
}

function sanitizePublicBootPayload(apps, policy) {
  const safeApps = (Array.isArray(apps) ? apps : [])
    .map((a) => ({
      id: String(a?.id || ''),
      name: String(a?.name || ''),
      status: String(a?.status || 'ACTIVE'),
      version: String(a?.version || '1.0.0'),
      min_version: String(a?.min_version || ''),
      version_mode: String(a?.version_mode || ''),
      ...(typeof a?.force_update === 'boolean' ? { force_update: a.force_update } : {}),
      download_url: String(a?.download_url || ''),
      announcement: String(a?.announcement || '')
    }))
    .filter((a) => a.name !== '' || a.id !== '');

  const safePolicy = {
    apk_force_update: Boolean(policy?.apk_force_update),
    apk_latest_version: String(policy?.apk_latest_version || ''),
    apk_min_version: String(policy?.apk_min_version || ''),
    apk_release_notes: String(policy?.apk_release_notes || '')
  };

  return { apps: safeApps, policy: safePolicy };
}

async function getSanitizedBootConfig(ctx, env) {
  const boot = await fetchEdgeCached('public_boot_config_v2', CONFIG_TTL_SECONDS, ctx, async () => {
    try {
      const rpcRes = await callSupabaseRpc(SUPABASE_BOOT_RPC, {}, env);
      if (rpcRes.ok) {
        const data = await rpcRes.json();
        if (data && Array.isArray(data.apps)) {
          return sanitizePublicBootPayload(
            data.apps,
            data.policy && typeof data.policy === 'object' ? data.policy : {}
          );
        }
      } else {
        await cancelResponseBody(rpcRes);
      }
    } catch {}

    const [apps, policy] = await Promise.all([getRegisteredApps(ctx, env), getSecurityPolicy(ctx, env)]);
    if (apps === null || policy === null) {
      return null;
    }
    return sanitizePublicBootPayload(apps, policy);
  });

  if (!boot || typeof boot !== 'object') {
    return null;
  }
  return {
    ...boot,
    server_now: new Date().toISOString()
  };
}

/** Stream request body with a strict UTF-8 byte cap before decoding. */
async function readBoundedText(request, maxBytes) {
  if (!request.body) return { ok: true, text: '' };
  const reader = request.body.getReader();
  const chunks = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 413, reason: 'Payload too large' };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400, reason: 'Failed to read request body' };
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(combined) };
}

/** Parse POST JSON or application/x-www-form-urlencoded payload cleanly. */
async function parsePostBody(request, maxBytes = MAX_BODY_BYTES) {
  const contentLength = parseInt(request.headers.get('content-length') || '0', 10);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return { ok: false, status: 413, reason: 'Payload too large' };
  }

  const readRes = await readBoundedText(request, maxBytes);
  if (!readRes.ok) return readRes;

  const rawText = readRes.text;
  if (!rawText.trim()) return { ok: true, body: {} };

  const contentType = (request.headers.get('content-type') || '').toLowerCase();
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 400, reason: 'Request payload must be a JSON object' };
    }
    return { ok: true, body: parsed };
  } catch {
    if (contentType.includes('application/json')) {
      return { ok: false, status: 400, reason: 'Invalid JSON payload' };
    }
    try {
      const params = new URLSearchParams(rawText);
      return { ok: true, body: Object.fromEntries(params.entries()) };
    } catch {
      return { ok: false, status: 400, reason: 'Invalid form payload' };
    }
  }
}

function findMatchedApp(apps, targetApp) {
  const targetLower = targetApp.toLowerCase();
  return apps.find((a) => {
    if (!a) return false;
    const aName = String(a.name || '').trim().toLowerCase();
    const aId = String(a.id || '').trim().toLowerCase();
    return aName === targetLower || aId === targetLower;
  });
}

function resolveAppVersionInfo(matchedApp, policy) {
  const appNameLower = String(matchedApp?.name || '').trim().toLowerCase();
  const appIdLower = String(matchedApp?.id || '').trim().toLowerCase();
  const isPrimaryApk = appIdLower === 'external_kernal_qr5v' || appNameLower === 'external kernal';
  const policyLatest = sanitizeField(policy?.apk_latest_version, 64);
  const policyMin = sanitizeField(policy?.apk_min_version, 64);
  const appVersion = sanitizeField(matchedApp?.version, 64) || '1.0.0';
  const appMinVersion = sanitizeField(matchedApp?.min_version, 64);
  const rawMode = String(matchedApp?.version_mode || '').trim().toLowerCase();
  const hasExplicitAppMode = rawMode === 'optional' || rawMode === 'minimum' || rawMode === 'strict';
  const hasExplicitAppForce = typeof matchedApp?.force_update === 'boolean';

  // Explicit per-app KeyAuth rules override legacy primary-app fallback from securityPolicy.
  const hasExplicitConfig = hasExplicitAppMode || hasExplicitAppForce;
  const currentVersion = (!hasExplicitConfig && isPrimaryApk && policyLatest)
    ? policyLatest
    : appVersion;

  let minVersion = hasExplicitConfig ? appMinVersion : (isPrimaryApk ? policyMin : appMinVersion);
  let versionMode = 'optional';
  let forceUpdate = false;
  let enforcedVersion = currentVersion;

  if (hasExplicitAppMode) {
    versionMode = rawMode;
    forceUpdate = rawMode !== 'optional';
    if (rawMode === 'minimum') {
      enforcedVersion = minVersion || currentVersion;
    }
  } else if (hasExplicitAppForce) {
    forceUpdate = matchedApp.force_update;
    versionMode = forceUpdate
      ? (minVersion && isVersionOlder(minVersion, currentVersion) ? 'minimum' : 'strict')
      : 'optional';
    if (versionMode === 'minimum') {
      enforcedVersion = minVersion;
    }
  } else {
    // Only the primary app (external kernal) inherits global policy.apk_* defaults;
    // every newly added custom KeyAuth app stays isolated in optional mode until configured.
    // When global apk_force_update is active with apk_min_version < apk_latest_version, honor minimum mode.
    forceUpdate = isPrimaryApk ? Boolean(policy?.apk_force_update) : false;
    versionMode = forceUpdate
      ? (minVersion && isVersionOlder(minVersion, currentVersion) ? 'minimum' : 'strict')
      : 'optional';
    enforcedVersion = versionMode === 'minimum' ? minVersion : currentVersion;
  }

  if (!minVersion) {
    minVersion = currentVersion;
  }

  const releaseNotes = sanitizeField(
    isPrimaryApk ? (policy?.apk_release_notes || matchedApp?.announcement) : matchedApp?.announcement,
    512
  );
  return {
    currentVersion,
    minVersion,
    enforcedVersion,
    versionMode,
    releaseNotes,
    forceUpdate
  };
}

function buildValidLicensePayload(rpcResult, { upperKey, targetApp, matchedApp, clientVersion, versionInfo }) {
  const expStr = rpcResult.expires_at || 'Never';
  const appName = rpcResult.game || rpcResult.app || targetApp;
  const serverNow = rpcResult.server_now || new Date().toISOString();
  const info = versionInfo || resolveAppVersionInfo(matchedApp, {});
  const currentVersion = info.currentVersion;
  const updateRequired = Boolean(
    currentVersion && clientVersion && isVersionOlder(clientVersion, currentVersion)
  );
  const devicesUsed = rpcResult.devices_used ?? 1;
  const devicesMax = rpcResult.devices_max ?? rpcResult.max_devices ?? 1;
  const rawGf = String(rpcResult.game_facade || rpcResult.gf || '').trim();
  const gfValue = (!rawGf || rawGf.toUpperCase() === '0XAD68E18') ? '0xAACF380' : rawGf;

  return {
    status: true,
    success: true,
    message: rpcResult.message || 'Key authenticated successfully',
    data: {
      key: rpcResult.key || upperKey,
      EXP: expStr,
      exp: expStr,
      expiry: expStr,
      server_now: serverNow,
      app: appName,
      game: appName,
      plan: rpcResult.plan || '',
      creator: rpcResult.creator || '',
      status: rpcResult.status || 'ACTIVE',
      is_paused: Boolean(rpcResult.is_paused),
      devices_used: devicesUsed,
      devices_max: devicesMax,
      max_devices: devicesMax,
      gf: gfValue,
      game_facade: gfValue,
      current_version: currentVersion,
      min_version: info.minVersion,
      version_mode: info.versionMode,
      update_required: updateRequired,
      force_update: false,
      release_notes: info.releaseNotes,
      download_url: String(matchedApp?.download_url || ''),
      announcement: String(matchedApp?.announcement || '')
    }
  };
}

function buildRejectedLicensePayload(rpcResult) {
  const reason = rpcResult?.error || rpcResult?.message || 'Authentication failed: Invalid key or HWID mismatch';
  const isMaintenance = Boolean(rpcResult?.maintenance);
  return {
    status: false,
    success: false,
    maintenance: isMaintenance,
    is_paused: Boolean(rpcResult?.is_paused),
    is_expired: Boolean(rpcResult?.is_expired),
    reason,
    data: isMaintenance ? { maintenance: true, announcement: String(rpcResult?.announcement || '') } : undefined
  };
}

const aiRateBuckets = new Map();

function isAiRateLimited(bucketKeyRaw) {
  const now = Date.now();
  const bucketKey = String(bucketKeyRaw || 'unknown');
  const existing = aiRateBuckets.get(bucketKey);

  if (existing && now - existing.windowStart <= RATE_LIMIT_WINDOW_MS) {
    existing.count += 1;
    return existing.count > AI_RATE_LIMIT_MAX_REQ;
  }

  if (aiRateBuckets.size >= AI_RATE_LIMIT_MAX_BUCKETS) {
    for (const [k, entry] of aiRateBuckets.entries()) {
      if (now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
        aiRateBuckets.delete(k);
      }
      if (aiRateBuckets.size < AI_RATE_LIMIT_MAX_BUCKETS) break;
    }
    if (aiRateBuckets.size >= AI_RATE_LIMIT_MAX_BUCKETS) {
      // Do not evict live counters when saturated; fail closed for new overflow keys.
      return true;
    }
  }

  aiRateBuckets.set(bucketKey, { windowStart: now, count: 1 });
  return false;
}

function getGeminiApiKey(env) {
  return env && env.GEMINI_API_KEY ? String(env.GEMINI_API_KEY).trim() : '';
}

function extractJsonObjectFromText(rawText) {
  const clean = String(rawText || '').trim();
  if (!clean) return null;
  const fencedMatch = clean.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fencedMatch?.[1] ? fencedMatch[1].trim() : clean;
  try {
    const direct = JSON.parse(candidate);
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return direct;
    }
  } catch {}
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const sliced = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
      if (sliced && typeof sliced === 'object' && !Array.isArray(sliced)) {
        return sliced;
      }
    } catch {}
  }
  return null;
}

function extractGeminiInteractionText(data) {
  if (!data || typeof data !== 'object') return '';
  if (Array.isArray(data.outputs)) {
    const chunks = [];
    for (const out of data.outputs) {
      if (typeof out === 'string') chunks.push(out);
      else if (typeof out?.text === 'string') chunks.push(out.text);
      else if (Array.isArray(out?.content)) {
        for (const c of out.content) {
          if (typeof c?.text === 'string') chunks.push(c.text);
        }
      }
    }
    const joined = chunks.join('\n').trim();
    if (joined) return joined;
  }
  if (Array.isArray(data.steps)) {
    for (let i = data.steps.length - 1; i >= 0; i -= 1) {
      const step = data.steps[i];
      if (!step || step.type === 'thought') continue;
      if (Array.isArray(step.content)) {
        const text = step.content
          .filter((item) => item && (item.type === 'text' || typeof item.text === 'string'))
          .map((item) => String(item.text || ''))
          .join('\n')
          .trim();
        if (text) return text;
      }
      if (typeof step.text === 'string' && step.text.trim()) {
        return step.text.trim();
      }
    }
  }
  return String(data.output_text || data.text || '').trim();
}

function buildAiSystemInstruction() {
  return [
    'You are RYMON AI, the intelligent operations assistant inside RYMON StreamGuard (greenvest.shop).',
    'Understand both English and Hinglish prompts accurately.',
    'Respond with STRICT JSON ONLY (no markdown, no explanation outside JSON) matching this schema:',
    '{"reply":"concise helpful message","proposal":null | {"action":"...","title":"short title","summary":"what will change","riskLevel":"safe|moderate|high","params":{}}}',
    'Allowed proposal.action values and required params:',
    '- navigate_tab: {"tab":"overview|keys|generate|extend|referrals|users|add-balance|advance|apps|connect-api|delete"}',
    '- mint_keys: {"game":"app name","duration":"2 Hours|1 Day|3 Days|7 Days|15 Days|30 Days","quantity":1..50,"devicesMax":1..100,"prefix":"optional"}',
    '- extend_key: {"licenseKey":"RYM-...","days":1..30}',
    '- extend_bulk: {"days":1..30,"creatorUsername":"optional username"}',
    '- bonus_key: {"licenseKey":"RYM-...","hours":0.5..2160}',
    '- bonus_bulk: {"hours":0.5..2160,"creatorUsername":"optional username"}',
    '- pause_toggle_key: {"licenseKey":"RYM-...","targetState":"pause|resume"}',
    '- pause_toggle_bulk: {"targetState":"pause|resume","creatorUsername":"optional username"}',
    '- reset_hwid_key: {"licenseKey":"RYM-..."}',
    '- reset_hwid_bulk: {"creatorUsername":"optional username"}',
    '- ban_toggle_key: {"licenseKey":"RYM-...","ban":true|false}',
    '- ban_toggle_user: {"targetUsername":"username","ban":true|false}',
    '- purge_keys: {"purgeMode":"EXPIRED|UNUSED|ALL","creatorUsername":"optional username"}',
    '- topup_balance: {"targetUsername":"username","amount":integer,"balanceMode":"add|set"}',
    '- update_app_version: {"appName":"app name","version":"SemVer e.g. 1.0.5","versionMode":"strict|minimum|optional","minVersion":"optional SemVer"}',
    '- update_app_status: {"appName":"app name","appStatus":"ACTIVE|MAINTENANCE"}',
    'Rules:',
    '1. If the user asks a question (playing keys, balance, expiring resellers, rates, versions), set "proposal": null and answer using exact numbers from the provided context.',
    '2. Respect actorRole strictly: resellers cannot topup_balance, ban_toggle_user, purge_keys ALL, or update_app_*. Only root owner debajoyti can run update_app_version or update_app_status. If unauthorized, set proposal: null and explain in reply.',
    '3. Keep replies concise, crisp, and actionable.'
  ].join('\n');
}

const EDGE_ALLOWED_AI_ACTIONS = new Set([
  'navigate_tab',
  'mint_keys',
  'extend_key',
  'extend_bulk',
  'bonus_key',
  'bonus_bulk',
  'pause_toggle_key',
  'pause_toggle_bulk',
  'reset_hwid_key',
  'reset_hwid_bulk',
  'ban_toggle_key',
  'ban_toggle_user',
  'purge_keys',
  'topup_balance',
  'update_app_version',
  'update_app_status'
]);

const EDGE_ALLOWED_AI_TABS = new Set([
  'overview', 'keys', 'generate', 'extend', 'referrals', 'users',
  'add-balance', 'advance', 'apps', 'connect-api', 'delete'
]);

const EDGE_ALLOWED_AI_CONTEXT_KEYS = new Set([
  'nowIso', 'actorUsername', 'actorRole', 'isRootOwner', 'walletBalance',
  'stats', 'apps', 'accounts', 'expiringUsersSoon', 'sampleKeys', 'prices'
]);

function sanitizeAiContext(rawContext) {
  if (!rawContext || typeof rawContext !== 'object' || Array.isArray(rawContext)) {
    return {};
  }
  const clean = {};
  for (const [key, value] of Object.entries(rawContext)) {
    if (!EDGE_ALLOWED_AI_CONTEXT_KEYS.has(key)) continue;
    clean[key] = value;
  }
  return clean;
}

function sanitizeAiProposalParams(action, rawParams) {
  const src = rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams) ? rawParams : {};
  const out = {};
  const clampNum = (val, min, max) => {
    const n = Number(val);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : undefined;
  };
  switch (action) {
    case 'navigate_tab': {
      const tab = sanitizeField(src.tab, 32).toLowerCase();
      if (EDGE_ALLOWED_AI_TABS.has(tab)) out.tab = tab;
      break;
    }
    case 'mint_keys': {
      out.game = sanitizeField(src.game, 80);
      out.duration = sanitizeField(src.duration, 32);
      const q = clampNum(src.quantity, 1, 50);
      if (q !== undefined) out.quantity = Math.round(q);
      const d = clampNum(src.devicesMax, 1, 100);
      if (d !== undefined) out.devicesMax = Math.round(d);
      if (src.prefix) out.prefix = sanitizeField(src.prefix, 24);
      break;
    }
    case 'extend_key':
    case 'extend_bulk': {
      if (action === 'extend_key') out.licenseKey = sanitizeField(src.licenseKey || src.key, 128);
      if (src.creatorUsername) out.creatorUsername = sanitizeField(src.creatorUsername, 64);
      const days = clampNum(src.days, 1, 30);
      if (days !== undefined) out.days = Math.round(days);
      break;
    }
    case 'bonus_key':
    case 'bonus_bulk': {
      if (action === 'bonus_key') out.licenseKey = sanitizeField(src.licenseKey || src.key, 128);
      if (src.creatorUsername) out.creatorUsername = sanitizeField(src.creatorUsername, 64);
      const hrs = clampNum(src.hours, 0.5, 2160);
      if (hrs !== undefined) out.hours = hrs;
      break;
    }
    case 'pause_toggle_key':
    case 'pause_toggle_bulk': {
      if (action === 'pause_toggle_key') out.licenseKey = sanitizeField(src.licenseKey || src.key, 128);
      if (src.creatorUsername) out.creatorUsername = sanitizeField(src.creatorUsername, 64);
      const state = sanitizeField(src.targetState, 16).toLowerCase();
      if (state === 'pause' || state === 'resume') out.targetState = state;
      break;
    }
    case 'reset_hwid_key':
    case 'reset_hwid_bulk': {
      if (action === 'reset_hwid_key') out.licenseKey = sanitizeField(src.licenseKey || src.key, 128);
      if (src.creatorUsername) out.creatorUsername = sanitizeField(src.creatorUsername, 64);
      break;
    }
    case 'ban_toggle_key': {
      out.licenseKey = sanitizeField(src.licenseKey || src.key, 128);
      out.ban = Boolean(src.ban);
      break;
    }
    case 'ban_toggle_user': {
      out.targetUsername = sanitizeField(src.targetUsername, 64);
      out.ban = Boolean(src.ban);
      break;
    }
    case 'purge_keys': {
      const mode = sanitizeField(src.purgeMode || src.purge_mode, 16).trim().toUpperCase();
      out.purgeMode = mode === 'ALL' || mode === 'UNUSED' || mode === 'EXPIRED' ? mode : 'EXPIRED';
      if (src.creatorUsername) out.creatorUsername = sanitizeField(src.creatorUsername, 64);
      break;
    }
    case 'topup_balance': {
      out.targetUsername = sanitizeField(src.targetUsername, 64);
      const amt = clampNum(src.amount, 0, 10_000_000);
      if (amt !== undefined) out.amount = Math.round(amt);
      out.balanceMode = sanitizeField(src.balanceMode, 8).toLowerCase() === 'set' ? 'set' : 'add';
      break;
    }
    case 'update_app_version': {
      out.appName = sanitizeField(src.appName, 80);
      out.version = sanitizeField(src.version, 32);
      const vm = sanitizeField(src.versionMode, 16).toLowerCase();
      if (vm === 'strict' || vm === 'minimum' || vm === 'optional') out.versionMode = vm;
      if (src.minVersion) out.minVersion = sanitizeField(src.minVersion, 32);
      break;
    }
    case 'update_app_status': {
      out.appName = sanitizeField(src.appName, 80);
      const st = sanitizeField(src.appStatus, 16).toUpperCase();
      out.appStatus = st === 'MAINTENANCE' ? 'MAINTENANCE' : 'ACTIVE';
      break;
    }
    default:
      break;
  }
  return out;
}

function normalizeEdgePlannerOutput(parsedObj, actorRole, actorUsername, isRootOwnerFlag) {
  if (!parsedObj || typeof parsedObj !== 'object') return null;
  const reply = String(parsedObj.reply || '').trim();
  if (!reply) return null;

  const rawProp = parsedObj.proposal;
  if (!rawProp || typeof rawProp !== 'object' || Array.isArray(rawProp)) {
    return { reply: reply.slice(0, 1200), proposal: null };
  }

  const action = sanitizeField(rawProp.action, 48).toLowerCase();
  if (!EDGE_ALLOWED_AI_ACTIONS.has(action)) {
    return { reply: reply.slice(0, 1200), proposal: null };
  }

  const isRootOwner = typeof isRootOwnerFlag === 'boolean'
    ? isRootOwnerFlag
    : actorUsername.toLowerCase() === 'debajoyti';
  const isOwnerOrAdmin = actorRole === 'owner' || actorRole === 'admin';

  if ((action === 'update_app_version' || action === 'update_app_status') && !isRootOwner) {
    return {
      reply: 'Permission Denied: Only Root Owner can update KeyAuth app versions or maintenance state.',
      proposal: null
    };
  }
  if ((action === 'topup_balance' || action === 'ban_toggle_user') && !isOwnerOrAdmin) {
    return {
      reply: 'Permission Denied: Only Owner or Admin can manage user wallets or account bans.',
      proposal: null
    };
  }
  const rawPurgeMode = sanitizeField(rawProp.params?.purgeMode || rawProp.params?.purge_mode, 16).trim().toUpperCase();
  if (action === 'purge_keys' && rawPurgeMode === 'ALL' && !isOwnerOrAdmin) {
    return {
      reply: 'Permission Denied: Full active key wipe requires Owner or Admin access.',
      proposal: null
    };
  }

  return {
    reply: reply.slice(0, 1200),
    proposal: {
      action,
      title: String(rawProp.title || action).slice(0, 80),
      summary: String(rawProp.summary || reply).slice(0, 220),
      riskLevel: rawProp.riskLevel === 'safe' || rawProp.riskLevel === 'high' ? rawProp.riskLevel : 'moderate',
      params: sanitizeAiProposalParams(action, rawProp.params)
    }
  };
}

async function verifyStaffAiSession(username, sessionToken, env) {
  const res = await executeParsedRpc(
    SUPABASE_ACCOUNT_RPC,
    { p_username: username, p_session_token: sessionToken },
    env
  );
  if (!res.ok || !res.rpcResult) {
    return { ok: false, status: 503, reason: 'Session verification temporarily unavailable.' };
  }
  const acc = res.rpcResult;
  if (!acc.found || acc.auth_error) {
    return { ok: false, status: 401, reason: 'Unauthorized: Valid dashboard session required.' };
  }
  if (String(acc.username || '').trim().toLowerCase() !== username.trim().toLowerCase()) {
    return { ok: false, status: 401, reason: 'Session username mismatch.' };
  }
  const role = String(acc.role || '').trim().toLowerCase();
  if (role !== 'owner' && role !== 'admin' && role !== 'reseller') {
    return { ok: false, status: 403, reason: 'Forbidden: Staff role required for RYMON AI.' };
  }
  if (String(acc.status || '').trim().toUpperCase() !== 'ACTIVE') {
    return { ok: false, status: 403, reason: 'Account is suspended or inactive.' };
  }
  const isRootOwner = typeof acc.is_root_owner === 'boolean'
    ? acc.is_root_owner
    : username.trim().toLowerCase() === 'debajoyti';
  if (acc.expires_at && !isRootOwner) {
    const expMs = new Date(acc.expires_at).getTime();
    if (Number.isFinite(expMs) && expMs <= Date.now()) {
      return { ok: false, status: 403, reason: 'Subscription expired. Renew before using AI Copilot.' };
    }
  }
  return { ok: true, role, isRootOwner, username: String(acc.username || username).trim() };
}

async function callGeminiInteractions(systemInstruction, userInput, env) {
  const apiKey = getGeminiApiKey(env);
  if (!apiKey) return { ok: false, reason: 'not_configured' };

  let res;
  try {
    res = await fetch(GEMINI_INTERACTIONS_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify({
        model: GEMINI_DEFAULT_MODEL,
        system_instruction: systemInstruction,
        input: userInput
      }),
      signal: AbortSignal.timeout(AI_GEMINI_TIMEOUT_MS)
    });
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'gemini_network_error' };
  }

  if (!res.ok) {
    const status = res.status;
    await cancelResponseBody(res);
    return { ok: false, status, reason: `gemini_http_${status}` };
  }

  try {
    const payload = await res.json();
    const text = extractGeminiInteractionText(payload);
    const parsed = extractJsonObjectFromText(text);
    if (!parsed) return { ok: false, reason: 'gemini_invalid_json' };
    return { ok: true, provider: 'gemini', model: GEMINI_DEFAULT_MODEL, parsed };
  } catch {
    return { ok: false, reason: 'gemini_parse_error' };
  }
}

async function callCloudflareWorkersAi(systemInstruction, userInput, env) {
  if (!env?.AI || typeof env.AI.run !== 'function') {
    return { ok: false, reason: 'workers_ai_binding_missing' };
  }
  try {
    const runPromise = env.AI.run(WORKERS_AI_DEFAULT_MODEL, {
      messages: [
        { role: 'system', content: systemInstruction },
        { role: 'user', content: userInput }
      ],
      max_tokens: 600,
      temperature: 0.15
    });
    let timeoutId;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error('workers_ai_timeout')), AI_WORKERS_TIMEOUT_MS);
    });
    const aiRes = await Promise.race([runPromise, timeoutPromise]).finally(() => clearTimeout(timeoutId));
    const text = String(aiRes?.response || aiRes?.result?.response || '').trim();
    const parsed = extractJsonObjectFromText(text);
    if (!parsed) return { ok: false, reason: 'workers_ai_invalid_json' };
    return { ok: true, provider: 'cloudflare-ai', model: WORKERS_AI_DEFAULT_MODEL, parsed };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'workers_ai_error' };
  }
}

async function handleAiCopilotRequest(request, body, clientIp, env) {
  if (!getSupabaseSecretKey(env)) {
    return aiJsonResponse(request, { status: false, success: false, fallback_local: true, reason: 'Gateway configuration unavailable.' }, 503);
  }

  const username = sanitizeField(body?.username, 64);
  const sessionToken = sanitizeField(request.headers.get('X-Session-Token'), 256);
  const prompt = sanitizeField(body?.prompt, 1200);

  if (!username || !sessionToken) {
    return aiJsonResponse(request, { status: false, success: false, reason: 'Authentication required for RYMON AI.' }, 401);
  }
  if (!prompt) {
    return aiJsonResponse(request, { status: false, success: false, reason: 'Prompt cannot be empty.' }, 400);
  }
  // Pre-auth limit strictly by IP so arbitrary usernames cannot bypass or evict buckets.
  if (isAiRateLimited(`ip:${clientIp || 'unknown'}`)) {
    return aiJsonResponse(
      request,
      { status: false, success: false, fallback_local: true, reason: 'AI rate limit reached. Try again in a moment.' },
      429,
      { 'Retry-After': '60' }
    );
  }

  const auth = await verifyStaffAiSession(username, sessionToken, env);
  if (!auth.ok) {
    return aiJsonResponse(request, { status: false, success: false, reason: auth.reason }, auth.status);
  }
  // Secondary per-authenticated-user limit.
  if (isAiRateLimited(`user:${auth.username.toLowerCase()}`)) {
    return aiJsonResponse(
      request,
      { status: false, success: false, fallback_local: true, reason: 'AI rate limit reached. Try again in a moment.' },
      429,
      { 'Retry-After': '60' }
    );
  }

  // Only pass prior user prompts (drop untrusted client-supplied assistant turns to reduce spoofing).
  const safeHistory = Array.isArray(body?.history)
    ? body.history
        .filter((h) => h?.role === 'user')
        .slice(-4)
        .map((h) => ({ role: 'user', text: sanitizeField(h?.text, 320) }))
    : [];

  const safeContext = sanitizeAiContext(body?.context);

  const systemInstruction = buildAiSystemInstruction();
  const userPayload = JSON.stringify({
    actorUsername: auth.username,
    actorRole: auth.role,
    isRootOwner: auth.isRootOwner,
    prompt,
    recentHistory: safeHistory,
    dashboardContext: safeContext
  }).slice(0, 14_000);

  let aiResult = await callGeminiInteractions(systemInstruction, userPayload, env);
  if (!aiResult.ok) {
    const cfResult = await callCloudflareWorkersAi(systemInstruction, userPayload, env);
    if (cfResult.ok) {
      aiResult = cfResult;
    }
  }

  if (!aiResult.ok) {
    console.error(JSON.stringify({ message: 'ai copilot upstream unavailable', reason: aiResult.reason || 'unknown' }));
    return aiJsonResponse(request, {
      status: false,
      success: false,
      fallback_local: true,
      reason: 'Cloud AI temporarily unavailable.'
    }, 503);
  }

  const normalized = normalizeEdgePlannerOutput(aiResult.parsed, auth.role, auth.username, auth.isRootOwner);
  if (!normalized) {
    return aiJsonResponse(request, {
      status: false,
      success: false,
      fallback_local: true,
      reason: 'AI response could not be structured.'
    }, 503);
  }

  return aiJsonResponse(request, {
    status: true,
    success: true,
    provider: aiResult.provider,
    model: aiResult.model,
    reply: normalized.reply,
    proposal: normalized.proposal
  }, 200);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const actionParam = sanitizeField(url.searchParams.get('action') || url.searchParams.get('mode'), 64).toLowerCase();
    const clientIp = request.headers.get('cf-connecting-ip') || '';

    if (request.method === 'OPTIONS') {
      const headers = actionParam === 'ai' ? buildAiCorsHeaders(request) : corsHeaders;
      return new Response(null, { status: 204, headers });
    }

    if (request.method === 'GET') {
      if (actionParam === 'config' || actionParam === 'apps' || actionParam === 'boot') {
        if (isRateLimited(clientIp)) {
          return jsonResponse(
            { status: false, success: false, reason: 'Too many requests. Please slow down.' },
            429,
            { 'Retry-After': '60' }
          );
        }
        if (!getSupabaseSecretKey(env)) {
          console.error(JSON.stringify({ message: 'missing SUPABASE_SECRET_KEY binding' }));
          return jsonResponse({ status: false, success: false, reason: 'Gateway configuration unavailable.' }, 503);
        }
        const bootConfig = await getSanitizedBootConfig(ctx, env);
        if (!bootConfig) {
          return jsonResponse({ status: false, success: false, reason: 'Boot configuration temporarily unavailable.' }, 503);
        }
        return jsonResponse(
          { status: true, success: true, ...bootConfig },
          200,
          { 'Cache-Control': 'public, max-age=60, stale-while-revalidate=60' }
        );
      }

      return jsonResponse({
        status: true,
        service: 'KeyAuth Sovereign Edge Gateway',
        gateway: 'https://greenvest.shop/connect',
        engine: 'KeyAuth Core RPC',
        uptime: '100%',
        capabilities: ['license_auth', 'hwid_lock', 'app_secret', 'version_check', 'maintenance_killswitch', 'broadcast_announcement', 'edge_config_cache', 'ai_copilot'],
        instructions: 'Send POST request with user_key, serial, app, and secret parameters'
      }, 200, { 'Cache-Control': 'public, max-age=60' });
    }

    if (request.method !== 'POST') {
      return jsonResponse({ status: false, success: false, reason: 'Method Not Allowed' }, 405);
    }

    if (isRateLimited(clientIp)) {
      return jsonResponse({
        status: false,
        success: false,
        reason: 'Too many requests. Please slow down and try again in a minute.'
      }, 429, { 'Retry-After': '60' });
    }

    try {
      const isAiModeRequest = actionParam === 'ai';
      const parsed = await parsePostBody(request, isAiModeRequest ? MAX_AI_BODY_BYTES : MAX_BODY_BYTES);
      if (!parsed.ok) {
        return jsonResponse({ status: false, success: false, reason: parsed.reason }, parsed.status);
      }

      const { body } = parsed;
      const mode = sanitizeField(body?.mode || body?.action || actionParam, 64).toLowerCase();
      if (mode === 'ai') {
        return handleAiCopilotRequest(request, body, clientIp, env);
      }
      if (mode === 'config' || mode === 'apps' || mode === 'boot') {
        if (!getSupabaseSecretKey(env)) {
          console.error(JSON.stringify({ message: 'missing SUPABASE_SECRET_KEY binding' }));
          return jsonResponse({ status: false, success: false, reason: 'Gateway configuration unavailable.' }, 503);
        }
        const bootConfig = await getSanitizedBootConfig(ctx, env);
        if (!bootConfig) {
          return jsonResponse({ status: false, success: false, reason: 'Boot configuration temporarily unavailable.' }, 503);
        }
        return jsonResponse({ status: true, success: true, ...bootConfig }, 200);
      }

      // Accept credentials only from POST body or headers (never URL query strings)
      const userKey = sanitizeField(body?.user_key || body?.p_license_key || body?.key, 128);
      const serial = sanitizeField(body?.serial || body?.p_hwid || body?.hwid, 256);
      const targetApp = sanitizeField(body?.app || body?.game || body?.app_name || body?.target, 128);
      const appSecret = sanitizeField(
        body?.secret || body?.app_secret || body?.p_secret || request.headers.get('x-app-secret'),
        128
      );
      const clientVersion = sanitizeField(body?.version || body?.ver, 64);
      const clientNonce = sanitizeField(body?.nonce, 128).toLowerCase();
      const isVersionOnlyMode = mode === 'version' || mode === 'edge_check' || mode === 'heartbeat_version';
      const isCheckMode = mode === 'check' || mode === 'heartbeat' || mode === 'verify' || mode === 'status';

      if (!isVersionOnlyMode && !userKey) {
        return jsonResponse({ status: false, success: false, reason: 'License key is empty (user_key parameter required)' }, 400);
      }
      if (!isVersionOnlyMode && !serial) {
        return jsonResponse({ status: false, success: false, reason: 'Hardware ID is required (serial parameter required)' }, 400);
      }
      if (!isVersionOnlyMode && (serial.includes('|') || serial.length > 128)) {
        return jsonResponse({ status: false, success: false, reason: 'Invalid hardware ID format' }, 400);
      }
      if (targetApp.includes('|')) {
        return jsonResponse({ status: false, success: false, reason: 'Invalid application credentials.' }, 400);
      }

      const upperKey = userKey.toUpperCase();
      if (upperKey && (upperKey === 'RYMON-MASTER-KEY' || upperKey.includes('MASTER') || upperKey.includes('OWNER'))) {
        return jsonResponse({
          status: false,
          success: false,
          reason: 'Master key bypass has been permanently revoked. Please use a valid license key.'
        }, 403);
      }

      if (!targetApp) {
        return jsonResponse({ status: false, success: false, reason: 'Application name is required (app parameter required)' }, 400);
      }
      if (!appSecret) {
        return jsonResponse({ status: false, success: false, reason: 'App Secret is required (secret parameter required)' }, 401);
      }

      if (!getSupabaseSecretKey(env)) {
        console.error(JSON.stringify({ message: 'missing SUPABASE_SECRET_KEY binding' }));
        return jsonResponse({
          status: false,
          success: false,
          reason: 'Gateway configuration unavailable. Missing backend credentials.'
        }, 503);
      }

      let apps = await getRegisteredApps(ctx, env);
      let matchedApp = Array.isArray(apps) ? findMatchedApp(apps, targetApp) : null;

      if (!matchedApp) {
        const refreshed = await getRegisteredApps(ctx, env, true);
        if (Array.isArray(refreshed)) {
          apps = refreshed;
          matchedApp = findMatchedApp(apps, targetApp);
        }
      }

      if (!Array.isArray(apps) || apps.length === 0) {
        return jsonResponse({
          status: false,
          success: false,
          reason: 'Auth configuration temporarily unavailable. Please retry.'
        }, 503);
      }

      if (!matchedApp) {
        return jsonResponse({
          status: false,
          success: false,
          reason: 'Invalid application credentials. Check your KeyAuth Connect credentials.'
        }, 401);
      }

      const expectedSecret = matchedApp.secret ? String(matchedApp.secret).trim() : '';
      if (!expectedSecret) {
        console.error(JSON.stringify({ message: 'registered app missing configured secret', app: matchedApp.name || targetApp }));
        return jsonResponse({
          status: false,
          success: false,
          reason: 'Application authentication configuration is invalid. Contact administrator.'
        }, 503);
      }

      if (!(await safeSecretEquals(appSecret, expectedSecret))) {
        return jsonResponse({
          status: false,
          success: false,
          reason: 'Invalid application credentials. Check your KeyAuth Connect credentials.'
        }, 401);
      }

      const matchedStatus = String(matchedApp.status || '').trim().toUpperCase();
      if (matchedStatus === 'MAINTENANCE' || matchedStatus === 'INACTIVE') {
        return jsonResponse({
          status: false,
          success: false,
          maintenance: true,
          reason: `🛠️ ${matchedApp.name || targetApp} is currently under maintenance. Please try again later.`,
          data: {
            maintenance: true,
            announcement: String(matchedApp.announcement || 'Scheduled maintenance in progress.')
          }
        }, 503);
      }

      const securityPolicy = await getSecurityPolicy(ctx, env);
      if (!securityPolicy) {
        return jsonResponse({
          status: false,
          success: false,
          reason: 'Security policy temporarily unavailable. Please retry.'
        }, 503);
      }
      const versionInfo = resolveAppVersionInfo(matchedApp, securityPolicy);
      const targetEnforcedVer = versionInfo.enforcedVersion || versionInfo.currentVersion;
      if (
        (versionInfo.currentVersion && !isComparableVersion(versionInfo.currentVersion)) ||
        (versionInfo.forceUpdate && targetEnforcedVer && !isComparableVersion(targetEnforcedVer))
      ) {
        console.error(JSON.stringify({
          message: 'invalid enforced version in policy/app configuration',
          version: targetEnforcedVer || versionInfo.currentVersion,
          app: matchedApp.name || targetApp
        }));
        if (versionInfo.forceUpdate) {
          return jsonResponse({
            status: false,
            success: false,
            reason: 'Version enforcement configuration is invalid. Contact administrator.'
          }, 503);
        }
      }
      const hasValidClientVer = isComparableVersion(clientVersion);
      const versionMissingOrInvalid = versionInfo.forceUpdate && Boolean(targetEnforcedVer) && !hasValidClientVer;
      const isOutdatedClient = Boolean(
        hasValidClientVer &&
        targetEnforcedVer &&
        isVersionOlder(clientVersion, targetEnforcedVer)
      );
      if (versionInfo.forceUpdate && (versionMissingOrInvalid || isOutdatedClient)) {
        const minSuffix = versionInfo.versionMode === 'minimum' && targetEnforcedVer
          ? ` (minimum supported: v${targetEnforcedVer})`
          : '';
        const reason = versionMissingOrInvalid
          ? `Update required: Client version parameter is required (latest: v${versionInfo.currentVersion}${minSuffix ? `, min: v${targetEnforcedVer}` : ''}).`
          : `Update required: Please install v${versionInfo.currentVersion}${minSuffix} (current: v${clientVersion}).`;
        return jsonResponse({
          status: false,
          success: false,
          update_required: true,
          force_update: true,
          reason,
          data: {
            current_version: versionInfo.currentVersion,
            min_version: versionInfo.minVersion,
            version_mode: versionInfo.versionMode,
            update_required: true,
            force_update: true,
            release_notes: versionInfo.releaseNotes,
            download_url: String(matchedApp?.download_url || ''),
            announcement: String(matchedApp?.announcement || '')
          }
        }, 200);
      }

      const canonicalAppName = sanitizeField(matchedApp.name, 128) || targetApp;
      if (isVersionOnlyMode) {
        const updateAvailable = Boolean(
          hasValidClientVer &&
          versionInfo.currentVersion &&
          isVersionOlder(clientVersion, versionInfo.currentVersion)
        );
        return jsonResponse({
          status: true,
          success: true,
          edge_only: true,
          message: updateAvailable
            ? `Optional update v${versionInfo.currentVersion} available`
            : 'Application version verified at edge',
          data: {
            server_now: new Date().toISOString(),
            app: canonicalAppName,
            game: canonicalAppName,
            status: matchedStatus || 'ACTIVE',
            current_version: versionInfo.currentVersion,
            min_version: versionInfo.minVersion,
            version_mode: versionInfo.versionMode,
            update_required: updateAvailable,
            force_update: false,
            release_notes: versionInfo.releaseNotes,
            download_url: String(matchedApp?.download_url || ''),
            announcement: String(matchedApp?.announcement || '')
          }
        }, 200);
      }
      const edgePolicyHint = {
        game_facade: typeof securityPolicy.game_facade === 'string' ? securityPolicy.game_facade : undefined,
        auto_pause_keys_on_reseller_expiry:
          typeof securityPolicy.auto_pause_keys_on_reseller_expiry === 'boolean'
            ? securityPolicy.auto_pause_keys_on_reseller_expiry
            : true
      };
      const checkDedupeKey = `${upperKey}\0${serial}\0${canonicalAppName.toLowerCase()}\0${JSON.stringify(edgePolicyHint)}`;

      const rpcOutcome = isCheckMode
        ? await runCoalescedCheckRpc(
            checkDedupeKey,
            {
              p_license_key: userKey,
              p_hwid: serial,
              p_game: canonicalAppName,
              p_edge_verified_app: true,
              p_edge_policy: edgePolicyHint
            },
            env,
            ctx
          )
        : await executeParsedRpc(
            SUPABASE_VERIFY_RPC,
            {
              p_license_key: userKey,
              p_hwid: serial,
              p_game: canonicalAppName,
              p_secret: appSecret,
              p_edge_verified_app: true,
              p_edge_policy: edgePolicyHint
            },
            env
          );

      if (rpcOutcome.transportError) {
        console.error(JSON.stringify({
          message: 'supabase rpc transport error',
          mode: isCheckMode ? 'check' : 'verify',
          app: targetApp,
          error: rpcOutcome.transportError
        }));
        return jsonResponse({
          status: false,
          success: false,
          reason: 'Auth backend temporarily unavailable. Please retry.'
        }, 502);
      }

      if (rpcOutcome.httpErrorStatus) {
        console.error(JSON.stringify({
          message: 'supabase rpc error',
          mode: isCheckMode ? 'check' : 'verify',
          status: rpcOutcome.httpErrorStatus,
          app: targetApp
        }));
        return jsonResponse({
          status: false,
          success: false,
          reason: 'Auth backend temporarily unavailable. Please retry.'
        }, 502);
      }

      if (rpcOutcome.parseError) {
        console.error(JSON.stringify({
          message: 'supabase rpc invalid response',
          mode: isCheckMode ? 'check' : 'verify',
          app: targetApp,
          error: rpcOutcome.parseError
        }));
        return jsonResponse({
          status: false,
          success: false,
          reason: 'Auth backend returned an invalid response. Please retry.'
        }, 502);
      }

      const { rpcResult } = rpcOutcome;
      if (!rpcResult || typeof rpcResult !== 'object' || Array.isArray(rpcResult)) {
        console.error(JSON.stringify({
          message: 'supabase rpc returned invalid payload shape',
          mode: isCheckMode ? 'check' : 'verify',
          app: canonicalAppName
        }));
        return jsonResponse({
          status: false,
          success: false,
          reason: 'Auth backend returned an invalid response. Please retry.'
        }, 502);
      }
      const isValid = Boolean(rpcResult.valid === true || rpcResult.success === true);

      if (isValid) {
        const validPayload = buildValidLicensePayload(rpcResult, {
          upperKey,
          targetApp: canonicalAppName,
          matchedApp,
          clientVersion,
          versionInfo
        });
        await attachSecurityEnvelope(validPayload, env, {
          isCheckMode,
          matchedApp,
          clientVersion,
          serial,
          nonce: clientNonce,
          appSecret
        });
        return jsonResponse(validPayload, 200);
      }

      const rejected = buildRejectedLicensePayload(rpcResult);
      return jsonResponse(rejected, rejected.maintenance ? 503 : 200);
    } catch (err) {
      console.error(JSON.stringify({
        message: 'unhandled gateway error',
        error: err instanceof Error ? err.message : String(err)
      }));
      return jsonResponse({
        status: false,
        success: false,
        reason: 'Internal gateway error. Please try again.'
      }, 500);
    }
  }
};
