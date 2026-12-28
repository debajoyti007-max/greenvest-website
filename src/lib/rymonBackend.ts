import { supabase } from './supabase'
import {
  DEFAULT_KEY_PRICES,
  isLicenseEffectivelyPaused,
  isLicenseEffectivelyExpired,
  isShortPlanExcludedFromBulk,
  isBulkExtendEligible,
  isBulkBonusEligible,
  isBulkPauseEligible,
  canExtendKeyByDays,
  canBulkExtendKeyByDays,
  getEffectiveRemainingMs,
  addPlanDaysLabel,
  computeDurationMsFromPlan,
  sanitizeLicensePrefix,
  computeExtensionCost,
  type KeyAuthVersionMode,
  type KeyAuthFallbackPolicyFields,
  isComparableSemVer,
  compareSemVer,
  computeOlderSemVerSample,
  deriveVersionModeFromForce,
  resolveEffectiveAppVersionPolicy,
  type RymonPermissionsMathShape,
  PRIMARY_APP_ID,
  PRIMARY_APP_NAME,
  isCanonicalPrimaryApp,
  isCanonicalPrimaryAppRow,
  findRegisteredAppEntry,
  isUserAllowedForApp,
  getPermittedAppsForUser,
  formatUserAppAccessBadge,
  resolveUserLimits,
  resolveEffectivePriceMap,
  KEY_HEARTBEAT_TIMEOUT_MS,
  isLicenseKeyActivelyPlaying,
  type CreatorAccountStatusShape,
  type CreatorBlockReason,
  getCreatorAccountBlockReason
} from './rymonKeyMath.ts'

export {
  DEFAULT_KEY_PRICES,
  isLicenseEffectivelyPaused,
  isLicenseEffectivelyExpired,
  isShortPlanExcludedFromBulk,
  isBulkExtendEligible,
  isBulkBonusEligible,
  isBulkPauseEligible,
  canExtendKeyByDays,
  canBulkExtendKeyByDays,
  getEffectiveRemainingMs,
  addPlanDaysLabel,
  computeDurationMsFromPlan,
  sanitizeLicensePrefix,
  computeExtensionCost,
  type KeyAuthVersionMode,
  type KeyAuthFallbackPolicyFields,
  isComparableSemVer,
  compareSemVer,
  computeOlderSemVerSample,
  deriveVersionModeFromForce,
  resolveEffectiveAppVersionPolicy,
  type RymonPermissionsMathShape,
  PRIMARY_APP_ID,
  PRIMARY_APP_NAME,
  isCanonicalPrimaryApp,
  isCanonicalPrimaryAppRow,
  findRegisteredAppEntry,
  isUserAllowedForApp,
  getPermittedAppsForUser,
  formatUserAppAccessBadge,
  resolveUserLimits,
  resolveEffectivePriceMap,
  KEY_HEARTBEAT_TIMEOUT_MS,
  isLicenseKeyActivelyPlaying,
  type CreatorAccountStatusShape,
  type CreatorBlockReason,
  getCreatorAccountBlockReason
}

// ============================================================================
// RYMON GHOST CONNECT - SOVEREIGN SUPABASE BACKEND CLIENT MODULE
// 100% sovereign database operations on greenvest.shop & Supabase
// No fake users, no fake keys, no fake login
// ============================================================================

export interface RymonAccount {
  id: string
  username: string
  email: string
  role: 'owner' | 'admin' | 'reseller' | 'streamer' | 'user'
  balance: number
  uplink: string
  referral_code?: string
  status: 'ACTIVE' | 'BANNED'
  expires_at?: string
  last_login_at?: string | null
  permissions?: RymonPermissionsMathShape & {
    dashboard?: boolean
    generate_key?: boolean
    license_keys?: boolean
    telegram_bot?: boolean
    account_settings?: boolean
    security?: boolean
    allow_custom_apps?: boolean
    allowed_apps?: string[]
    allow_multi_device?: boolean | null
  }
  session_token?: string
  local_session_id?: string
}

export function getStoredSessionToken(): string {
  try {
    const raw = localStorage.getItem('rymon_session_user')
    if (raw) {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed.session_token === 'string') {
        return parsed.session_token.trim()
      }
    }
  } catch {}
  return ''
}

// ============================================================================
// SHARED IN-FLIGHT REQUEST DEDUP, BURST CACHE & MUTATION INVALIDATION
// ============================================================================
const backendReadCache = new Map<string, { value: unknown; expiresAt: number }>()
const backendInFlight = new Map<string, Promise<unknown>>()
const keyCommitTokens = new Map<string, number>()
let cacheInvalidationEpoch = 0

const MUTATION_INVALIDATIONS: Record<string, readonly string[]> = {
  rpc_rymon_generate_key: ['licenses:', 'accounts:', 'accounts_raw:', 'activities:', 'db_health:'],
  rpc_rymon_reset_hwid: ['licenses:', 'activities:'],
  rpc_rymon_delete_single_key: ['licenses:', 'activities:', 'db_health:'],
  rpc_rymon_bulk_delete_keys: ['licenses:', 'activities:', 'db_health:'],
  rpc_rymon_bulk_ban_keys: ['licenses:', 'activities:'],
  rpc_rymon_ban_unban: ['licenses:', 'accounts:', 'accounts_raw:', 'activities:'],
  rpc_rymon_extend_key: ['licenses:', 'accounts:', 'accounts_raw:', 'activities:'],
  rpc_rymon_toggle_pause_key: ['licenses:', 'activities:'],
  rpc_rymon_bulk_pause_keys: ['licenses:', 'activities:'],
  rpc_rymon_bulk_reset_hwid: ['licenses:', 'activities:'],
  rpc_rymon_bulk_extend_keys: ['licenses:', 'accounts:', 'accounts_raw:', 'activities:'],
  rpc_rymon_grant_bonus_time: ['licenses:', 'activities:'],
  rpc_rymon_bulk_grant_bonus_time: ['licenses:', 'activities:'],
  rpc_rymon_self_reset_hwid: ['licenses:', 'activities:'],
  rpc_rymon_verify_license: ['licenses:'],
  rpc_rymon_transfer_balance: ['accounts:', 'accounts_raw:', 'activities:'],
  rpc_rymon_reset_password: ['accounts:', 'accounts_raw:', 'activities:'],
  rpc_rymon_update_permissions: ['accounts:', 'accounts_raw:', 'activities:', 'downline:'],
  rpc_rymon_renew_subscription: ['accounts:', 'accounts_raw:', 'activities:', 'licenses:'],
  rpc_rymon_delete_account: ['accounts:', 'accounts_raw:', 'activities:', 'downline:', 'licenses:', 'db_health:'],
  rpc_rymon_create_referral: ['referrals:', 'accounts:', 'accounts_raw:', 'activities:'],
  rpc_rymon_register_with_referral: ['referrals:', 'accounts:', 'accounts_raw:', 'activities:'],
  rpc_rymon_delete_referral: ['referrals:', 'activities:'],
  rpc_rymon_set_system_config: ['pricing:', 'security_policy:', 'registered_apps:', 'referrals:'],
  rpc_rymon_purge_expired_keys: ['licenses:', 'activities:', 'db_health:']
}

function getSessionScopeKey(): string {
  const token = getStoredSessionToken()
  return token ? token.slice(0, 12) : 'anon'
}

function bumpKeyCommitToken(cacheKey: string): number {
  const next = (keyCommitTokens.get(cacheKey) || 0) + 1
  keyCommitTokens.set(cacheKey, next)
  return next
}

function invalidateBackendCache(prefixes?: readonly string[]): void {
  if (!prefixes || prefixes.length === 0) {
    cacheInvalidationEpoch += 1
    backendReadCache.clear()
    backendInFlight.clear()
    keyCommitTokens.clear()
    downlinePromiseCache.clear()
    lastKnownDbHealthBySession.clear()
    return
  }

  for (const key of Array.from(backendReadCache.keys())) {
    if (prefixes.some((prefix) => key.startsWith(prefix))) {
      backendReadCache.delete(key)
      bumpKeyCommitToken(key)
    }
  }
  for (const key of Array.from(backendInFlight.keys())) {
    if (prefixes.some((prefix) => key.startsWith(prefix))) {
      backendInFlight.delete(key)
      bumpKeyCommitToken(key)
    }
  }
  for (const key of Array.from(keyCommitTokens.keys())) {
    if (prefixes.some((prefix) => key.startsWith(prefix))) {
      bumpKeyCommitToken(key)
    }
  }
  if (prefixes.some((prefix) => prefix === 'downline:' || prefix === 'accounts:' || prefix === 'accounts_raw:')) {
    downlinePromiseCache.clear()
  }
}

async function coalesceBackendRead<T>(
  cacheKey: string,
  ttlMs: number,
  loader: (canCommit: () => boolean) => Promise<T>,
  force: boolean = false,
  shouldCache?: (value: T) => boolean
): Promise<T> {
  const now = Date.now()
  if (!force && ttlMs > 0) {
    const cached = backendReadCache.get(cacheKey)
    if (cached && cached.expiresAt > now) {
      return cached.value as T
    }
  }

  if (!force) {
    const existing = backendInFlight.get(cacheKey)
    if (existing) {
      return existing as Promise<T>
    }
  }

  const startGlobalEpoch = cacheInvalidationEpoch
  const myCommitToken = bumpKeyCommitToken(cacheKey)
  const startSessionScope = getSessionScopeKey()
  const canCommit = () =>
    startGlobalEpoch === cacheInvalidationEpoch &&
    keyCommitTokens.get(cacheKey) === myCommitToken &&
    startSessionScope === getSessionScopeKey()

  let tracked: Promise<T> | undefined
  tracked = (async () => {
    try {
      const value = await loader(canCommit)
      if (ttlMs > 0 && canCommit() && (!shouldCache || shouldCache(value))) {
        backendReadCache.set(cacheKey, { value, expiresAt: Date.now() + ttlMs })
      }
      return value
    } finally {
      if (tracked && backendInFlight.get(cacheKey) === tracked) {
        backendInFlight.delete(cacheKey)
      }
    }
  })()

  backendInFlight.set(cacheKey, tracked)
  return tracked
}

async function callSupabaseRpc(fn: string, args?: Record<string, unknown>) {
  if (!supabase) return { data: null, error: null }
  const res = args ? await supabase.rpc(fn, args) : await supabase.rpc(fn)
  if (!res.error) {
    const payload = res.data as { success?: boolean; valid?: boolean; is_expired?: boolean } | null
    if (fn === 'rpc_rymon_logout') {
      invalidateBackendCache()
    } else if (fn === 'rpc_rymon_login') {
      if (payload?.success) {
        invalidateBackendCache()
      }
    } else if (fn === 'rpc_rymon_verify_license') {
      if (payload?.valid === true || payload?.is_expired === true) {
        invalidateBackendCache(MUTATION_INVALIDATIONS[fn])
      }
    } else if (payload?.success !== false && payload?.valid !== false) {
      const prefixes = MUTATION_INVALIDATIONS[fn]
      if (prefixes) {
        invalidateBackendCache(prefixes)
      }
    }
  }
  return res
}

export async function logoutBackend(): Promise<void> {
  const token = getStoredSessionToken()
  invalidateBackendCache()
  if (!supabase || !token) return
  try {
    await callSupabaseRpc('rpc_rymon_logout', { p_session_token: token })
  } catch {}
}

function getCurrentSessionIdentity(): { token: string; scopeId: string; localUser: string } {
  const token = getStoredSessionToken()
  let localUser = ''
  try {
    const raw = localStorage.getItem('rymon_session_user')
    if (raw) {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed.username === 'string') {
        const localSession = typeof parsed.local_session_id === 'string' ? parsed.local_session_id.trim() : ''
        localUser = `${parsed.username.trim().toLowerCase()}:${String(parsed.role || '').trim().toLowerCase()}:${localSession}`
      }
    }
  } catch {}
  return {
    token,
    localUser,
    scopeId: supabase ? token : localUser || 'local-anon'
  }
}

export function getCurrentSessionScopeId(): string {
  return getCurrentSessionIdentity().scopeId
}

async function setSystemConfigRemote(
  key: string,
  value: unknown,
  sessionTokenOverride?: string
): Promise<{ success: boolean; error?: string; authError?: boolean }> {
  if (!supabase) return { success: true }
  try {
    const { data, error } = await callSupabaseRpc('rpc_rymon_set_system_config', {
      p_key: key,
      p_value: value,
      p_session_token: sessionTokenOverride ?? getStoredSessionToken()
    })
    if (error) {
      return { success: false, error: error.message || 'Database error saving configuration.' }
    }
    if (data && typeof data === 'object' && data.success === false) {
      return {
        success: false,
        authError: Boolean(data.auth_error),
        error: String(data.error || 'Configuration save rejected.')
      }
    }
    return { success: true }
  } catch (err: any) {
    return { success: false, error: err?.message || 'Unexpected error saving configuration.' }
  }
}

function generateCryptoCodeSegment(length: number = 4): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const out: string[] = []
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(length)
    crypto.getRandomValues(bytes)
    for (let i = 0; i < length; i++) {
      out.push(chars[bytes[i] % chars.length])
    }
  } else {
    for (let i = 0; i < length; i++) {
      out.push(chars[Math.floor(Math.random() * chars.length)])
    }
  }
  return out.join('')
}

export interface RymonLicense {
  id: number | string
  license_key: string
  game: string
  plan_duration: string
  creator_username: string
  devices_used: number
  devices_max: number
  device_hwid: string
  status: 'ACTIVE' | 'WAITING' | 'EXPIRED' | 'BANNED' | 'PAUSED'
  is_paused?: boolean
  paused_at?: string | null   // DB-persisted freeze timestamp (device-agnostic)
  pause_reason?: string | null
  expires_at: string | null
  last_heartbeat?: string
  created_at?: string
  updated_at?: string
}

export interface RymonActivity {
  id: number | string
  title: string
  event_type: string
  game?: string
  details: string
  actor_username: string
  ip_address?: string
  status: string
  created_at: string
}

// Sovereign In-Memory Fallback Seed (Only genuine Root Owner)
const SOVEREIGN_FALLBACK_ACCOUNTS: RymonAccount[] = [
  {
    id: '941a9e4e-e3cd-49de-8872-390cc7e4dcaf',
    username: 'debajoyti',
    email: 'debajoyti@greenvest.shop',
    role: 'owner',
    balance: 999628429,
    uplink: 'SOVEREIGN_ROOT',
    referral_code: 'ROOT001',
    status: 'ACTIVE',
    expires_at: '2036-10-10T00:00:00Z',
    permissions: {
      dashboard: true,
      generate_key: true,
      license_keys: true,
      telegram_bot: true,
      allow_custom_apps: true
    }
  },
  {
    id: 'b584a970-36b9-4dc1-bf32-a5f5950b42e9',
    username: 'RYZEN',
    email: 'ryzen@greenvest.shop',
    role: 'owner',
    balance: 999999,
    uplink: 'debajoyti',
    referral_code: 'RYZEN001',
    status: 'ACTIVE',
    expires_at: '2036-10-15T00:00:00Z',
    permissions: {
      dashboard: true,
      generate_key: true,
      license_keys: true,
      telegram_bot: false,
      allow_custom_apps: false
    }
  }
]

export interface RymonReferral {
  id: number
  code: string
  target_role: 'admin' | 'reseller'
  initial_balance: number
  subscription_days?: 30 | 60
  default_permissions?: RymonPermissionsMathShape | null
  created_by: string
  max_uses: number
  times_used: number
  is_active: boolean
  created_at: string
}

const SOVEREIGN_FALLBACK_REFERRALS: RymonReferral[] = [
  {
    id: 1,
    code: 'RYMON-RES30D-KEY',
    target_role: 'reseller',
    initial_balance: 5000,
    subscription_days: 30,
    created_by: 'debajoyti',
    max_uses: 5,
    times_used: 0,
    is_active: true,
    created_at: new Date().toISOString()
  },
  {
    id: 2,
    code: 'RYMON-ADM30D-MASTER',
    target_role: 'admin',
    initial_balance: 50000,
    subscription_days: 30,
    created_by: 'debajoyti',
    max_uses: 1,
    times_used: 0,
    is_active: true,
    created_at: new Date().toISOString()
  }
]

const SOVEREIGN_FALLBACK_LICENSES: RymonLicense[] = [
  {
    id: 38505,
    license_key: 'RYMON-FF-94A2-9981',
    game: 'external kernal',
    plan_duration: '1 Day',
    creator_username: 'debajoyti',
    devices_used: 2,
    devices_max: 300,
    device_hwid: 'HWID-ALPHA-77',
    status: 'ACTIVE',
    expires_at: new Date(Date.now() + 86400000).toISOString()
  },
  {
    id: 38504,
    license_key: 'RYMON-FF-4482-1092',
    game: 'external kernal',
    plan_duration: '30 Days',
    creator_username: 'debajoyti',
    devices_used: 0,
    devices_max: 1,
    device_hwid: '',
    status: 'WAITING',
    expires_at: null
  },
  {
    id: 38503,
    license_key: 'RYMON-FF-7719-2041',
    game: 'external kernal',
    plan_duration: '30 Days',
    creator_username: 'debajoyti',
    devices_used: 0,
    devices_max: 1,
    device_hwid: '',
    status: 'WAITING',
    expires_at: null
  },
  {
    id: 38502,
    license_key: 'RYMON-FF-3108-8842',
    game: 'external kernal',
    plan_duration: '1 Day',
    creator_username: 'debajoyti',
    devices_used: 1,
    devices_max: 1,
    device_hwid: 'HWID-SK-DEVICE',
    status: 'ACTIVE',
    expires_at: new Date(Date.now() + 86400000).toISOString()
  },
  {
    id: 38501,
    license_key: 'RYMON-FF-8491-3004',
    game: 'external kernal',
    plan_duration: '30 Days',
    creator_username: 'debajoyti',
    devices_used: 1,
    devices_max: 1,
    device_hwid: 'HWID-RYMON-MAIN',
    status: 'ACTIVE',
    expires_at: new Date(Date.now() + 30 * 86400000).toISOString()
  },
  {
    id: 38500,
    license_key: 'RYMON-FF-1190-7734',
    game: 'external kernal',
    plan_duration: '7 Days',
    creator_username: 'debajoyti',
    devices_used: 0,
    devices_max: 1,
    device_hwid: '',
    status: 'WAITING',
    expires_at: null
  },
  {
    id: 38499,
    license_key: 'RYMON-FF-9920-4100',
    game: 'external kernal',
    plan_duration: '1 Day',
    creator_username: 'debajoyti',
    devices_used: 1,
    devices_max: 1,
    device_hwid: 'HWID-REV-01',
    status: 'ACTIVE',
    expires_at: new Date(Date.now() + 86400000).toISOString()
  }
]

const SOVEREIGN_FALLBACK_ACTIVITIES: RymonActivity[] = [
  {
    id: 1,
    title: 'Ticket #387',
    event_type: 'KEY_GENERATED',
    game: 'external kernal',
    details: '1 Day • 300 Device(s)',
    actor_username: 'debajoyti',
    status: 'SUCCESS',
    created_at: new Date(Date.now() - 31 * 60000).toISOString()
  },
  {
    id: 2,
    title: 'Ticket #386',
    event_type: 'KEY_GENERATED',
    game: 'external kernal',
    details: '30 Days • 1 Device(s)',
    actor_username: 'debajoyti',
    status: 'SUCCESS',
    created_at: new Date(Date.now() - 10 * 3600000).toISOString()
  },
  {
    id: 3,
    title: 'Ticket #385',
    event_type: 'KEY_GENERATED',
    game: 'external kernal',
    details: '30 Days • 1 Device(s)',
    actor_username: 'debajoyti',
    status: 'SUCCESS',
    created_at: new Date(Date.now() - 11 * 3600000).toISOString()
  },
  {
    id: 4,
    title: 'Ticket #384',
    event_type: 'KEY_GENERATED',
    game: 'external kernal',
    details: '7 Days • 1 Device(s)',
    actor_username: 'debajoyti',
    status: 'SUCCESS',
    created_at: new Date(Date.now() - 13 * 3600000).toISOString()
  }
]

// ============================================================================
// 1. REAL AUTHENTICATION & LOGIN (NO FAKE LOGIN)
// ============================================================================
export async function loginWithCredentials(
  usernameInput: string,
  passwordInput: string
): Promise<{ success: boolean; user?: RymonAccount; error?: string }> {
  const cleanUser = usernameInput.trim()
  const cleanPass = passwordInput.trim()

  if (!cleanUser || !cleanPass) {
    return { success: false, error: 'Username and password are required.' }
  }

  // A. Try Remote Supabase Database (Server-Side SHA-256 Hashing RPC)
  if (supabase) {
    try {
      const { data, error } = await callSupabaseRpc('rpc_rymon_login', {
        p_username: cleanUser,
        p_password: cleanPass
      })

      if (!error && data) {
        if (data.success && data.user) {
          return { success: true, user: data.user as RymonAccount }
        } else if (data.error) {
          return { success: false, error: data.error }
        }
      }
    } catch {
      // Continue to resilient fallback
    }
  }

  // B. Sovereign Local Fallback Verification (Zero Crash Architecture)
  const localAccounts = getStoredAccounts()
  const matched = localAccounts.find(
    (a) => a.username.toLowerCase() === cleanUser.toLowerCase()
  )

  if (matched) {
    if (matched.status === 'BANNED') {
      return { success: false, error: 'Account suspended/banned by Administrator.' }
    }
    if (matched.role !== 'owner' && matched.expires_at && new Date(matched.expires_at).getTime() < Date.now()) {
      return {
        success: false,
        error: `Your ${matched.role.toUpperCase()} subscription expired on ${new Date(matched.expires_at).toLocaleDateString()}. Contact your Admin/Owner to renew (30 Days / 60 Days).`
      }
    }
    const storedPass = localStorage.getItem(`rymon_pw_${matched.username}`)
    if (storedPass && cleanPass === storedPass) {
      const localSessionId = `loc_${Date.now().toString(36)}_${generateCryptoCodeSegment(8).toLowerCase()}`
      return { success: true, user: { ...matched, local_session_id: localSessionId } }
    }
    return { success: false, error: 'Invalid password or offline server connection unavailable.' }
  }

  return { success: false, error: 'Account not found. Check username or contact Administrator.' }
}

// ============================================================================
/**
 * Checks whether two hardware IDs match, normalizing across legacy and modern formats:
 * - Strips prefixes like 'android_id:', 'install_id:', 'boot_fallback:', etc.
 * - Performs case-insensitive exact match across single or '|'-delimited multi-device entries.
 */
function areHwidsMatching(dbHwid?: string, reqHwid?: string): boolean {
  if (!dbHwid || !reqHwid) return false
  const normalize = (val: string) =>
    val.trim().toLowerCase().replace(/^(android_id:|install_id:|boot_fallback:|hwid:|device:)/, '')
  const normReq = normalize(reqHwid)
  if (!normReq) return false
  return dbHwid
    .split('|')
    .map((part) => normalize(part))
    .filter(Boolean)
    .some((part) => part === normReq)
}

function evaluateClientVersionGate(
  matchedApp: RegisteredApp | undefined | null,
  policy: SovereignSecurityPolicy | KeyAuthFallbackPolicyFields | undefined | null,
  appName: string,
  clientVersion: string
):
  | { ok: true }
  | {
      ok: false
      updateRequired: boolean
      forceUpdate: boolean
      currentVersion: string
      minVersion: string
      downloadUrl: string
      error: string
    } {
  const effectiveAppRow =
    matchedApp ||
    (isCanonicalPrimaryApp(appName)
      ? ({ id: PRIMARY_APP_ID, name: PRIMARY_APP_NAME } as RegisteredApp)
      : matchedApp)
  const verPolicy = resolveEffectiveAppVersionPolicy(effectiveAppRow, policy)
  if (!verPolicy.forceUpdate) {
    return { ok: true }
  }
  const downloadUrl = String(effectiveAppRow?.download_url || '').trim()
  if (!isComparableSemVer(verPolicy.enforcedVersion)) {
    return {
      ok: false,
      updateRequired: false,
      forceUpdate: false,
      currentVersion: verPolicy.version,
      minVersion: verPolicy.minVersion,
      downloadUrl,
      error: `Version enforcement configuration for "${appName}" is invalid. Contact administrator.`
    }
  }
  const cleanVer = (clientVersion || '').trim()
  if (!cleanVer || !isComparableSemVer(cleanVer)) {
    return {
      ok: false,
      updateRequired: true,
      forceUpdate: true,
      currentVersion: verPolicy.version,
      minVersion: verPolicy.minVersion,
      downloadUrl,
      error: `Update required: Client version parameter is required (latest: v${verPolicy.version}).`
    }
  }
  if (compareSemVer(cleanVer, verPolicy.enforcedVersion) < 0) {
    return {
      ok: false,
      updateRequired: true,
      forceUpdate: true,
      currentVersion: verPolicy.version,
      minVersion: verPolicy.minVersion,
      downloadUrl,
      error: `Update required: Please install v${verPolicy.version} (current: v${cleanVer}).`
    }
  }
  return { ok: true }
}

export async function preflightLegacyRpcVersionGate(
  appName: string,
  clientVersion: string,
  fallbackApp?: RegisteredApp | null,
  fallbackPolicy?: SovereignSecurityPolicy | null,
  requireCloudBoot: boolean = false
): Promise<
  | { ok: true }
  | {
      ok: false
      updateRequired: boolean
      forceUpdate: boolean
      currentVersion: string
      minVersion: string
      downloadUrl: string
      error: string
    }
> {
  const cleanApp = (appName || '').trim()
  let apps = getLocalRegisteredApps()
  let policy: SovereignSecurityPolicy | KeyAuthFallbackPolicyFields =
    fallbackPolicy || getSovereignSecurityPolicy()
  let authoritativeBootLoaded = false

  if (supabase || requireCloudBoot) {
    try {
      let bootData: unknown = null
      let bootErr: unknown = null
      if (supabase) {
        const res = await supabase.rpc('rpc_rymon_public_boot_config')
        bootData = res.data
        bootErr = res.error
      } else {
        const bootUrl = SOVEREIGN_CONNECT_CONFIG.endpoint_url.replace(
          /\/rpc\/[^/]+$/,
          '/rpc/rpc_rymon_public_boot_config'
        )
        const resp = await fetch(bootUrl, {
          method: 'POST',
          headers: {
            'apikey': SOVEREIGN_CONNECT_CONFIG.anon_key,
            'Authorization': `Bearer ${SOVEREIGN_CONNECT_CONFIG.anon_key}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({})
        })
        if (resp.ok) {
          bootData = await resp.json()
        } else {
          bootErr = new Error(`HTTP ${resp.status}`)
        }
      }
      if (!bootErr && bootData && typeof bootData === 'object') {
        const bootObj = bootData as { apps?: unknown; policy?: unknown }
        const bootPolicy = bootObj.policy as Record<string, unknown> | undefined
        if (
          Array.isArray(bootObj.apps) &&
          bootPolicy &&
          typeof bootPolicy === 'object' &&
          typeof bootPolicy.apk_force_update === 'boolean'
        ) {
          apps = bootObj.apps as RegisteredApp[]
          policy = bootObj.policy as KeyAuthFallbackPolicyFields
          authoritativeBootLoaded = true
        }
      }
    } catch {}
    if (!authoritativeBootLoaded) {
      return {
        ok: false,
        updateRequired: false,
        forceUpdate: false,
        currentVersion: '1.0.0',
        minVersion: '1.0.0',
        downloadUrl: '',
        error: 'Unable to verify authoritative server version policy before legacy RPC fallback.'
      }
    }
  }

  const matchedApp = authoritativeBootLoaded
    ? findRegisteredAppEntry(apps, cleanApp)
    : findRegisteredAppEntry(apps, cleanApp) || fallbackApp || undefined
  return evaluateClientVersionGate(matchedApp, policy, cleanApp, clientVersion)
}

// ============================================================================
// 3. PER-KEY VERIFICATION & HWID BINDING (STREAMER LOGIN)
// ============================================================================
export async function verifyLicenseKey(
  keyInput: string,
  hwidInput?: string,
  isWebConsole: boolean = true,
  appNameInput?: string,
  appSecretInput?: string,
  clientVersionInput?: string
): Promise<{
  valid: boolean
  key?: string
  game?: string
  plan?: string
  status?: string
  isPaused?: boolean
  pausedAt?: string
  deviceHwid?: string
  expiresAt?: string
  devicesUsed?: number
  devicesMax?: number
  createdAt?: string
  lastHeartbeat?: string
  isMaster?: boolean
  updateRequired?: boolean
  forceUpdate?: boolean
  downloadUrl?: string
  error?: string
}> {
  const cleanKey = keyInput.trim().toUpperCase()
  if (!cleanKey) return { valid: false, error: 'License key is required.' }
  if (cleanKey === 'RYMON-MASTER-KEY') {
    return { valid: false, error: 'Master key login is disabled. Use a valid generated license key.' }
  }

  // 1. Web KeyAuth License & HWID Reset Portal Login (Unlocked for ALL registered/custom apps):
  if (isWebConsole && !hwidInput) {
    if (supabase) {
      try {
        const { data: webRes, error: webErr } = await supabase.rpc('rpc_rymon_verify_web_key', {
          p_license_key: cleanKey
        })
        if (!webErr && webRes) {
          if (webRes.valid) {
            return {
              valid: true,
              key: webRes.key,
              game: webRes.game || PRIMARY_APP_NAME,
              plan: webRes.plan || '30 Days',
              status: webRes.status,
              isPaused: Boolean(webRes.is_paused),
              pausedAt: webRes.paused_at || undefined,
              deviceHwid: webRes.device_hwid || '',
              expiresAt: webRes.expires_at || undefined,
              devicesUsed: webRes.devices_used || 0,
              devicesMax: webRes.devices_max || 1,
              createdAt: webRes.created_at || undefined,
              lastHeartbeat: webRes.last_heartbeat || undefined
            }
          }
          return { valid: false, error: webRes.error || 'Invalid license key.' }
        }
      } catch {}
    }

    // Local fallback check for offline / memory demo (supports any registered/custom app)
    const localLicenses = getStoredLicenses()
    const matched = localLicenses.find((l) => l.license_key.toUpperCase() === cleanKey)
    if (matched) {
      if (matched.status === 'BANNED') {
        return { valid: false, error: 'License key has been banned by Administrator.' }
      }
      if (isLicenseEffectivelyExpired(matched, Date.now())) {
        return { valid: false, error: 'License key has expired.' }
      }
      const isPaused = isLicenseEffectivelyPaused(matched)
      return {
        valid: true,
        key: matched.license_key,
        game: matched.game || PRIMARY_APP_NAME,
        plan: matched.plan_duration,
        status: isPaused ? 'PAUSED' : matched.status,
        isPaused,
        pausedAt: matched.paused_at || undefined,
        deviceHwid: matched.device_hwid || '',
        expiresAt: matched.expires_at || undefined,
        devicesUsed: matched.devices_used,
        devicesMax: matched.devices_max,
        createdAt: matched.created_at,
        lastHeartbeat: matched.last_heartbeat
      }
    }

    return { valid: false, error: 'Invalid license key. Check key string or generate a new key.' }
  }

  // 2. Hardware Client Path (when hwidInput is explicitly provided, e.g. from external loader / client)
  if (!hwidInput || !hwidInput.trim()) {
    return { valid: false, error: 'Device HWID is required for hardware key verification.' }
  }
  const effectiveHwid = hwidInput.trim()
  const effectiveApp = (appNameInput || '').trim()
  const effectiveSecret = (appSecretInput || '').trim()
  const effectiveVersion = (clientVersionInput || '').trim()

  if (!effectiveApp) {
    return { valid: false, error: 'Application name (app) is required for hardware key verification.' }
  }
  if (!effectiveSecret) {
    return { valid: false, error: 'App Secret (secret) is required for hardware key verification.' }
  }

  // A. Supabase RPC Verification
  if (supabase) {
    try {
      const baseRpcPayload = {
        p_license_key: cleanKey,
        p_hwid: effectiveHwid,
        p_game: effectiveApp,
        p_secret: effectiveSecret
      }
      let { data, error } = await callSupabaseRpc('rpc_rymon_verify_license', {
        ...baseRpcPayload,
        p_version: effectiveVersion
      })

      // Backward-compatible retry only after enforcing active version policy when DB runs pre-migration 6-arg signature
      if (
        error &&
        ((error as { code?: string }).code === 'PGRST202' ||
          String(error.message || '').includes('Could not find the function'))
      ) {
        const versionGate = await preflightLegacyRpcVersionGate(effectiveApp, effectiveVersion)
        if (!versionGate.ok) {
          return {
            valid: false,
            updateRequired: versionGate.updateRequired,
            forceUpdate: versionGate.forceUpdate,
            downloadUrl: versionGate.downloadUrl || undefined,
            error: versionGate.error
          }
        }
        const retryRes = await callSupabaseRpc('rpc_rymon_verify_license', baseRpcPayload)
        data = retryRes.data
        error = retryRes.error
      }

      if (!error && data) {
        if (data.valid) {
          return {
            valid: true,
            key: data.key,
            game: data.game,
            plan: data.plan,
            status: data.status,
            isPaused: Boolean(data.is_paused),
            expiresAt: data.expires_at,
            devicesUsed: data.devices_used,
            devicesMax: data.devices_max,
            isMaster: data.is_master
          }
        }
        return {
          valid: false,
          updateRequired: Boolean(data.update_required),
          forceUpdate: Boolean(data.force_update),
          downloadUrl: data.download_url ? String(data.download_url) : undefined,
          error: data.error || 'License invalid'
        }
      }
      if (error) {
        return { valid: false, error: error.message || 'Verification service unavailable.' }
      }
    } catch {}
  }

  // B. Fallback Registry Verification
  const localLicenses = getStoredLicenses()
  const matched = localLicenses.find((l) => l.license_key.toUpperCase() === cleanKey)

  if (matched) {
    if (matched.status === 'BANNED') {
      return { valid: false, error: 'License key has been revoked/banned by administrator.' }
    }
    const localApps = getLocalRegisteredApps()
    const matchedAppRow = findRegisteredAppEntry(localApps, effectiveApp)
    const expectedSec = getAppSecret(effectiveApp, localApps)
    if (effectiveSecret !== expectedSec) {
      return { valid: false, error: `Invalid App Secret for "${effectiveApp}".` }
    }
    const licGame = (matched.game || PRIMARY_APP_NAME).trim()
    if (!['UNIVERSAL', 'ALL', 'ANY', 'GLOBAL'].includes(licGame.toUpperCase()) && licGame.toLowerCase() !== effectiveApp.toLowerCase()) {
      return { valid: false, error: `App Mismatch! This key is only valid for "${licGame}", not "${effectiveApp}".` }
    }
    const verGate = evaluateClientVersionGate(
      matchedAppRow,
      getSovereignSecurityPolicy(),
      effectiveApp,
      effectiveVersion
    )
    if (!verGate.ok) {
      return {
        valid: false,
        updateRequired: verGate.updateRequired,
        forceUpdate: verGate.forceUpdate,
        downloadUrl: verGate.downloadUrl || undefined,
        error: verGate.error
      }
    }
    if (isLicenseEffectivelyPaused(matched)) {
      return { valid: false, error: 'License key is paused by administrator.' }
    }
    if (isLicenseEffectivelyExpired(matched, Date.now())) {
      return { valid: false, error: 'License key has expired.' }
    }
    if (matched.device_hwid && !areHwidsMatching(matched.device_hwid, effectiveHwid) && matched.devices_used >= matched.devices_max) {
      return { valid: false, error: 'HWID mismatch! Key is locked to another device. Reset via Telegram @Rymon007bot.' }
    }

    const fallbackMs = computeDurationMsFromPlan(matched.plan_duration || '1 Day')

    const exp = matched.expires_at || new Date(Date.now() + fallbackMs).toISOString()
    matched.status = 'ACTIVE'
    matched.devices_used = Math.max(1, matched.devices_used)
    matched.device_hwid = effectiveHwid
    matched.expires_at = exp
    saveStoredLicenses(localLicenses)

    return {
      valid: true,
      key: matched.license_key,
      game: matched.game,
      plan: matched.plan_duration,
      status: 'ACTIVE',
      expiresAt: exp,
      devicesUsed: matched.devices_used,
      devicesMax: matched.devices_max
    }
  }

  return { valid: false, error: 'Invalid license key. Check key string or generate a new key.' }
}

// In-flight Promise memoization for downline tree resolutions (saves network roundtrips)
const downlinePromiseCache = new Map<string, { promise: Promise<{ set: Set<string>; ok: boolean }>; expires: number }>()

/**
 * Recursively resolves all usernames belonging to actor's downline tree along with lookup status.
 * Traverses parent (uplink) -> child relationship in full breadth/depth.
 */
async function getDownlineUsernamesWithStatus(
  actorUsername: string,
  includeSelf: boolean = true,
  force: boolean = false
): Promise<{ set: Set<string>; ok: boolean }> {
  const cleanActor = (actorUsername || '').trim().toLowerCase()
  const scope = getSessionScopeKey()
  if (!cleanActor) return { set: new Set<string>(), ok: false }

  const cacheKey = `${scope}::${cleanActor}::${includeSelf}`
  const now = Date.now()
  if (!force) {
    const cached = downlinePromiseCache.get(cacheKey)
    if (cached && cached.expires > now) {
      return cached.promise
    }
  }

  const fetchPromise = (async () => {
    const result = new Set<string>()
    if (includeSelf) result.add(cleanActor)
    const rawRes = await fetchRawAccountsList(force)
    let accounts: { username: string; uplink?: string }[] = rawRes.rows

    if (!rawRes.ok && !supabase) {
      accounts = getStoredAccounts()
    }

    const childMap = new Map<string, string[]>()
    for (const acc of accounts) {
      const parent = (acc.uplink || '').trim().toLowerCase()
      const child = (acc.username || '').trim().toLowerCase()
      if (parent && child) {
        if (!childMap.has(parent)) childMap.set(parent, [])
        childMap.get(parent)!.push(child)
      }
    }

    const queue: string[] = [cleanActor]
    while (queue.length > 0) {
      const curr = queue.shift()!
      const children = childMap.get(curr)
      if (children) {
        for (const ch of children) {
          if (!result.has(ch)) {
            result.add(ch)
            queue.push(ch)
          }
        }
      }
    }

    return { set: result, ok: rawRes.ok }
  })()

  downlinePromiseCache.set(cacheKey, { promise: fetchPromise, expires: now + 5000 })
  return fetchPromise
}

async function getDownlineUsernames(
  actorUsername: string,
  includeSelf: boolean = true,
  force: boolean = false
): Promise<Set<string>> {
  const res = await getDownlineUsernamesWithStatus(actorUsername, includeSelf, force)
  return res.set
}

function getDownlineUsernamesSync(
  actorUsername: string,
  accounts: { username: string; uplink?: string }[],
  includeSelf: boolean = true
): Set<string> {
  const cleanActor = (actorUsername || '').trim().toLowerCase()
  const result = new Set<string>()
  if (!cleanActor) return result
  if (includeSelf) result.add(cleanActor)

  const childMap = new Map<string, string[]>()
  for (const acc of accounts) {
    const parent = (acc.uplink || '').trim().toLowerCase()
    const child = (acc.username || '').trim().toLowerCase()
    if (parent && child) {
      if (!childMap.has(parent)) childMap.set(parent, [])
      childMap.get(parent)!.push(child)
    }
  }

  const queue: string[] = [cleanActor]
  while (queue.length > 0) {
    const curr = queue.shift()!
    const children = childMap.get(curr)
    if (children) {
      for (const ch of children) {
        if (!result.has(ch)) {
          result.add(ch)
          queue.push(ch)
        }
      }
    }
  }

  return result
}

async function fetchRawAccountsList(force: boolean = false): Promise<{ ok: boolean; rows: RymonAccount[] }> {
  const client = supabase
  if (!client) return { ok: false, rows: [] }
  const cacheKey = `accounts_raw:${getSessionScopeKey()}`
  return coalesceBackendRead<{ ok: boolean; rows: RymonAccount[] }>(
    cacheKey,
    3000,
    async () => {
      try {
        const { data, error } = await client.rpc('rpc_rymon_get_accounts', {
          p_session_token: getStoredSessionToken()
        })
        if (!error && Array.isArray(data)) {
          return { ok: true, rows: data as RymonAccount[] }
        }
        return { ok: false, rows: [] }
      } catch {
        return { ok: false, rows: [] }
      }
    },
    force,
    (res) => res.ok
  )
}

// ============================================================================
// 4. FETCH LICENSES & USERS (WITH HIERARCHICAL ROLE RESTRICTIONS)
// ============================================================================
export async function fetchAllLicensesResult(
  user?: RymonAccount | null,
  force: boolean = false
): Promise<{ rows: RymonLicense[]; remoteOk: boolean }> {
  // Normal streamers only control their single assigned device, no key registry access
  if (user && user.role === 'streamer') {
    return { rows: [], remoteOk: true }
  }

  const scope = getSessionScopeKey()
  const actorKey = String(user?.username || 'debajoyti').trim().toLowerCase()
  const roleKey = String(user?.role || 'owner').toLowerCase()
  return coalesceBackendRead<{ rows: RymonLicense[]; remoteOk: boolean }>(
    `licenses:${scope}:${actorKey}:${roleKey}`,
    2500,
    async () => {
      const nowMs = Date.now()
      const max365DaysMs = nowMs + 365 * 86400000
      const max365DaysIso = new Date(max365DaysMs).toISOString()
      const isRootUser = !user || user.username.toLowerCase() === 'debajoyti'

      const normalizeExpiry = (rows: RymonLicense[]): RymonLicense[] => {
        return rows.map((r) => {
          if (isLicenseEffectivelyPaused(r)) {
            return { ...r, is_paused: true, status: 'PAUSED' as const }
          }
          if (
            r.status !== 'BANNED' &&
            r.status !== 'EXPIRED' &&
            isLicenseEffectivelyExpired(r, nowMs)
          ) {
            return { ...r, status: 'EXPIRED' as const, is_paused: false }
          }
          if (r.expires_at && new Date(r.expires_at).getTime() > max365DaysMs) {
            return { ...r, expires_at: max365DaysIso }
          }
          return r
        })
      }

      if (supabase) {
        try {
          let allRows: RymonLicense[] | null = null

          const { data: rpcRows, error: rpcErr } = await supabase.rpc('rpc_rymon_get_licenses', {
            p_actor_username: user?.username || 'debajoyti',
            p_actor_password: '',
            p_session_token: getStoredSessionToken()
          })

          if (!rpcErr && Array.isArray(rpcRows)) {
            allRows = rpcRows as RymonLicense[]
          }

          if (allRows && Array.isArray(allRows)) {
            const cleanRows = normalizeExpiry(allRows)
            if (isRootUser) {
              return { rows: cleanRows, remoteOk: true }
            }
            if (user.role === 'reseller') {
              return {
                rows: cleanRows.filter(
                  (l) => (l.creator_username || '').toLowerCase() === user.username.toLowerCase()
                ),
                remoteOk: true
              }
            }
            // rpc_rymon_get_licenses already enforces recursive downline isolation in SQL
            return {
              rows: cleanRows.filter((l) => (l.creator_username || '').toLowerCase() !== 'debajoyti'),
              remoteOk: true
            }
          }
        } catch {}
      }

      const stored = normalizeExpiry(getStoredLicenses())
      if (isRootUser) {
        return { rows: stored, remoteOk: false }
      }
      if (user.role === 'reseller') {
        return {
          rows: stored.filter((l) => l.creator_username.toLowerCase() === user.username.toLowerCase()),
          remoteOk: false
        }
      }
      const allowedSet = getDownlineUsernamesSync(user.username, getStoredAccounts(), true)
      return {
        rows: stored.filter((l) => {
          const creator = l.creator_username.toLowerCase()
          return creator !== 'debajoyti' && allowedSet.has(creator)
        }),
        remoteOk: false
      }
    },
    force,
    (res) => res.remoteOk
  )
}

export async function fetchAllAccounts(
  user?: RymonAccount | null,
  force: boolean = false
): Promise<RymonAccount[]> {
  // Streamers and Resellers have ZERO access to view other accounts
  if (user && (user.role === 'reseller' || user.role === 'streamer')) {
    return []
  }

  const scope = getSessionScopeKey()
  const actorKey = String(user?.username || 'debajoyti').trim().toLowerCase()
  const roleKey = String(user?.role || 'owner').toLowerCase()
  const cached = await coalesceBackendRead<{ rows: RymonAccount[]; remoteOk: boolean }>(
    `accounts:${scope}:${actorKey}:${roleKey}`,
    2500,
    async (canCommit) => {
      const nowMs = Date.now()
      const max60DaysMs = nowMs + 60 * 86400000
      const default30DaysIso = new Date(nowMs + 30 * 86400000).toISOString()
      const max60DaysIso = new Date(max60DaysMs).toISOString()

      const isRootUser = !user || user.username.toLowerCase() === 'debajoyti'

      const normalizeAccountSubscriptions = (rows: RymonAccount[]): RymonAccount[] => {
        return rows.map((u) => {
          if (u.role === 'owner') return u
          if (!u.expires_at) {
            return { ...u, expires_at: default30DaysIso }
          }
          const expMs = new Date(u.expires_at).getTime()
          if (expMs > max60DaysMs) {
            return { ...u, expires_at: max60DaysIso }
          }
          return u
        })
      }

      if (supabase) {
        const rawRes = await fetchRawAccountsList(force)
        if (rawRes.ok) {
          const rows = normalizeAccountSubscriptions(rawRes.rows)
          if (isRootUser) {
            // Sync local storage cache only if cache was not invalidated while request was in flight
            if (canCommit()) {
              saveStoredAccounts(rows, false)
            }
            return { rows, remoteOk: true }
          }
          // rpc_rymon_get_accounts enforces recursive downline isolation for non-root owners and admins
          if (user?.role === 'owner') {
            const allowedDownlines = getDownlineUsernamesSync(user.username || '', rows, true)
            return {
              rows: rows.filter((u) => {
                const uName = String(u.username || '').toLowerCase()
                return uName !== 'debajoyti' && allowedDownlines.has(uName)
              }),
              remoteOk: true
            }
          }
          if (user?.role === 'admin') {
            return {
              rows: rows.filter((u) => {
                const uName = (u.username || '').toLowerCase()
                return uName === user.username.toLowerCase() || (u.role === 'reseller' && uName !== 'debajoyti')
              }),
              remoteOk: true
            }
          }
          return { rows, remoteOk: true }
        }
      }

      const stored = normalizeAccountSubscriptions(getStoredAccounts())
      if (isRootUser) {
        return { rows: stored, remoteOk: false }
      }
      if (user.role === 'owner') {
        const allowedDownlines = getDownlineUsernamesSync(user.username || '', stored, true)
        return {
          rows: stored.filter((u) => {
            const uName = String(u.username || '').toLowerCase()
            return uName !== 'debajoyti' && allowedDownlines.has(uName)
          }),
          remoteOk: false
        }
      }
      if (user.role === 'admin') {
        const allowedDownlines = getDownlineUsernamesSync(user.username || '', stored, false)
        return {
          rows: stored.filter((u) => {
            const uName = String(u.username || '').toLowerCase()
            const myName = String(user.username || '').toLowerCase()
            return uName === myName || (u.role === 'reseller' && allowedDownlines.has(uName))
          }),
          remoteOk: false
        }
      }
      return { rows: stored, remoteOk: false }
    },
    force,
    (res) => res.remoteOk
  )
  return cached.rows
}

export async function fetchAllActivities(
  user?: RymonAccount | null,
  force: boolean = false
): Promise<RymonActivity[]> {
  const scope = getSessionScopeKey()
  const userLower = String(user?.username || '').toLowerCase()
  const roleKey = String(user?.role || 'owner').toLowerCase()
  const cached = await coalesceBackendRead<{ rows: RymonActivity[]; remoteOk: boolean }>(
    `activities:${scope}:${userLower || 'debajoyti'}:${roleKey}`,
    2000,
    async () => {
      if (supabase) {
        try {
          const { data, error } = await supabase.rpc('rpc_rymon_get_activities', {
            p_session_token: getStoredSessionToken(),
            p_limit: 30
          })

          if (!error && Array.isArray(data)) {
            return { rows: data as RymonActivity[], remoteOk: true }
          }
        } catch {}
      }
      const storedActs = getStoredActivities()
      const isRootUser = !user || userLower === 'debajoyti'
      if (isRootUser) {
        return { rows: storedActs.slice(0, 30), remoteOk: false }
      }
      if (user.role === 'reseller') {
        return {
          rows: storedActs
            .filter((a) => (a.actor_username || '').toLowerCase() === userLower)
            .slice(0, 20),
          remoteOk: false
        }
      }
      const allowedDownlines = getDownlineUsernamesSync(user?.username || '', getStoredAccounts(), true)
      return {
        rows: storedActs
          .filter((a) => {
            const actor = (a.actor_username || '').toLowerCase()
            return actor !== 'debajoyti' && allowedDownlines.has(actor)
          })
          .slice(0, 30),
        remoteOk: false
      }
    },
    force,
    (res) => res.remoteOk
  )
  return cached.rows
}

// ============================================================================
// 4B. DYNAMIC KEY PRICING ENGINE (GLOBAL DEFAULT + INDIVIDUAL USER RATES)
// ============================================================================
// DEFAULT_KEY_PRICES is defined in rymonKeyMath.ts and re-exported above.

const GLOBAL_PRICE_STORAGE_KEY = 'rymon_global_key_prices_v1'
const APP_PRICE_STORAGE_KEY = 'rymon_app_key_prices_v1'
const USER_CUSTOM_PRICE_STORAGE_KEY = 'rymon_user_custom_prices_v1'

function invalidatePricingCache(): void {
  invalidateBackendCache(['pricing:'])
}

export async function syncPricingFromSupabase(force: boolean = false): Promise<{
  globalPrices: Record<string, number>
  appPricesMaps: Record<string, Record<string, number>>
  customUserMaps: Record<string, Record<string, number>>
}> {
  return coalesceBackendRead(
    `pricing:${getSessionScopeKey()}`,
    60000,
    async (canCommit) => {
      if (supabase) {
        try {
          const { data, error } = await supabase
            .from('rymon_system_config')
            .select('key, value')
            .in('key', ['global_key_prices', 'app_key_prices', 'user_custom_prices'])

          if (!error && Array.isArray(data) && canCommit()) {
            for (const row of data) {
              if (row.key === 'global_key_prices' && row.value && typeof row.value === 'object') {
                const merged = { ...DEFAULT_KEY_PRICES, ...(row.value as Record<string, number>) }
                try {
                  localStorage.setItem(GLOBAL_PRICE_STORAGE_KEY, JSON.stringify(merged))
                } catch {}
              } else if (row.key === 'app_key_prices' && row.value && typeof row.value === 'object') {
                try {
                  localStorage.setItem(APP_PRICE_STORAGE_KEY, JSON.stringify(row.value))
                } catch {}
              } else if (row.key === 'user_custom_prices' && row.value && typeof row.value === 'object') {
                try {
                  localStorage.setItem(USER_CUSTOM_PRICE_STORAGE_KEY, JSON.stringify(row.value))
                } catch {}
              }
            }
          }
        } catch {}
      }
      return {
        globalPrices: getGlobalPriceMap(),
        appPricesMaps: getAllAppPriceMaps(),
        customUserMaps: getAllUserCustomPriceMaps()
      }
    },
    force
  )
}

export function getGlobalPriceMap(): Record<string, number> {
  try {
    const raw = localStorage.getItem(GLOBAL_PRICE_STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw)
      return { ...DEFAULT_KEY_PRICES, ...parsed }
    }
  } catch {}
  return { ...DEFAULT_KEY_PRICES }
}

export async function saveGlobalPriceMapWithSync(
  prices: Record<string, number>
): Promise<{ success: boolean; prices: Record<string, number>; error?: string; authError?: boolean }> {
  const prev = getGlobalPriceMap()
  if (!isCurrentSessionRootOwner()) {
    return { success: false, prices: prev, error: 'Root Owner (@debajoyti) access required.' }
  }
  const clean: Record<string, number> = { ...DEFAULT_KEY_PRICES }
  for (const k of Object.keys(DEFAULT_KEY_PRICES)) {
    const val = Number(prices[k])
    if (!Number.isNaN(val) && val >= 0) {
      clean[k] = Math.round(val)
    }
  }
  if (supabase) {
    const remoteRes = await setSystemConfigRemote('global_key_prices', clean)
    if (!remoteRes.success) {
      return {
        success: false,
        prices: prev,
        error: remoteRes.error || 'Failed to save global prices to cloud.',
        authError: remoteRes.authError,
      }
    }
  }
  invalidatePricingCache()
  try {
    localStorage.setItem(GLOBAL_PRICE_STORAGE_KEY, JSON.stringify(clean))
  } catch {}
  return { success: true, prices: clean }
}

export function saveGlobalPriceMap(prices: Record<string, number>): Record<string, number> {
  if (!isCurrentSessionRootOwner()) {
    return getGlobalPriceMap()
  }
  invalidatePricingCache()
  const clean: Record<string, number> = { ...DEFAULT_KEY_PRICES }
  for (const k of Object.keys(DEFAULT_KEY_PRICES)) {
    const val = Number(prices[k])
    if (!Number.isNaN(val) && val >= 0) {
      clean[k] = Math.round(val)
    }
  }
  try {
    localStorage.setItem(GLOBAL_PRICE_STORAGE_KEY, JSON.stringify(clean))
  } catch {}
  if (supabase) {
    void setSystemConfigRemote('global_key_prices', clean)
  }
  return clean
}

export function getAllAppPriceMaps(): Record<string, Record<string, number>> {
  try {
    const raw = localStorage.getItem(APP_PRICE_STORAGE_KEY)
    if (raw) {
      return JSON.parse(raw) || {}
    }
  } catch {}
  return {}
}

export function getAppPriceMap(appName: string): Record<string, number> | null {
  if (!appName) return null
  const cleanApp = isCanonicalPrimaryApp(appName) ? PRIMARY_APP_NAME : appName.trim().toLowerCase()
  const all = getAllAppPriceMaps()
  const key = Object.keys(all).find((k) => k.trim().toLowerCase() === cleanApp)
  return key ? all[key] : null
}

// Serialize same-client app_key_prices writes so sequential saves/clears
// read the immediately preceding write cleanly before calling rpc_rymon_set_system_config.
let appPriceMutationChain: Promise<void> = Promise.resolve()

function enqueueAppPriceMutation<T>(task: () => Promise<T>): Promise<T> {
  const run = appPriceMutationChain.then(task, task)
  appPriceMutationChain = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

export async function saveAppPriceMapWithSync(
  appName: string,
  prices: Record<string, number>
): Promise<{ success: boolean; prices: Record<string, number>; error?: string; authError?: boolean }> {
  return enqueueAppPriceMutation(async () => {
    const prev = getAppPriceMap(appName) || getGlobalPriceMap()
    if (!isCurrentSessionRootOwner()) {
      return { success: false, prices: prev, error: 'Root Owner (@debajoyti) access required.' }
    }
    const cleanKey = isCanonicalPrimaryApp(appName) ? PRIMARY_APP_NAME : appName.trim().toLowerCase()
    const all = getAllAppPriceMaps()
    const existingKey = Object.keys(all).find((k) => k.trim().toLowerCase() === cleanKey) || cleanKey
    const base = getGlobalPriceMap()
    const cleanMap: Record<string, number> = {}
    for (const k of Object.keys(DEFAULT_KEY_PRICES)) {
      const val = Number(prices[k])
      cleanMap[k] = !Number.isNaN(val) && val >= 0 ? Math.round(val) : base[k]
    }
    let merged: Record<string, Record<string, number>> = { ...all, [existingKey]: cleanMap }
    const sb = supabase
    if (sb) {
      try {
        const { data, error: readErr } = await sb
          .from('rymon_system_config')
          .select('value')
          .eq('key', 'app_key_prices')
          .maybeSingle()
        if (readErr) {
          return {
            success: false,
            prices: prev,
            error: readErr.message || `Failed to read cloud rates before saving "${appName}".`,
          }
        }
        const freshFromDb = (
          data?.value && typeof data.value === 'object' && !Array.isArray(data.value)
            ? data.value
            : {}
        ) as Record<string, Record<string, number>>
        const dbExistingKey =
          Object.keys(freshFromDb).find((k) => k.trim().toLowerCase() === cleanKey) || existingKey
        merged = { ...freshFromDb, [dbExistingKey]: cleanMap }
      } catch (err: any) {
        return {
          success: false,
          prices: prev,
          error: err?.message || `Network error reading cloud rates before saving "${appName}".`,
        }
      }
      const remoteRes = await setSystemConfigRemote('app_key_prices', merged)
      if (!remoteRes.success) {
        return {
          success: false,
          prices: prev,
          error: remoteRes.error || `Failed to save rates for "${appName}" to cloud.`,
          authError: remoteRes.authError,
        }
      }
    }
    invalidatePricingCache()
    try {
      localStorage.setItem(APP_PRICE_STORAGE_KEY, JSON.stringify(merged))
    } catch {}
    return { success: true, prices: cleanMap }
  })
}

export async function clearAppPriceMapWithSync(
  appName: string
): Promise<{ success: boolean; error?: string; authError?: boolean }> {
  return enqueueAppPriceMutation(async () => {
    if (!isCurrentSessionRootOwner()) {
      return { success: false, error: 'Root Owner (@debajoyti) access required.' }
    }
    if (!appName) return { success: true }
    const cleanKey = isCanonicalPrimaryApp(appName) ? PRIMARY_APP_NAME : appName.trim().toLowerCase()
    const all = getAllAppPriceMaps()
    const existingKey = Object.keys(all).find((k) => k.trim().toLowerCase() === cleanKey)
    const localNext = { ...all }
    if (existingKey) delete localNext[existingKey]

    let nextRemote = localNext
    const sb = supabase
    if (sb) {
      try {
        const { data, error: readErr } = await sb
          .from('rymon_system_config')
          .select('value')
          .eq('key', 'app_key_prices')
          .maybeSingle()
        if (readErr) {
          return {
            success: false,
            error: readErr.message || `Failed to read cloud rates before clearing "${appName}".`,
          }
        }
        const freshFromDb = {
          ...(data?.value && typeof data.value === 'object' && !Array.isArray(data.value)
            ? (data.value as Record<string, Record<string, number>>)
            : {}),
        }
        const matchKey = Object.keys(freshFromDb).find((k) => k.trim().toLowerCase() === cleanKey)
        if (matchKey) delete freshFromDb[matchKey]
        nextRemote = freshFromDb
      } catch (err: any) {
        return {
          success: false,
          error: err?.message || `Network error reading cloud rates before clearing "${appName}".`,
        }
      }
      const remoteRes = await setSystemConfigRemote('app_key_prices', nextRemote)
      if (!remoteRes.success) {
        return {
          success: false,
          error: remoteRes.error || `Failed to clear custom rates for "${appName}" in cloud.`,
          authError: remoteRes.authError,
        }
      }
    }
    invalidatePricingCache()
    try {
      localStorage.setItem(APP_PRICE_STORAGE_KEY, JSON.stringify(nextRemote))
    } catch {}
    return { success: true }
  })
}

export function saveAppPriceMap(
  appName: string,
  prices: Record<string, number>
): Record<string, number> {
  if (!isCurrentSessionRootOwner()) {
    return getAppPriceMap(appName) || getGlobalPriceMap()
  }
  invalidatePricingCache()
  const cleanKey = isCanonicalPrimaryApp(appName) ? PRIMARY_APP_NAME : appName.trim().toLowerCase()
  const all = getAllAppPriceMaps()
  const existingKey = Object.keys(all).find((k) => k.trim().toLowerCase() === cleanKey) || cleanKey
  const base = getGlobalPriceMap()
  const cleanMap: Record<string, number> = {}
  for (const k of Object.keys(DEFAULT_KEY_PRICES)) {
    const val = Number(prices[k])
    cleanMap[k] = !Number.isNaN(val) && val >= 0 ? Math.round(val) : base[k]
  }
  all[existingKey] = cleanMap
  try {
    localStorage.setItem(APP_PRICE_STORAGE_KEY, JSON.stringify(all))
  } catch {}
  const sb = supabase
  if (sb) {
    sb
      .from('rymon_system_config')
      .select('value')
      .eq('key', 'app_key_prices')
      .maybeSingle()
      .then(({ data }) => {
        const freshFromDb = (data?.value && typeof data.value === 'object'
          ? data.value
          : all) as Record<string, Record<string, number>>
        const merged = { ...freshFromDb, [existingKey]: cleanMap }
        try {
          localStorage.setItem(APP_PRICE_STORAGE_KEY, JSON.stringify(merged))
        } catch {}
        void setSystemConfigRemote('app_key_prices', merged)
      }, () => {
        void setSystemConfigRemote('app_key_prices', all)
      })
  }
  return cleanMap
}

export function clearAppPriceMap(appName: string): void {
  if (!isCurrentSessionRootOwner()) return
  invalidatePricingCache()
  if (!appName) return
  const cleanKey = isCanonicalPrimaryApp(appName) ? PRIMARY_APP_NAME : appName.trim().toLowerCase()
  const all = getAllAppPriceMaps()
  const existingKey = Object.keys(all).find((k) => k.trim().toLowerCase() === cleanKey)
  if (existingKey) {
    delete all[existingKey]
    try {
      localStorage.setItem(APP_PRICE_STORAGE_KEY, JSON.stringify(all))
    } catch {}
  }
  const sb = supabase
  if (sb) {
    sb
      .from('rymon_system_config')
      .select('value')
      .eq('key', 'app_key_prices')
      .maybeSingle()
      .then(({ data }) => {
        const freshFromDb = {
          ...((data?.value && typeof data.value === 'object' ? data.value : all) as Record<string, Record<string, number>>)
        }
        const matchKey = Object.keys(freshFromDb).find((k) => k.trim().toLowerCase() === cleanKey)
        if (matchKey) delete freshFromDb[matchKey]
        try {
          localStorage.setItem(APP_PRICE_STORAGE_KEY, JSON.stringify(freshFromDb))
        } catch {}
        void setSystemConfigRemote('app_key_prices', freshFromDb)
      }, () => {
        void setSystemConfigRemote('app_key_prices', all)
      })
  }
}

export function getAllUserCustomPriceMaps(): Record<string, Record<string, number>> {
  try {
    const raw = localStorage.getItem(USER_CUSTOM_PRICE_STORAGE_KEY)
    if (raw) {
      return JSON.parse(raw) || {}
    }
  } catch {}
  return {}
}

export function getUserCustomPriceMap(username: string): Record<string, number> | null {
  if (!username) return null
  const all = getAllUserCustomPriceMaps()
  const key = Object.keys(all).find((u) => u.toLowerCase() === username.trim().toLowerCase())
  return key ? all[key] : null
}

export function saveUserCustomPriceMap(
  username: string,
  prices: Record<string, number>
): Record<string, number> {
  invalidatePricingCache()
  const cleanUser = username.trim()
  const all = getAllUserCustomPriceMaps()
  const existingKey = Object.keys(all).find((u) => u.toLowerCase() === cleanUser.toLowerCase()) || cleanUser
  const base = getGlobalPriceMap()
  const cleanMap: Record<string, number> = {}
  for (const k of Object.keys(DEFAULT_KEY_PRICES)) {
    const val = Number(prices[k])
    cleanMap[k] = !Number.isNaN(val) && val >= 0 ? Math.round(val) : base[k]
  }
  all[existingKey] = cleanMap
  try {
    localStorage.setItem(USER_CUSTOM_PRICE_STORAGE_KEY, JSON.stringify(all))
  } catch {}
  const sb = supabase
  if (sb) {
    sb
      .from('rymon_system_config')
      .select('value')
      .eq('key', 'user_custom_prices')
      .maybeSingle()
      .then(({ data }) => {
        const freshFromDb = (data?.value && typeof data.value === 'object'
          ? data.value
          : all) as Record<string, Record<string, number>>
        const merged = { ...freshFromDb, [existingKey]: cleanMap }
        try {
          localStorage.setItem(USER_CUSTOM_PRICE_STORAGE_KEY, JSON.stringify(merged))
        } catch {}
        void setSystemConfigRemote('user_custom_prices', merged)
      }, () => {
        void setSystemConfigRemote('user_custom_prices', all)
      })
  }
  return cleanMap
}

export function clearUserCustomPriceMap(username: string): void {
  invalidatePricingCache()
  if (!username) return
  const all = getAllUserCustomPriceMaps()
  const existingKey = Object.keys(all).find((u) => u.toLowerCase() === username.trim().toLowerCase())
  if (existingKey) {
    delete all[existingKey]
    try {
      localStorage.setItem(USER_CUSTOM_PRICE_STORAGE_KEY, JSON.stringify(all))
    } catch {}
    const sb = supabase
    if (sb) {
      sb
        .from('rymon_system_config')
        .select('value')
        .eq('key', 'user_custom_prices')
        .maybeSingle()
        .then(({ data }) => {
          const freshFromDb = {
            ...((data?.value && typeof data.value === 'object' ? data.value : all) as Record<string, Record<string, number>>)
          }
          delete freshFromDb[existingKey]
          const lowerMatch = Object.keys(freshFromDb).find((u) => u.toLowerCase() === username.trim().toLowerCase())
          if (lowerMatch) delete freshFromDb[lowerMatch]
          try {
            localStorage.setItem(USER_CUSTOM_PRICE_STORAGE_KEY, JSON.stringify(freshFromDb))
          } catch {}
          void setSystemConfigRemote('user_custom_prices', freshFromDb)
        }, () => {
          void setSystemConfigRemote('user_custom_prices', all)
        })
    }
  }
}

export function getEffectivePriceMap(username?: string, _role?: string, game?: string): Record<string, number> {
  return resolveEffectivePriceMap({
    globalPrices: getGlobalPriceMap(),
    appPricesMap: getAllAppPriceMaps(),
    userCustomPrices: getAllUserCustomPriceMaps(),
    username,
    game
  })
}

// ============================================================================
// 5. ATOMIC KEY GENERATION & WALLET DEDUCTION
// ============================================================================
export async function generateLicenseKeyBackend(params: {
  creator: RymonAccount
  game: string
  duration: string
  customPrefix?: string
  devicesMax?: number
  quantity?: number
}): Promise<{
  success: boolean
  key?: string
  keys?: string[]
  remainingBalance?: number
  license?: RymonLicense
  authError?: boolean
  error?: string
}> {
  const { creator, game, duration: rawDuration, customPrefix, devicesMax = 1, quantity = 1 } = params
  const safeQuantity = Math.min(50, Math.max(1, Math.floor(Number(quantity) || 1)))
  const safeDevices = Math.max(1, Math.floor(Number(devicesMax) || 1))

  const ALLOWED_DURATIONS = ['2 Hours', '1 Day', '3 Days', '7 Days', '15 Days', '30 Days']
  const duration = ALLOWED_DURATIONS.includes(rawDuration) ? rawDuration : '1 Day'

  const effectiveMap = getEffectivePriceMap(creator.username, creator.role, game)
  const normalizedDuration = duration.replace(/^(\d+)\s+Day$/, '$1 Days')
  const baseUnitPrice =
    effectiveMap[duration] ??
    effectiveMap[normalizedDuration] ??
    DEFAULT_KEY_PRICES[normalizedDuration] ??
    35

  const isPrimary = isCanonicalPrimaryApp(game)
  const policy = getSovereignSecurityPolicy()
  const appsList = await fetchRegisteredApps().catch(() => getLocalRegisteredApps())
  const limits = resolveUserLimits(creator, policy)

  if (!limits.canGenerateKeys) {
    return {
      success: false,
      error: 'Permission Denied: Key generation is disabled for your account. Contact @debajoyti.'
    }
  }

  // 1A. Exclusive Per-App Permission Enforcement (primary app + Custom Registered Apps)
  if (!isUserAllowedForApp(creator, game, policy, appsList)) {
    return {
      success: false,
      error: `Permission Denied: Your account/role is not authorized for "${game}". Contact @debajoyti for access.`
    }
  }

  // 1A-2. Trial Key (2 Hours) Role + Per-User Override Enforcement
  if (duration.toLowerCase().includes('hour') && !limits.allowTrialKeys) {
    return {
      success: false,
      error: `Policy Violation: Trial (2 Hours) key generation is disabled for your ${creator.role} account.`
    }
  }

  // 1C. Strict Role & Per-User Device / Bulk Limits Enforcement
  if (safeDevices > limits.maxDevices) {
    return {
      success: false,
      error: `Strict Policy Violation: Device limit is capped at ${limits.maxDevices} device(s) per key for your account.`
    }
  }
  if (safeQuantity > limits.maxBulk) {
    return {
      success: false,
      error: `Strict Policy Violation: Batch limit is capped at ${limits.maxBulk} keys per generation for your account.`
    }
  }

  const singleKeyCost = baseUnitPrice * safeDevices
  const totalCost = singleKeyCost * safeQuantity

  const prefix = sanitizeLicensePrefix(customPrefix)
  if (prefix.includes('MASTER') || prefix.includes('OWNER')) {
    return {
      success: false,
      error: 'Invalid custom prefix: MASTER and OWNER tokens are permanently disallowed.'
    }
  }
  let gameTag = 'APP'
  if (isPrimary) gameTag = 'EK'
  else {
    const clean = game.replace(/[^a-zA-Z0-9]/g, '').toUpperCase()
    gameTag = clean.length >= 2 ? clean.substring(0, 2) : 'APP'
  }

  const generatedKeys: string[] = []
  const usedSet = new Set<string>()
  while (generatedKeys.length < safeQuantity) {
    const b1 = generateCryptoCodeSegment(4)
    const b2 = generateCryptoCodeSegment(4)
    const candidate = `${prefix}-${gameTag}-${b1}-${b2}`
    if (!usedSet.has(candidate)) {
      usedSet.add(candidate)
      generatedKeys.push(candidate)
    }
  }
  const newKey = generatedKeys[0]

  // A. Direct Supabase Database Transaction (Session-enforced + Atomic wallet deduction)
  if (supabase) {
    try {
      const effectivePlanDuration = duration
      const { data: rpcRes, error: rpcErr } = await callSupabaseRpc('rpc_rymon_generate_key', {
        p_creator_username: creator.username,
        p_game: game,
        p_plan: effectivePlanDuration,
        p_custom_prefix: prefix,
        p_devices_max: safeDevices,
        p_quantity: safeQuantity,
        p_session_token: getStoredSessionToken()
      })

      if (rpcErr) {
        return { success: false, error: rpcErr.message || 'Database error generating key.' }
      }

      if (rpcRes) {
        if (!rpcRes.success) {
          return {
            success: false,
            authError: Boolean(rpcRes.auth_error),
            error: rpcRes.error || 'Failed to generate key.'
          }
        }

        const remainingBalance = rpcRes.remaining_balance !== undefined ? Number(rpcRes.remaining_balance) : undefined
        if (remainingBalance !== undefined) {
          const accounts = getStoredAccounts()
          const aIdx = accounts.findIndex((a) => (a.username || '').toLowerCase() === creator.username.toLowerCase())
          if (aIdx !== -1) {
            accounts[aIdx].balance = remainingBalance
            saveStoredAccounts(accounts)
          }
          try {
            const rawSession = localStorage.getItem('rymon_session_user')
            if (rawSession) {
              const u = JSON.parse(rawSession)
              if ((u.username || '').toLowerCase() === creator.username.toLowerCase()) {
                u.balance = remainingBalance
                localStorage.setItem('rymon_session_user', JSON.stringify(u))
              }
            }
          } catch {}
        }

        const outKeys: string[] = rpcRes.keys || [rpcRes.key]
        const firstKey: string = rpcRes.key || outKeys[0]

        return {
          success: true,
          key: firstKey,
          keys: outKeys,
          remainingBalance,
          license: rpcRes.license as RymonLicense
        }
      }
    } catch (e: any) {
      return { success: false, error: e?.message || 'Unexpected error generating key.' }
    }
  }

  // B. Local Fallback Check
  if (creator.role !== 'owner' && creator.expires_at && new Date(creator.expires_at).getTime() < Date.now()) {
    return {
      success: false,
      error: `Your ${creator.role.toUpperCase()} subscription expired on ${new Date(creator.expires_at).toLocaleDateString()}. Contact your Admin/Owner to renew (30 Days / 60 Days).`
    }
  }
  if (creator.role !== 'owner' && creator.balance < totalCost) {
    return {
      success: false,
      error: `Insufficient wallet balance! ${safeQuantity} key${safeQuantity > 1 ? 's' : ''} require ₹${totalCost.toLocaleString('en-IN')}, but current balance is ₹${creator.balance.toLocaleString('en-IN')}.`
    }
  }

  const effectivePlanDurationFallback = duration

  const newLics: RymonLicense[] = generatedKeys.map((k, idx) => ({
    id: Math.floor(38508 + Math.random() * 1000) + idx,
    license_key: k,
    game,
    plan_duration: effectivePlanDurationFallback,
    creator_username: creator.username,
    devices_used: 0,
    devices_max: safeDevices,
    device_hwid: '',
    status: 'WAITING',
    expires_at: null,
    created_at: new Date().toISOString()
  }))

  const newBalance = creator.role === 'owner' ? creator.balance : Math.max(0, creator.balance - totalCost)

  const accounts = getStoredAccounts()
  const accIndex = accounts.findIndex((a) => (a.username || '').toLowerCase() === (creator.username || '').toLowerCase())
  if (accIndex >= 0) {
    accounts[accIndex].balance = newBalance
    saveStoredAccounts(accounts)
  }

  const licenses = getStoredLicenses()
  saveStoredLicenses([...newLics, ...licenses])

  const newAct: RymonActivity = {
    id: Date.now(),
    title: safeQuantity > 1 ? `Bulk Generated ${safeQuantity} Keys` : `Key Generated #${newLics[0].id}`,
    event_type: 'KEY_GENERATED',
    game,
    details: `${safeQuantity}x ${effectivePlanDurationFallback} • ${safeDevices} Device(s) • Cost: ${creator.role === 'owner' ? 'FREE (Owner)' : `₹${totalCost}`}`,
    actor_username: creator.username,
    status: 'SUCCESS',
    created_at: new Date().toISOString()
  }
  saveStoredActivities([newAct, ...getStoredActivities()])

  return {
    success: true,
    key: newKey,
    keys: generatedKeys,
    remainingBalance: newBalance,
    license: newLics[0]
  }
}

// ============================================================================
// 6. TOP UP / TRANSFER USER BALANCE (OWNER FREE MINT vs ADMIN WALLET TRANSFER)
// ============================================================================
export async function topUpUserBalanceBackend(
  targetUsername: string,
  amount: number,
  mode: 'set' | 'add',
  actorUsername: string = 'debajoyti'
): Promise<{ success: boolean; newBalance?: number; actorRemainingBalance?: number; error?: string }> {
  const cleanTarget = targetUsername.trim()
  const cleanActor = (actorUsername || 'debajoyti').trim()
  const isRootOwner = cleanActor.toLowerCase() === 'debajoyti'
  const isPrivilegedOwner = isRootOwner || cleanActor.toLowerCase() === 'ryzen'

  if (cleanTarget.toLowerCase() === 'debajoyti') {
    return { success: false, error: 'Root Owner has infinite balance and does not need top-up.' }
  }

  if (supabase) {
    try {
      const sessionToken = getStoredSessionToken()
      const { data: targetResp } = await supabase.rpc('rpc_rymon_get_account', {
        p_username: cleanTarget,
        p_session_token: sessionToken
      })
      const targetUser = targetResp?.found ? targetResp : null

      if (!targetUser) {
        return { success: false, error: targetResp?.error || `User @${cleanTarget} not found in database.` }
      }

      if (amount < 0 || (!isPrivilegedOwner && amount <= 0) || (mode === 'add' && amount <= 0)) {
        return { success: false, error: 'Transfer amount must be greater than ₹0.' }
      }

      if (!isRootOwner) {
        const allowedDownlines = await getDownlineUsernames(cleanActor, false)
        if (!allowedDownlines.has(String(targetUser?.username || '').toLowerCase())) {
          return {
            success: false,
            error: `Power restriction: @${targetUser.username} is outside your downline.`
          }
        }
      }

      const { data: rpcRes, error: rpcErr } = await callSupabaseRpc('rpc_rymon_transfer_balance', {
        p_sender_username: cleanActor,
        p_target_username: cleanTarget,
        p_amount: amount,
        p_mode: isPrivilegedOwner ? mode : 'add',
        p_session_token: sessionToken
      })

      if (rpcErr) {
        return { success: false, error: rpcErr.message || 'Transfer failed.' }
      }

      if (rpcRes) {
        if (!rpcRes.success) {
          return { success: false, error: rpcRes.error || 'Transfer failed.' }
        }

        if (rpcRes.sender_balance !== undefined) {
          const accounts = getStoredAccounts()
          const aIdx = accounts.findIndex((a) => (a.username || '').toLowerCase() === cleanActor.toLowerCase())
          if (aIdx !== -1) {
            accounts[aIdx].balance = Number(rpcRes.sender_balance)
            saveStoredAccounts(accounts)
          }
          try {
            const rawSession = localStorage.getItem('rymon_session_user')
            if (rawSession) {
              const u = JSON.parse(rawSession)
              if ((u.username || '').toLowerCase() === cleanActor.toLowerCase()) {
                u.balance = Number(rpcRes.sender_balance)
                localStorage.setItem('rymon_session_user', JSON.stringify(u))
              }
            }
          } catch {}
        }

        return {
          success: true,
          newBalance: Number(rpcRes.target_balance),
          actorRemainingBalance: rpcRes.sender_balance !== undefined ? Number(rpcRes.sender_balance) : undefined
        }
      }
      return { success: false, error: 'Unexpected empty response during transfer.' }
    } catch (e: any) {
      return { success: false, error: e?.message || 'Network error during balance transfer.' }
    }
  }

  // Fallback storage update
  const accounts = getStoredAccounts()
  const matched = accounts.find((a) => (a.username || '').toLowerCase() === cleanTarget.toLowerCase())
  if (!matched) return { success: false, error: 'User not found' }

  let actorRemainingBalance: number | undefined = undefined
  if (!isRootOwner) {
    const actorAcc = accounts.find((a) => (a.username || '').toLowerCase() === cleanActor.toLowerCase())
    if (!actorAcc || (actorAcc.role !== 'admin' && actorAcc.role !== 'owner')) {
      return { success: false, error: 'Power restriction: Only Owner or Admin can fund accounts.' }
    }
    const allowedDownlines = getDownlineUsernamesSync(cleanActor, accounts, false)
    if (!allowedDownlines.has(String(matched.username || '').toLowerCase())) {
      return { success: false, error: `Power restriction: @${matched.username} is outside your downline.` }
    }
    if (actorAcc.balance < amount) {
      return { success: false, error: `Insufficient wallet balance (Available: ₹${actorAcc.balance}).` }
    }
    actorAcc.balance = Math.max(0, actorAcc.balance - amount)
    actorRemainingBalance = actorAcc.balance
  }

  const nextBal = isRootOwner && mode === 'set' ? amount : matched.balance + amount
  matched.balance = nextBal
  saveStoredAccounts(accounts)

  const newAct: RymonActivity = {
    id: Date.now(),
    title: isRootOwner ? (mode === 'set' ? 'Owner Balance Set' : 'Owner Balance Credit') : 'Admin Wallet Transfer',
    event_type: 'BALANCE_CREDIT',
    details: isRootOwner && mode === 'set'
      ? `Set exact balance for @${cleanTarget} to ₹${nextBal.toLocaleString('en-IN')}`
      : `Credited ₹${amount.toLocaleString('en-IN')} to @${cleanTarget} (New Bal: ₹${nextBal.toLocaleString('en-IN')})`,
    actor_username: cleanActor,
    status: 'SUCCESS',
    created_at: new Date().toISOString()
  }
  saveStoredActivities([newAct, ...getStoredActivities()])

  return { success: true, newBalance: nextBal, actorRemainingBalance }
}

// ============================================================================
export interface SovereignSecurityPolicy {
  client_hwid_limit_per_day: number // 0 = Disabled, default 1 per key per 24h for end-customers
  allow_client_self_reset: boolean // default true
  reseller_hwid_limit_per_day: number // 0 = Unlimited, default 2 per key per 24h for resellers
  auto_pause_keys_on_reseller_expiry?: boolean // default true
  admin_sub_renew_fee_30d: number // default 0 (₹0 or custom fee for Admin renewing a Reseller for 30D)
  admin_sub_renew_fee_60d: number // default 0 (₹0 or custom fee for Admin renewing a Reseller for 60D)
  apk_latest_version: string // default '1.0.0'
  apk_min_version: string // default '1.0.0'
  apk_force_update: boolean // default true
  apk_release_notes: string
  // Owner Multi-App & Reseller Generation Restrictions
  allow_reseller_custom_apps: boolean // default false (Resellers restricted to primary app only)
  allow_admin_custom_apps: boolean    // default true (Admins can generate custom app keys)
  reseller_max_devices_limit: number  // default 1 (Max devices allowed per key for resellers)
  reseller_max_bulk_limit: number     // default 10 (Max keys generated in one batch by reseller)
  // Role Device Lock & Trial Key Controls (persisted across sessions)
  admin_single_device_only?: boolean   // default false (when true, Admins limited to 1 device per key)
  allow_admin_trial_keys?: boolean     // default true (Admins allowed to mint 2 Hours trial keys)
  allow_reseller_trial_keys?: boolean  // default false (Resellers allowed to mint 2 Hours trial keys)
}

const SECURITY_POLICY_STORAGE_KEY = 'rymon_sovereign_security_policy_v1'
const PAUSED_TIMESTAMPS_STORAGE_KEY = 'rymon_paused_key_timestamps_v1'
const HWID_RESET_LOG_STORAGE_KEY = 'rymon_hwid_reset_daily_log_v1'

const DEFAULT_SECURITY_POLICY: SovereignSecurityPolicy = {
  client_hwid_limit_per_day: 1,
  allow_client_self_reset: true,
  reseller_hwid_limit_per_day: 2,
  auto_pause_keys_on_reseller_expiry: true,
  admin_sub_renew_fee_30d: 0,
  admin_sub_renew_fee_60d: 0,
  apk_latest_version: '1.0.0',
  apk_min_version: '1.0.0',
  apk_force_update: true,
  apk_release_notes: 'v1.0.0 Strict KeyAuth Connect Release',
  allow_reseller_custom_apps: false,
  allow_admin_custom_apps: true,
  reseller_max_devices_limit: 1,
  reseller_max_bulk_limit: 10,
  admin_single_device_only: false,
  allow_admin_trial_keys: true,
  allow_reseller_trial_keys: false
}

function normalizeSecurityPolicy(raw?: Partial<SovereignSecurityPolicy> | null): SovereignSecurityPolicy {
  const merged: SovereignSecurityPolicy = {
    ...DEFAULT_SECURITY_POLICY,
    ...(raw && typeof raw === 'object' ? raw : {})
  }
  const mergedRec = merged as unknown as Record<string, unknown>
  delete mergedRec.allow_admin_web_remote
  delete mergedRec.allow_reseller_web_remote
  delete mergedRec.vip_price_surcharge_percent
  const hwidLimit = Number(merged.reseller_hwid_limit_per_day ?? 2)
  merged.reseller_hwid_limit_per_day = !Number.isFinite(hwidLimit) || hwidLimit <= 0 || hwidLimit >= 999 ? 0 : Math.floor(hwidLimit)
  const clientLimit = Number(merged.client_hwid_limit_per_day ?? 1)
  merged.client_hwid_limit_per_day = !Number.isFinite(clientLimit) || clientLimit <= 0 ? 0 : Math.floor(clientLimit)
  merged.allow_client_self_reset = merged.client_hwid_limit_per_day > 0
  return merged
}

export function getSovereignSecurityPolicy(): SovereignSecurityPolicy {
  try {
    const raw = localStorage.getItem(SECURITY_POLICY_STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') {
        return normalizeSecurityPolicy(parsed)
      }
    }
  } catch {}
  return normalizeSecurityPolicy()
}

function invalidateSecurityPolicyCache(): void {
  invalidateBackendCache(['security_policy:'])
}

let securityPolicyCommitVersion = 0

export function getSecurityPolicyCommitVersion(): number {
  return securityPolicyCommitVersion
}

export interface PolicyVersionBaseline {
  apk_latest_version: string
  apk_min_version: string
  apk_force_update: boolean
}

function toPolicyVersionBaseline(policy: SovereignSecurityPolicy): PolicyVersionBaseline {
  return {
    apk_latest_version: String(policy.apk_latest_version || '').trim(),
    apk_min_version: String(policy.apk_min_version || '').trim(),
    apk_force_update: Boolean(policy.apk_force_update)
  }
}

async function fetchLatestSecurityPolicyForWrite(): Promise<{
  ok: boolean
  policy: SovereignSecurityPolicy
  error?: string
}> {
  const localFallback = getSovereignSecurityPolicy()
  if (!supabase) {
    return { ok: true, policy: localFallback }
  }
  const { data, error } = await supabase
    .from('rymon_system_config')
    .select('value')
    .eq('key', 'sovereign_security_policy')
    .maybeSingle()
  if (error) {
    return {
      ok: false,
      policy: localFallback,
      error: error.message || 'Unable to load latest server security policy before saving.'
    }
  }
  if (data && data.value && typeof data.value === 'object') {
    return {
      ok: true,
      policy: normalizeSecurityPolicy(data.value as Partial<SovereignSecurityPolicy>)
    }
  }
  return { ok: true, policy: localFallback }
}

export async function saveSovereignSecurityPolicy(
  partial: Partial<SovereignSecurityPolicy>,
  optionsOrSkip: boolean | { skipAppsSync?: boolean; forceAppsSync?: boolean } = false
): Promise<{
  success: boolean
  policy: SovereignSecurityPolicy
  registeredApps?: RegisteredApp[]
  commitVersion?: number
  partialSyncError?: boolean
  error?: string
  authError?: boolean
}> {
  const skipAppsSync = typeof optionsOrSkip === 'boolean' ? optionsOrSkip : Boolean(optionsOrSkip?.skipAppsSync)
  const forceAppsSync = typeof optionsOrSkip === 'object' ? Boolean(optionsOrSkip?.forceAppsSync) : false
  const preCheck = getCurrentSessionIdentity()
  const fallbackPrev = getSovereignSecurityPolicy()

  if (supabase && !preCheck.token) {
    return {
      success: false,
      policy: fallbackPrev,
      error: 'Session expired. Please sign in again.',
      authError: true
    }
  }
  if (!supabase && (!preCheck.localUser || !isCurrentSessionRootOwner())) {
    return {
      success: false,
      policy: fallbackPrev,
      error: 'Active Root Owner (@debajoyti) session required.',
      authError: true
    }
  }

  try {
    return await withConfigRegistryLock(preCheck.scopeId, async (session) => {
      if (!supabase && !isCurrentSessionRootOwner()) {
        return {
          success: false,
          policy: fallbackPrev,
          error: 'Active Root Owner (@debajoyti) session required.',
          authError: true
        }
      }
      const latestPolicyRes = await fetchLatestSecurityPolicyForWrite()
      if (!latestPolicyRes.ok) {
        return {
          success: false,
          policy: latestPolicyRes.policy,
          error: latestPolicyRes.error
        }
      }
      if (getCurrentSessionIdentity().scopeId !== session.scopeId) {
        return {
          success: false,
          policy: latestPolicyRes.policy,
          error: 'Session changed before dispatching policy update.'
        }
      }
      const prev = latestPolicyRes.policy
      const next = normalizeSecurityPolicy({
        ...prev,
        ...partial
      })

      if (supabase) {
        const remoteRes = await setSystemConfigRemote('sovereign_security_policy', next, session.token)
        if (!remoteRes.success) {
          return {
            success: false,
            policy: prev,
            error: remoteRes.error || 'Failed to save policy to database.',
            authError: remoteRes.authError
          }
        }
        notifyCrossTabConfigCommit('POLICY_COMMITTED')
      }

      if (getCurrentSessionIdentity().scopeId !== session.scopeId) {
        invalidateSecurityPolicyCache()
        return {
          success: false,
          policy: prev,
          error: 'Session changed before policy commit completed. Reloading latest policy.'
        }
      }

      try {
        localStorage.setItem(SECURITY_POLICY_STORAGE_KEY, JSON.stringify(next))
      } catch (storageErr) {
        if (!supabase) {
          console.error('saveSovereignSecurityPolicy local storage error:', storageErr)
          return {
            success: false,
            policy: prev,
            error: 'Browser storage full: unable to save security policy locally.'
          }
        }
      }
      if (!supabase) {
        notifyCrossTabConfigCommit('POLICY_COMMITTED')
      }
      securityPolicyCommitVersion += 1
      invalidateSecurityPolicyCache()
      backendReadCache.set(`security_policy:${getSessionScopeKey()}`, {
        value: next,
        expiresAt: Date.now() + 60000
      })

      if (!skipAppsSync) {
        const callerTargetedVersion =
          forceAppsSync ||
          'apk_latest_version' in partial ||
          'apk_min_version' in partial ||
          'apk_force_update' in partial
        if (!callerTargetedVersion) {
          return { success: true, policy: next }
        }
        const latestVer = String(next.apk_latest_version || '').trim() || '1.0.0'
        const minVer = String(next.apk_min_version || '').trim() || latestVer
        const force = Boolean(next.apk_force_update)
        const desiredMode = deriveVersionModeFromForce(latestVer, minVer, force)

        try {
          const currentApps = await fetchRegisteredAppsForCurrentMode(session)
          const primaryApp = currentApps.find(isCanonicalPrimaryAppRow)
          const primaryHasExplicit = Boolean(primaryApp?.version_mode) || typeof primaryApp?.force_update === 'boolean'
          const needsPrimaryMirror =
            primaryHasExplicit &&
            (String(primaryApp?.version || '').trim() !== latestVer ||
              String(primaryApp?.min_version || '').trim() !== minVer ||
              String(primaryApp?.version_mode || '') !== desiredMode ||
              Boolean(primaryApp?.force_update) !== force)

          if (needsPrimaryMirror) {
            if (getCurrentSessionIdentity().scopeId !== session.scopeId) {
              return {
                success: false,
                partialSyncError: true,
                policy: next,
                error: `Global security policy saved, but your session changed before syncing ${PRIMARY_APP_NAME}.`
              }
            }
            const mirrored = await updateRegisteredAppInLock(
              session,
              currentApps,
              primaryApp?.id || primaryApp?.name || PRIMARY_APP_NAME,
              {
                version: latestVer,
                min_version: minVer,
                version_mode: desiredMode,
                force_update: force
              },
              true
            )
            return {
              success: true,
              policy: next,
              registeredApps: mirrored.apps,
              commitVersion: mirrored.commitVersion
            }
          }
          const safeApps =
            getCurrentSessionIdentity().scopeId === session.scopeId
              ? currentApps
              : sanitizeAppsAsPublic(currentApps)
          return {
            success: true,
            policy: next,
            registeredApps: safeApps,
            commitVersion: getRegisteredAppsCommitVersion()
          }
        } catch (syncErr: unknown) {
          const syncMsg = syncErr instanceof Error ? syncErr.message : `Unable to sync ${PRIMARY_APP_NAME} app version policy`
          return {
            success: false,
            partialSyncError: true,
            policy: next,
            error: `Global policy saved, but ${PRIMARY_APP_NAME} sync failed (${syncMsg}). Save again to retry.`
          }
        }
      }

      return { success: true, policy: next }
    })
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : 'Failed to save security policy.'
    return {
      success: false,
      policy: fallbackPrev,
      error: errMsg
    }
  }
}

export async function syncSecurityPolicyFromSupabase(force: boolean = false): Promise<SovereignSecurityPolicy> {
  return coalesceBackendRead(
    `security_policy:${getSessionScopeKey()}`,
    60000,
    async (canCommit) => {
      const writeVerAtStart = securityPolicyCommitVersion
      if (supabase) {
        try {
          const { data } = await supabase
            .from('rymon_system_config')
            .select('key, value')
            .in('key', ['sovereign_security_policy', 'paused_key_timestamps'])

          if (Array.isArray(data) && canCommit() && securityPolicyCommitVersion === writeVerAtStart) {
            for (const row of data) {
              if (row.key === 'sovereign_security_policy' && row.value && typeof row.value === 'object') {
                const merged = normalizeSecurityPolicy(row.value as Partial<SovereignSecurityPolicy>)
                try {
                  localStorage.setItem(SECURITY_POLICY_STORAGE_KEY, JSON.stringify(merged))
                } catch {}
              } else if (row.key === 'paused_key_timestamps' && row.value && typeof row.value === 'object') {
                try {
                  const local = getPausedKeyTimestamps()
                  localStorage.setItem(
                    PAUSED_TIMESTAMPS_STORAGE_KEY,
                    JSON.stringify({ ...local, ...(row.value as Record<string, number>) })
                  )
                } catch {}
              }
            }
          }
        } catch {}
      }
      return getSovereignSecurityPolicy()
    },
    force
  )
}

function getPausedKeyTimestamps(): Record<string, number> {
  try {
    const raw = localStorage.getItem(PAUSED_TIMESTAMPS_STORAGE_KEY)
    if (raw) return JSON.parse(raw) || {}
  } catch {}
  return {}
}

function savePausedKeyTimestamps(map: Record<string, number>): void {
  try {
    localStorage.setItem(PAUSED_TIMESTAMPS_STORAGE_KEY, JSON.stringify(map))
  } catch {}
  if (supabase) {
    void setSystemConfigRemote('paused_key_timestamps', map)
  }
}

function clearPausedKeyTimestamps(): void {
  savePausedKeyTimestamps({})
}

function getHwidResetLog(): Record<string, number[]> {
  try {
    const raw = localStorage.getItem(HWID_RESET_LOG_STORAGE_KEY)
    if (raw) return JSON.parse(raw) || {}
  } catch {}
  return {}
}

function saveHwidResetLog(map: Record<string, number[]>): void {
  const cutoff = Date.now() - 86400000
  const pruned: Record<string, number[]> = {}
  for (const [k, list] of Object.entries(map || {})) {
    if (!Array.isArray(list)) continue
    const recent = list.filter((ts) => Number(ts) > cutoff)
    if (recent.length > 0) {
      pruned[k] = recent
    }
  }
  try {
    localStorage.setItem(HWID_RESET_LOG_STORAGE_KEY, JSON.stringify(pruned))
  } catch {}
}

function formatDurationShort(ms: number): string {
  const totalMins = Math.max(1, Math.round(ms / 60000))
  const days = Math.floor(totalMins / (60 * 24))
  const hours = Math.floor((totalMins % (60 * 24)) / 60)
  const mins = totalMins % 60
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${mins}m`
  return `${mins}m`
}

export async function resetUserPasswordBackend(
  targetUsername: string,
  newPassword: string,
  actorUsername: string = 'debajoyti'
): Promise<{ success: boolean; message: string }> {
  const cleanTarget = targetUsername.trim()
  const cleanPass = newPassword.trim()
  const cleanActor = (actorUsername || 'debajoyti').trim()
  const isRootOwner = cleanActor.toLowerCase() === 'debajoyti'

  if (cleanPass.length < 4) {
    return { success: false, message: 'Password must be at least 4 characters long.' }
  }
  if (!isRootOwner && cleanTarget.toLowerCase() === 'debajoyti') {
    return { success: false, message: 'Forbidden: Only the Root Owner can modify the Root Owner account.' }
  }

  if (supabase) {
    try {
      const sessionToken = getStoredSessionToken()
      const { data: targetResp } = await supabase.rpc('rpc_rymon_get_account', {
        p_username: cleanTarget,
        p_session_token: sessionToken
      })
      const targetAcc = targetResp?.found ? targetResp : null

      if (!targetAcc) {
        return { success: false, message: targetResp?.error || `User @${cleanTarget} not found.` }
      }

      if (!isRootOwner) {
        const allowedDownlines = await getDownlineUsernames(cleanActor, false)
        if (!allowedDownlines.has(String(targetAcc?.username || '').toLowerCase())) {
          return {
            success: false,
            message: 'Power restriction: You can only reset passwords for accounts in your downline.'
          }
        }
      }

      // Server-side Salted Bcrypt & session enforcement
      const { data: rpcResult, error: updErr } = await callSupabaseRpc('rpc_rymon_reset_password', {
        p_target_username: targetAcc.username,
        p_new_password: cleanPass,
        p_actor_username: cleanActor,
        p_session_token: sessionToken
      })

      if (updErr) {
        return { success: false, message: updErr.message }
      }
      if (rpcResult && !rpcResult.success) {
        return { success: false, message: rpcResult.message || 'Password reset failed.' }
      }

      return {
        success: true,
        message: `Password for @${targetAcc.username} has been updated!`
      }
    } catch {}
  }

  const accounts = getStoredAccounts()
  const u = accounts.find((a) => (a.username || '').toLowerCase() === cleanTarget.toLowerCase())
  if (!u) return { success: false, message: `User @${cleanTarget} not found.` }
  if (!isRootOwner) {
    const allowedDownlines = getDownlineUsernamesSync(cleanActor, accounts, false)
    if (!allowedDownlines.has(String(u.username || '').toLowerCase())) {
      return { success: false, message: 'Power restriction: You can only reset passwords for accounts in your downline.' }
    }
  }
  try {
    localStorage.removeItem(`rymon_pw_${u.username}`)
  } catch {}
  saveStoredAccounts(accounts)

  return {
    success: true,
    message: `Password for @${cleanTarget} has been updated!`
  }
}

export async function updateUserPermissionsBackend(
  targetUsername: string,
  permissions: RymonAccount['permissions'],
  actorUsername: string = 'debajoyti'
): Promise<{ success: boolean; message?: string }> {
  const cleanTarget = targetUsername.trim()
  const cleanActor = (actorUsername || 'debajoyti').trim()
  if (cleanActor.toLowerCase() !== 'debajoyti') {
    return { success: false, message: 'Permission Denied: Only Root Founder (@debajoyti) can modify account permissions.' }
  }

  if (supabase) {
    try {
      const { data, error } = await callSupabaseRpc('rpc_rymon_update_permissions', {
        p_username: cleanTarget,
        p_permissions: permissions || {},
        p_actor_username: cleanActor,
        p_session_token: getStoredSessionToken()
      })
      if (!error && data?.success) {
        return { success: true }
      }
      if (error || (data && !data.success)) {
        console.error('rpc_rymon_update_permissions error:', error || data?.error)
        return { success: false, message: error?.message || data?.error || 'Database error updating permissions' }
      }
    } catch (err) {
      console.error('updateUserPermissionsBackend exception:', err)
    }
  }

  // Update in local storage accounts fallback
  const accounts = getStoredAccounts()
  const idx = accounts.findIndex((a) => (a.username || '').toLowerCase() === cleanTarget.toLowerCase())
  if (idx !== -1) {
    accounts[idx].permissions = permissions
    saveStoredAccounts(accounts)
    return { success: true }
  }
  return { success: false, message: 'User not found in local store' }
}

export async function renewUserSubscriptionBackend(
  targetUsername: string,
  days: 30 | 60,
  actorUsername: string = 'debajoyti'
): Promise<{ success: boolean; newExpiresAt?: string; remainingBalance?: number; message: string }> {
  const cleanTarget = targetUsername.trim()
  const cleanActor = (actorUsername || 'debajoyti').trim()
  const safeDays: 30 | 60 = days === 60 ? 60 : 30
  const isRootOwner = cleanActor.toLowerCase() === 'debajoyti'

  if (cleanTarget.toLowerCase() === 'debajoyti') {
    return { success: false, message: 'Root Owner account does not use a reseller subscription.' }
  }

  const policy = getSovereignSecurityPolicy()
  const adminFee = isRootOwner
    ? 0
    : safeDays === 60
    ? Math.max(0, Number(policy.admin_sub_renew_fee_60d || 0))
    : Math.max(0, Number(policy.admin_sub_renew_fee_30d || 0))

  const nowMs = Date.now()
  const max60DaysMs = nowMs + 60 * 86400000
  const newExpIso = new Date(Math.min(nowMs + safeDays * 86400000, max60DaysMs)).toISOString()
  let remainingBalance: number | undefined = undefined

  if (supabase) {
    try {
      const { data: rpcRes, error: rpcErr } = await callSupabaseRpc('rpc_rymon_renew_subscription', {
        p_target_username: cleanTarget,
        p_days: safeDays,
        p_actor_username: cleanActor,
        p_fee: adminFee,
        p_session_token: getStoredSessionToken()
      })

      if (rpcErr) {
        return { success: false, message: rpcErr.message || 'Database error renewing subscription.' }
      }

      if (rpcRes) {
        if (!rpcRes.success) {
          return { success: false, message: rpcRes.error || 'Failed to renew subscription.' }
        }

        const remainingBalance = rpcRes.remaining_balance !== undefined ? Number(rpcRes.remaining_balance) : undefined
        if (remainingBalance !== undefined) {
          const accounts = getStoredAccounts()
          const aIdx = accounts.findIndex((a) => (a.username || '').toLowerCase() === cleanActor.toLowerCase())
          if (aIdx !== -1) {
            accounts[aIdx].balance = remainingBalance
            saveStoredAccounts(accounts)
          }
          try {
            const rawSession = localStorage.getItem('rymon_session_user')
            if (rawSession) {
              const u = JSON.parse(rawSession)
              if ((u.username || '').toLowerCase() === cleanActor.toLowerCase()) {
                u.balance = remainingBalance
                localStorage.setItem('rymon_session_user', JSON.stringify(u))
              }
            }
          } catch {}
        }

        return {
          success: true,
          newExpiresAt: rpcRes.expires_at,
          remainingBalance,
          message: `@${cleanTarget} subscription renewed for ${safeDays} Days (active keys resumed)!`
        }
      }
    } catch (e: any) {
      return { success: false, message: e?.message || 'Error executing subscription renewal.' }
    }
  }

  const accounts = getStoredAccounts()
  const matched = accounts.find((a) => (a.username || '').toLowerCase() === cleanTarget.toLowerCase())
  if (!matched) {
    return { success: false, message: `User @${cleanTarget} not found.` }
  }
  if (!isRootOwner) {
    const allowedDownlines = getDownlineUsernamesSync(cleanActor, accounts, false)
    if (!allowedDownlines.has(String(matched.username || '').toLowerCase())) {
      return { success: false, message: 'Power restriction: You can only renew subscriptions for accounts in your downline.' }
    }
  }
  matched.expires_at = newExpIso
  matched.status = 'ACTIVE'
  saveStoredAccounts(accounts)
  const storedLics = getStoredLicenses()
  storedLics.forEach((l) => {
    if (
      String(l.creator_username || '').toLowerCase() === matched.username.toLowerCase() &&
      l.status !== 'BANNED' &&
      l.pause_reason === 'ACCOUNT_EXPIRED'
    ) {
      l.is_paused = false
      l.paused_at = null
      l.pause_reason = null
      l.status = l.expires_at ? 'ACTIVE' : 'WAITING'
    }
  })
  saveStoredLicenses(storedLics)
  return {
    success: true,
    newExpiresAt: newExpIso,
    remainingBalance,
    message: `@${matched.username} subscription set to ${safeDays} Days!`
  }
}

// ============================================================================
// 7. HWID RESET, BAN, EXTEND, DELETE OPERATIONS
// ============================================================================
export function calculateExtensionCost(
  days: number,
  username?: string,
  devicesMax: number = 1,
  role?: string,
  _planDuration?: string,
  game?: string
): number {
  if (!username && !role) return 0
  const map = getEffectivePriceMap(username, role, game)
  return computeExtensionCost({
    days,
    username,
    role,
    devicesMax,
    priceMap: map
  })
}

export async function resetHwidBackend(
  licenseKey: string,
  actorUsername: string = 'debajoyti',
  actorRole?: string
): Promise<{ success: boolean; message: string; remainingResets?: number }> {
  const cleanKey = licenseKey.trim().toUpperCase()
  const cleanActor = (actorUsername || 'debajoyti').trim()
  const isRootOwner = cleanActor.toLowerCase() === 'debajoyti'
  const effectiveRole = isRootOwner ? 'owner' : (actorRole || 'reseller').toLowerCase()

  const policy = getSovereignSecurityPolicy()
  const dailyLimitRaw = Math.max(0, Number(policy.reseller_hwid_limit_per_day ?? 2))
  const dailyLimit = dailyLimitRaw >= 999 ? 0 : dailyLimitRaw

  if (supabase) {
    try {
      const { data: rpcRes, error: rpcErr } = await callSupabaseRpc('rpc_rymon_reset_hwid', {
        p_license_key: cleanKey,
        p_actor_username: cleanActor,
        p_session_token: getStoredSessionToken()
      })
      if (rpcErr) {
        return { success: false, message: rpcErr.message || 'Database error resetting HWID.' }
      }
      if (rpcRes && !rpcRes.success) {
        return {
          success: false,
          remainingResets: rpcRes.remaining_resets ?? 0,
          message: rpcRes.message || 'HWID reset denied.'
        }
      }
      if (rpcRes?.success) {
        const hasRemaining = rpcRes.remaining_resets !== undefined && rpcRes.remaining_resets !== null && dailyLimit > 0
        const srvRemaining = hasRemaining ? Number(rpcRes.remaining_resets) : undefined
        return {
          success: true,
          remainingResets: srvRemaining,
          message: hasRemaining
            ? `🔄 HWID cleared for ${cleanKey}! (${srvRemaining}/${dailyLimit} daily resets remaining today)`
            : `🔄 HWID cleared for ${cleanKey}!`
        }
      }
    } catch {}
  }

  const nowMs = Date.now()
  const dayWindowMs = 86400000
  const logMap = getHwidResetLog()
  const recentResets = (logMap[cleanKey] || []).filter((ts) => nowMs - ts < dayWindowMs)

  // Anti-Sharing Protection: Enforce daily HWID reset limit for Resellers (offline fallback)
  if (effectiveRole === 'reseller' && dailyLimit > 0) {
    if (recentResets.length >= dailyLimit) {
      return {
        success: false,
        remainingResets: 0,
        message: `🛡️ Anti-Sharing Limit: You have already used ${recentResets.length}/${dailyLimit} HWID resets today for ${cleanKey}. Contact Owner/Admin for override.`
      }
    }
    recentResets.push(nowMs)
    logMap[cleanKey] = recentResets
    saveHwidResetLog(logMap)
  } else if (effectiveRole === 'owner' || effectiveRole === 'admin') {
    delete logMap[cleanKey]
    saveHwidResetLog(logMap)
  }

  const remainingResets =
    effectiveRole === 'reseller' && dailyLimit > 0
      ? Math.max(0, dailyLimit - recentResets.length)
      : undefined

  const licenses = getStoredLicenses()
  const item = licenses.find((l) => l.license_key === cleanKey)
  if (!isRootOwner && item) {
    const creator = (item.creator_username || '').toLowerCase()
    const allowedDownlines = getDownlineUsernamesSync(cleanActor, getStoredAccounts(), true)
    if (creator === 'debajoyti' || !allowedDownlines.has(creator)) {
      return {
        success: false,
        message: 'Permission Denied: Cannot reset HWID on keys outside your downline.'
      }
    }
  }
  if (item) {
    item.device_hwid = ''
    item.devices_used = 0
    item.status = item.is_paused ? 'PAUSED' : item.expires_at ? 'ACTIVE' : 'WAITING'
    saveStoredLicenses(licenses)
  }

  return {
    success: true,
    remainingResets,
    message:
      remainingResets !== undefined
        ? `🔄 HWID cleared for ${cleanKey}! (${remainingResets}/${dailyLimit} daily resets remaining today)`
        : `🔄 HWID cleared for ${cleanKey} (Device unbound, timer preserved)!`
  }
}

export async function deleteLicenseWithResult(
  licenseKey: string,
  actorUsername: string = 'debajoyti'
): Promise<{ success: boolean; error?: string }> {
  const cleanKey = licenseKey.trim().toUpperCase()
  const cleanActor = (actorUsername || 'debajoyti').trim()
  const isRootOwner = cleanActor.toLowerCase() === 'debajoyti'

  if (supabase) {
    try {
      const { data: rpcRes, error: rpcErr } = await callSupabaseRpc('rpc_rymon_delete_single_key', {
        p_license_key: cleanKey,
        p_session_token: getStoredSessionToken()
      })
      if (rpcErr) {
        return { success: false, error: rpcErr.message || 'Database error deleting license key.' }
      }
      if (!rpcRes || !rpcRes.success) {
        return {
          success: false,
          error: String(rpcRes?.error || rpcRes?.message || 'Permission Denied: You cannot delete keys outside your downline.')
        }
      }
      // Cloud deletion succeeded under server RPC authorization; sync cache without stale local rejection.
      const remaining = getStoredLicenses().filter((l) => l.license_key !== cleanKey)
      saveStoredLicenses(remaining)
      return { success: true }
    } catch (e: any) {
      return { success: false, error: e?.message || 'Network error deleting license key.' }
    }
  }

  const licenses = getStoredLicenses()
  if (!isRootOwner) {
    const lic = licenses.find((l) => l.license_key === cleanKey)
    if (lic) {
      const creator = (lic.creator_username || '').toLowerCase()
      const allowedDownlines = getDownlineUsernamesSync(cleanActor, getStoredAccounts(), true)
      if (creator === 'debajoyti' || !allowedDownlines.has(creator)) {
        return { success: false, error: 'Permission Denied: You cannot delete keys outside your downline.' }
      }
    }
  }

  const remaining = licenses.filter((l) => l.license_key !== cleanKey)
  saveStoredLicenses(remaining)
  return { success: true }
}

export async function deleteLicenseBackend(
  licenseKey: string,
  actorUsername: string = 'debajoyti'
): Promise<boolean> {
  const res = await deleteLicenseWithResult(licenseKey, actorUsername)
  return res.success
}

export async function deleteAccountBackend(
  targetUsername: string,
  actor: RymonAccount,
  options?: { cascadeDownlines?: boolean }
): Promise<{ success: boolean; deletedKeysCount?: number; deletedAccountsCount?: number; message?: string; error?: string }> {
  const cleanTarget = (targetUsername || '').trim()
  const cleanActor = actor?.username?.trim() || ''
  const cascadeDownlines = Boolean(options?.cascadeDownlines)

  if (!cleanTarget) {
    return { success: false, error: 'Target username is required.' }
  }

  if (cleanTarget.toLowerCase() === 'debajoyti') {
    return { success: false, error: 'Protected: The Root Owner account cannot be deleted.' }
  }

  if (cleanTarget.toLowerCase() === cleanActor.toLowerCase()) {
    return { success: false, error: 'Protected: You cannot delete your own account.' }
  }

  if (actor.role !== 'owner' && actor.role !== 'admin') {
    return { success: false, error: 'Unauthorized: Only Owner or Admin can delete accounts.' }
  }

  // 1. Fetch Target Account via authenticated RPC
  const sessionToken = getStoredSessionToken()
  let targetRow: RymonAccount | null = null
  if (supabase) {
    try {
      const { data } = await supabase.rpc('rpc_rymon_get_account', {
        p_username: cleanTarget,
        p_session_token: sessionToken
      })
      if (data?.found) targetRow = data as RymonAccount
    } catch {}
  }
  if (!targetRow) {
    const local = getStoredAccounts().find((a) => (a.username || '').toLowerCase() === cleanTarget.toLowerCase())
    if (local) targetRow = local
  }

  if (!targetRow) {
    return { success: false, error: `Account @${cleanTarget} not found.` }
  }

  // 2. Hierarchy Check: Actor can only delete accounts under their own downline
  const isRootActor = cleanActor.toLowerCase() === 'debajoyti'
  if (!isRootActor) {
    if (targetRow.role === 'owner' || cleanTarget.toLowerCase() === 'ryzen') {
      return { success: false, error: 'Permission Denied: Only Root Founder (debajoyti) can delete Owner accounts.' }
    }
    const allowedDownlines = await getDownlineUsernames(cleanActor, false)
    if (!allowedDownlines.has(cleanTarget.toLowerCase())) {
      return {
        success: false,
        error: `Permission Denied: @${cleanTarget} is not under your downline.`
      }
    }
  }

  let deletedKeysCount = 0
  let deletedAccountsCount = 1
  let rpcMessage = ''

  // 3. Supabase Deletion via session-authenticated SECURITY DEFINER RPC
  if (supabase) {
    try {
      const { data: rpcRes, error: rpcErr } = await callSupabaseRpc('rpc_rymon_delete_account', {
        p_target_username: cleanTarget,
        p_actor_username: actor?.username || cleanActor || 'debajoyti',
        p_session_token: sessionToken,
        p_cascade_downlines: cascadeDownlines
      })

      if (rpcErr) {
        return { success: false, error: rpcErr.message || 'Database deletion error' }
      }
      if (rpcRes && !rpcRes.success) {
        return { success: false, error: rpcRes.error || 'Failed to delete account' }
      }
      if (rpcRes) {
        deletedKeysCount = Number(rpcRes.deleted_keys_count || 0)
        deletedAccountsCount = Number(rpcRes.deleted_accounts_count || 1)
        rpcMessage = String(rpcRes.message || '')
      }
    } catch (e: any) {
      return { success: false, error: e?.message || 'Database deletion error' }
    }
  }

  // 4. Local Storage Cleanup (remove deleted account(s), purge their keys, reparent if non-cascading)
  const storedAccounts = getStoredAccounts()
  const doomedSet = cascadeDownlines
    ? getDownlineUsernamesSync(cleanTarget, storedAccounts, true)
    : new Set([cleanTarget.toLowerCase()])
  doomedSet.delete('debajoyti')
  if (!isRootActor) doomedSet.delete('ryzen')

  const remainingAccounts = storedAccounts
    .filter((a) => !doomedSet.has(String(a.username || '').toLowerCase()))
    .map((a) => {
      if (!cascadeDownlines && String(a.uplink || '').toLowerCase() === cleanTarget.toLowerCase()) {
        return { ...a, uplink: targetRow?.uplink || cleanActor || 'debajoyti' }
      }
      return a
    })
  saveStoredAccounts(remainingAccounts)

  const storedLics = getStoredLicenses()
  const remainingLics = storedLics.filter((l) => !doomedSet.has(String(l.creator_username || '').toLowerCase()))
  if (!supabase) {
    deletedKeysCount = storedLics.length - remainingLics.length
    deletedAccountsCount = storedAccounts.length - remainingAccounts.length
  }
  saveStoredLicenses(remainingLics)

  // Clear any custom pricing set for deleted user(s)
  doomedSet.forEach((uname) => clearUserCustomPriceMap(uname))

  return {
    success: true,
    deletedKeysCount,
    deletedAccountsCount,
    message: rpcMessage || `Deleted @${cleanTarget} and permanently purged ${deletedKeysCount} license key(s).`
  }
}

export async function bulkDeleteKeysWithResult(
  creatorUsername: string,
  keyType: 'expired' | 'unused' | 'all',
  actorUsername: string = 'debajoyti'
): Promise<{ success: boolean; count: number; error?: string }> {
  const cleanActor = (actorUsername || 'debajoyti').trim()
  const cleanTarget = (creatorUsername || '__ALL__').trim()
  const isAllScope = cleanTarget === '__ALL__' || cleanTarget === ''
  const isRootOwner = cleanActor.toLowerCase() === 'debajoyti'

  if (supabase) {
    try {
      const { data: rpcRes, error: rpcErr } = await callSupabaseRpc('rpc_rymon_bulk_delete_keys', {
        p_creator_username: cleanTarget,
        p_key_type: keyType,
        p_session_token: getStoredSessionToken()
      })
      if (rpcErr) {
        return { success: false, count: 0, error: rpcErr.message || 'Database error purging keys.' }
      }
      if (!rpcRes || !rpcRes.success) {
        return {
          success: false,
          count: 0,
          error: String(rpcRes?.error || rpcRes?.message || 'Permission denied or purge failed.')
        }
      }
      return { success: true, count: Number(rpcRes.count || 0) }
    } catch (e: any) {
      return { success: false, count: 0, error: e?.message || 'Network error purging keys.' }
    }
  }

  const licenses = getStoredLicenses()
  const nowMs = Date.now()
  let allowedCreators: Set<string> | null = null
  if (!isRootOwner) {
    allowedCreators = getDownlineUsernamesSync(cleanActor, getStoredAccounts(), true)
    allowedCreators.delete('debajoyti')
  }
  const remaining = licenses.filter((l) => {
    const cName = String(l.creator_username || '').toLowerCase()
    if (!isRootOwner && (!allowedCreators || !allowedCreators.has(cName))) return true
    if (!isAllScope && cName !== cleanTarget.toLowerCase()) return true

    const isExp = isLicenseEffectivelyExpired(l, nowMs)
    if (keyType === 'expired') return !isExp
    if (keyType === 'unused') return !(l.status === 'WAITING' && l.devices_used === 0)
    return false
  })
  const count = licenses.length - remaining.length
  saveStoredLicenses(remaining)
  return { success: true, count }
}

export async function bulkDeleteKeysBackend(
  creatorUsername: string,
  keyType: 'expired' | 'unused' | 'all',
  actorUsername: string = 'debajoyti'
): Promise<number> {
  const res = await bulkDeleteKeysWithResult(creatorUsername, keyType, actorUsername)
  return res.success ? res.count : 0
}

export async function bulkBanKeysWithResult(
  banState: boolean,
  creatorFilter: string = '__ALL__',
  actorUsername: string = 'debajoyti'
): Promise<{ success: boolean; count: number; message: string }> {
  const cleanActor = (actorUsername || 'debajoyti').trim()
  const cleanFilter = (creatorFilter || '__ALL__').trim()
  const isAllScope = cleanFilter === '__ALL__' || cleanFilter === ''
  const isRootOwner = cleanActor.toLowerCase() === 'debajoyti'

  if (!isRootOwner && cleanFilter.toLowerCase() === 'debajoyti') {
    return { success: false, count: 0, message: 'Permission Denied: Root Founder keys are protected.' }
  }

  if (supabase) {
    try {
      const { data: rpcRes, error: rpcErr } = await callSupabaseRpc('rpc_rymon_bulk_ban_keys', {
        p_ban_state: banState,
        p_creator_filter: isAllScope ? null : cleanFilter,
        p_session_token: getStoredSessionToken()
      })
      if (rpcErr || !rpcRes || !rpcRes.success) {
        return {
          success: false,
          count: 0,
          message: rpcErr?.message || rpcRes?.message || rpcRes?.error || 'Failed to update keys.'
        }
      }
      return {
        success: true,
        count: Number(rpcRes.count || 0),
        message: String(rpcRes.message || `${banState ? 'Banned' : 'Unbanned'} ${rpcRes.count || 0} key(s).`)
      }
    } catch (e: any) {
      return { success: false, count: 0, message: e?.message || 'Database error updating keys.' }
    }
  }

  const stored = getStoredLicenses()
  const allAccs = getStoredAccounts()
  const allowedCreators = isRootOwner ? null : getDownlineUsernamesSync(cleanActor, allAccs, true)
  if (allowedCreators) allowedCreators.delete('debajoyti')
  const nowMs = Date.now()
  let affected = 0

  stored.forEach((l) => {
    const creator = String(l.creator_username || '').toLowerCase()
    if (allowedCreators && !allowedCreators.has(creator)) return
    if (!isAllScope && creator !== cleanFilter.toLowerCase()) return

    if (banState && l.status !== 'BANNED') {
      l.is_paused = isLicenseEffectivelyPaused(l)
      l.paused_at = l.is_paused ? l.paused_at || new Date(nowMs).toISOString() : l.paused_at
      l.status = 'BANNED'
      l.last_heartbeat = undefined
      affected++
    } else if (!banState && l.status === 'BANNED') {
      const wasPaused = Boolean(l.is_paused)
      if (wasPaused) {
        const pausedAtMs = l.paused_at ? new Date(l.paused_at).getTime() : nowMs
        const expMs = l.expires_at ? new Date(l.expires_at).getTime() : NaN
        if (Number.isFinite(expMs) && expMs <= pausedAtMs) {
          l.status = 'EXPIRED'
          l.is_paused = false
          l.paused_at = null
          l.pause_reason = null
        } else {
          l.status = 'PAUSED'
        }
      } else if (!l.expires_at) {
        l.status = 'WAITING'
        l.pause_reason = null
      } else if (new Date(l.expires_at).getTime() <= nowMs) {
        l.status = 'EXPIRED'
        l.pause_reason = null
      } else {
        l.status = 'ACTIVE'
        l.pause_reason = null
      }
      affected++
    }
  })

  saveStoredLicenses(stored)
  return {
    success: true,
    count: affected,
    message: `${banState ? 'Banned' : 'Unbanned'} ${affected} key(s)${!isAllScope ? ` (@${cleanFilter})` : ''}.`
  }
}

export async function toggleBanStatusBackend(
  target: string,
  type: 'user' | 'key',
  isBan: boolean,
  actorUsername: string = 'debajoyti'
): Promise<{ success: boolean; message: string }> {
  const status = isBan ? 'BANNED' : 'ACTIVE'
  const cleanTarget = target.trim()
  const cleanActor = (actorUsername || 'debajoyti').trim()
  const isRootOwner = cleanActor.toLowerCase() === 'debajoyti'

  if (
    type === 'user' &&
    cleanTarget.toLowerCase() === 'debajoyti'
  ) {
    return { success: false, message: 'Forbidden: Root Owner account cannot be banned.' }
  }

  if (supabase) {
    try {
      const { data: rpcRes, error: rpcErr } = await callSupabaseRpc('rpc_rymon_ban_unban', {
        p_target: cleanTarget,
        p_type: type,
        p_action: isBan ? 'ban' : 'unban',
        p_actor_username: cleanActor,
        p_session_token: getStoredSessionToken()
      })
      if (rpcErr) {
        return { success: false, message: rpcErr.message || 'Moderation failed.' }
      }
      if (rpcRes && !rpcRes.success) {
        return { success: false, message: rpcRes.message || 'Moderation denied.' }
      }
      return { success: true, message: rpcRes?.message || `${cleanTarget} has been ${status}.` }
    } catch (e: any) {
      return { success: false, message: e?.message || 'Database error during moderation.' }
    }
  }

  if (type === 'user') {
    const users = getStoredAccounts()
    const u = users.find((x) => (x.username || '').toLowerCase() === cleanTarget.toLowerCase())
    if (u) {
      if (!isRootOwner) {
        const allowedDownlines = getDownlineUsernamesSync(cleanActor, users, false)
        if (!allowedDownlines.has(String(u.username || '').toLowerCase())) {
          return { success: false, message: 'Power restriction: You can only Ban/Unban accounts in your downline.' }
        }
      }
      u.status = status
      saveStoredAccounts(users)
      const storedLics = getStoredLicenses()
      const nowIso = new Date().toISOString()
      const nowMs = Date.now()
      storedLics.forEach((l) => {
        if (String(l.creator_username || '').toLowerCase() !== cleanTarget.toLowerCase()) return
        if (isBan) {
          l.last_heartbeat = undefined
          if (l.status === 'ACTIVE' && !l.is_paused && l.expires_at && new Date(l.expires_at).getTime() > nowMs) {
            l.is_paused = true
            l.paused_at = nowIso
            l.pause_reason = 'ACCOUNT_BANNED'
            l.status = 'PAUSED'
          }
        } else if (l.status !== 'BANNED' && l.pause_reason === 'ACCOUNT_BANNED') {
          l.is_paused = false
          l.paused_at = null
          l.pause_reason = null
          l.status = l.expires_at ? (new Date(l.expires_at).getTime() <= nowMs ? 'EXPIRED' : 'ACTIVE') : 'WAITING'
        }
      })
      saveStoredLicenses(storedLics)
    }
  } else {
    const lics = getStoredLicenses()
    const l = lics.find((x) => x.license_key === cleanTarget.toUpperCase())
    if (l) {
      if (!isRootOwner) {
        const creator = (l.creator_username || '').toLowerCase()
        const allowedDownlines = getDownlineUsernamesSync(cleanActor, getStoredAccounts(), true)
        if (creator === 'debajoyti' || !allowedDownlines.has(creator)) {
          return { success: false, message: 'Permission Denied: You can only ban keys generated in your downline.' }
        }
      }
      l.status = status
      saveStoredLicenses(lics)
    }
  }
  return { success: true, message: `${cleanTarget} has been ${isBan ? 'BANNED' : 'UNBANNED'}.` }
}

export async function extendLicenseBackend(
  licenseKey: string,
  rawDays: number,
  actorUsername: string = 'debajoyti'
): Promise<{
  success: boolean
  newExpiresAt?: string
  remainingBalance?: number
  cost?: number
  error?: string
}> {
  const cleanKey = licenseKey.trim().toUpperCase()
  const cleanActor = (actorUsername || 'debajoyti').trim()
  const rawNum = Math.floor(Number(rawDays) || 0)
  if (rawNum < 1) {
    return {
      success: false,
      error: 'Invalid extension duration. Minimum extension duration is 1 day.'
    }
  }
  const days = Math.min(30, rawNum)
  const max365DaysMs = Date.now() + 365 * 86400000
  const isRootOwner = cleanActor.toLowerCase() === 'debajoyti'

  if (supabase) {
    try {
      const { data: rpcRes, error: rpcErr } = await callSupabaseRpc('rpc_rymon_extend_key', {
        p_license_key: cleanKey,
        p_days: days,
        p_actor_username: cleanActor,
        p_session_token: getStoredSessionToken()
      })

      if (rpcErr) {
        return {
          success: false,
          error: rpcErr.message || 'Database error extending key.'
        }
      }

      if (rpcRes) {
        if (!rpcRes.success) {
          return {
            success: false,
            error: rpcRes.error || 'Failed to extend license.'
          }
        }

        const remainingBalance = rpcRes.remaining_balance !== undefined ? Number(rpcRes.remaining_balance) : undefined
        if (remainingBalance !== undefined) {
          const accounts = getStoredAccounts()
          const aIdx = accounts.findIndex((a) => (a.username || '').toLowerCase() === cleanActor.toLowerCase())
          if (aIdx !== -1) {
            accounts[aIdx].balance = remainingBalance
            saveStoredAccounts(accounts)
          }
          try {
            const rawSession = localStorage.getItem('rymon_session_user')
            if (rawSession) {
              const u = JSON.parse(rawSession)
              if ((u.username || '').toLowerCase() === cleanActor.toLowerCase()) {
                u.balance = remainingBalance
                localStorage.setItem('rymon_session_user', JSON.stringify(u))
              }
            }
          } catch {}
        }

        return {
          success: true,
          newExpiresAt: rpcRes.new_expires_at,
          remainingBalance,
          cost: Number(rpcRes.cost || 0)
        }
      }
    } catch (e: any) {
      return {
        success: false,
        error: e?.message || 'Unexpected error extending license.'
      }
    }
  }

  const lics = getStoredLicenses()
  const l = lics.find((x) => x.license_key === cleanKey)
  if (!isRootOwner && l) {
    const creator = (l.creator_username || '').toLowerCase()
    const allowedDownlines = getDownlineUsernamesSync(cleanActor, getStoredAccounts(), true)
    if (creator === 'debajoyti' || !allowedDownlines.has(creator)) {
      return {
        success: false,
        error: 'Permission Denied: Cannot extend keys outside your downline.'
      }
    }
  }
  const isPrivilegedOwner = isRootOwner || cleanActor.toLowerCase() === 'ryzen'
  const cost = isPrivilegedOwner ? 0 : calculateExtensionCost(days, cleanActor, l?.devices_max || 1, undefined, l?.plan_duration, l?.game)
  let remainingBalance: number | undefined = undefined

  if (!isPrivilegedOwner && cost > 0) {
    const accounts = getStoredAccounts()
    const actorAcc = accounts.find((a) => (a.username || '').toLowerCase() === cleanActor.toLowerCase())
    if (!actorAcc || actorAcc.balance < cost) {
      return {
        success: false,
        error: `Insufficient wallet balance! Extending ${cleanKey} by +${days} Day(s) costs ₹${cost}.`
      }
    }
    actorAcc.balance = Math.max(0, actorAcc.balance - cost)
    remainingBalance = actorAcc.balance
    saveStoredAccounts(accounts)
  }

  let newExp: string | undefined = undefined
  if (l) {
    if (l.status === 'BANNED') {
      return { success: false, error: 'Cannot extend a revoked/banned license.' }
    }
    const nowMs = Date.now()
    l.plan_duration = addPlanDaysLabel(l.plan_duration, days)

    if (!l.expires_at) {
      // Unactivated fresh key: plan_duration extended cumulatively, clock starts on first login!
      newExp = undefined
      l.expires_at = null
    } else if (isLicenseEffectivelyPaused(l)) {
      const remMs = getEffectiveRemainingMs(l, nowMs) ?? 0
      newExp = new Date(Math.min(nowMs + remMs + days * 86400000, max365DaysMs)).toISOString()
      l.expires_at = newExp
      l.paused_at = new Date(nowMs).toISOString()
      l.is_paused = true
      l.status = 'PAUSED'
    } else {
      const base = new Date(l.expires_at).getTime()
      newExp = new Date(
        Math.min(Math.max(base, nowMs) + days * 86400000, max365DaysMs)
      ).toISOString()
      l.expires_at = newExp
      l.status = 'ACTIVE'
    }
    saveStoredLicenses(lics)
  }
  return { success: true, newExpiresAt: newExp, remainingBalance, cost }
}

export async function togglePauseLicenseBackend(
  licenseKey: string,
  requesterUsername: string = 'debajoyti'
): Promise<{
  success: boolean
  is_paused: boolean
  status: string
  newExpiresAt?: string | null
  pausedAt?: string | null
  message: string
}> {
  const cleanKey = licenseKey.trim().toUpperCase()
  const nowMs = Date.now()
  // Hard cap: never extend beyond 365 days from now
  const max365DaysMs = nowMs + 365 * 86400000
  // localStorage is a secondary cache only — DB paused_at is source of truth
  const pauseMap = getPausedKeyTimestamps()

  if (supabase) {
    try {
      const { data: rpcRes, error: rpcErr } = await callSupabaseRpc('rpc_rymon_toggle_pause_key', {
        p_license_key: cleanKey,
        p_requester: requesterUsername || 'debajoyti',
        p_session_token: getStoredSessionToken()
      })
      if (rpcErr || !rpcRes || typeof rpcRes !== 'object') {
        return {
          success: false,
          is_paused: false,
          status: 'ERROR',
          message: rpcErr?.message || 'Unable to toggle key pause state.'
        }
      }
      const res = rpcRes as {
        success: boolean
        is_paused: boolean
        status: string
        new_expires_at?: string | null
        paused_at?: string | null
        restored_seconds?: number
        message: string
      }
      if (!res.success) {
        return {
          success: false,
          is_paused: false,
          status: 'ACTIVE',
          message: res.message || 'Operation failed'
        }
      }
      if (res.is_paused) {
        pauseMap[cleanKey] = res.paused_at ? new Date(res.paused_at).getTime() : nowMs
      } else {
        delete pauseMap[cleanKey]
      }
      savePausedKeyTimestamps(pauseMap)
      return {
        success: true,
        is_paused: res.is_paused,
        status: res.status,
        newExpiresAt: res.new_expires_at,
        pausedAt: res.paused_at ?? (res.is_paused ? new Date(nowMs).toISOString() : null),
        message: res.message
      }
    } catch (e: any) {
      return { success: false, is_paused: false, status: 'ERROR', message: String(e?.message || e) }
    }
  }

  // ── Offline / localStorage fallback path ──
  const stored = getStoredLicenses()
  const idx = stored.findIndex((l) => l.license_key === cleanKey)
  if (idx >= 0) {
    const isRootOwner = (requesterUsername || 'debajoyti').trim().toLowerCase() === 'debajoyti'
    if (!isRootOwner) {
      const creator = (stored[idx].creator_username || '').toLowerCase()
      const allowedDownlines = getDownlineUsernamesSync(requesterUsername, getStoredAccounts(), true)
      if (creator === 'debajoyti' || !allowedDownlines.has(creator)) {
        return {
          success: false,
          is_paused: Boolean(stored[idx].is_paused),
          status: stored[idx].status || 'ACTIVE',
          message: 'Permission Denied: Root Founder and external downline keys cannot be modified.'
        }
      }
    }
    if (stored[idx].status === 'BANNED' || isLicenseEffectivelyExpired(stored[idx], nowMs)) {
      return {
        success: false,
        is_paused: isLicenseEffectivelyPaused(stored[idx]),
        status: stored[idx].status || 'ACTIVE',
        message: 'Cannot pause or resume a BANNED or EXPIRED key.'
      }
    }
    const wasPaused = isLicenseEffectivelyPaused(stored[idx])
    const newPaused = !wasPaused
    stored[idx].is_paused = newPaused
    if (newPaused) {
      const pausedIso = new Date(nowMs).toISOString()
      stored[idx].paused_at = pausedIso
      stored[idx].status = 'PAUSED'
      pauseMap[cleanKey] = nowMs
      savePausedKeyTimestamps(pauseMap)
    } else {
      const pausedSinceMs = stored[idx].paused_at ? new Date(stored[idx].paused_at!).getTime() : (pauseMap[cleanKey] ?? nowMs)
      const frozenMs = Math.max(0, nowMs - pausedSinceMs)
      delete pauseMap[cleanKey]
      savePausedKeyTimestamps(pauseMap)
      stored[idx].paused_at = null
      if (stored[idx].expires_at) {
        const oldExpMs = new Date(stored[idx].expires_at!).getTime()
        const newExpMs = Math.min(oldExpMs + frozenMs, max365DaysMs)
        stored[idx].expires_at = new Date(newExpMs).toISOString()
        stored[idx].status = newExpMs <= nowMs ? 'EXPIRED' : 'ACTIVE'
      } else {
        stored[idx].status = 'WAITING'
      }
    }
    saveStoredLicenses(stored)
    return {
      success: true,
      is_paused: newPaused,
      status: stored[idx].status,
      newExpiresAt: stored[idx].expires_at,
      pausedAt: stored[idx].paused_at ?? null,
      message: newPaused
        ? `❄️ Key ${cleanKey} PAUSED — Countdown timer is now frozen.`
        : `▶️ Key ${cleanKey} RESUMED!`
    }
  }

  return { success: false, is_paused: false, status: 'NOT_FOUND', message: 'Key not found' }
}

export async function bulkTogglePauseAllKeysBackend(
  pauseState: boolean,
  actorUsername: string = 'debajoyti',
  creatorFilter?: string
): Promise<{ success: boolean; count: number; message: string }> {
  let affected = 0
  const nowIso = new Date().toISOString()
  const isRootOwner = (actorUsername || 'debajoyti').trim().toLowerCase() === 'debajoyti'

  if (supabase) {
    try {
      const { data: bulkRes, error: bulkErr } = await callSupabaseRpc('rpc_rymon_bulk_pause_keys', {
        p_pause_state: pauseState,
        p_actor_username: actorUsername || 'debajoyti',
        p_creator_filter: creatorFilter || null,
        p_session_token: getStoredSessionToken()
      })
      if (bulkErr || !bulkRes || typeof bulkRes !== 'object') {
        return {
          success: false,
          count: 0,
          message: bulkErr?.message || 'Bulk pause RPC failed.'
        }
      }
      const res = bulkRes as { success: boolean; count: number; message: string }
      if (!pauseState && res.success) {
        clearPausedKeyTimestamps()
      }
      return {
        success: Boolean(res.success),
        count: Number(res.count ?? 0),
        message: res.message || ''
      }
    } catch (e: any) {
      return { success: false, count: 0, message: String(e?.message || e) }
    }
  }

  const stored = getStoredLicenses()
  let syncAllowed: Set<string> | null = null
  if (!isRootOwner) {
    syncAllowed = getDownlineUsernamesSync(actorUsername, getStoredAccounts(), true)
    syncAllowed.delete('debajoyti')
  }
  const nowMs = Date.now()
  const max365DaysMs = nowMs + 365 * 86400000
  stored.forEach((l) => {
    if (!isBulkPauseEligible(l, pauseState, nowMs)) return
    const creator = String(l.creator_username || '').toLowerCase()
    if (syncAllowed && !syncAllowed.has(creator)) return
    if (!creatorFilter || creator === creatorFilter.toLowerCase()) {
      if (pauseState) {
        l.is_paused = true
        l.paused_at = nowIso
        l.status = 'PAUSED'
        affected++
      } else {
        const pausedSinceMs = l.paused_at ? new Date(l.paused_at).getTime() : nowMs
        const frozenMs = Math.max(0, nowMs - pausedSinceMs)
        l.is_paused = false
        l.paused_at = null
        if (l.expires_at) {
          const newExpMs = Math.min(new Date(l.expires_at).getTime() + frozenMs, max365DaysMs)
          l.expires_at = new Date(newExpMs).toISOString()
          l.status = newExpMs <= nowMs ? 'EXPIRED' : 'ACTIVE'
        } else {
          l.status = 'WAITING'
        }
        affected++
      }
    }
  })
  saveStoredLicenses(stored)

  const newAct: RymonActivity = {
    id: Date.now(),
    title: pauseState ? 'Global Keys Paused (Frozen)' : 'Global Keys Resumed (Timers Restored)',
    event_type: pauseState ? 'BULK_PAUSE' : 'BULK_RESUME',
    details: `${pauseState ? 'Paused & froze timers for' : 'Resumed & restored timers for'} all active keys by @${actorUsername}`,
    actor_username: actorUsername,
    status: 'SUCCESS',
    created_at: nowIso
  }
  saveStoredActivities([newAct, ...getStoredActivities()])

  return {
    success: true,
    count: affected,
    message: pauseState
      ? '❄️ All active license keys have been PAUSED and their countdown timers are frozen.'
      : '▶️ All paused license keys have been RESUMED with frozen time restored!'
  }
}

export async function bulkResetAllHwidBackend(
  actorUsername: string = 'debajoyti',
  creatorFilter?: string
): Promise<{ success: boolean; message: string }> {
  const nowIso = new Date().toISOString()
  const isRootOwner = (actorUsername || 'debajoyti').trim().toLowerCase() === 'debajoyti'
  let allowedCreators: Set<string> | null = null
  if (!isRootOwner) {
    allowedCreators = await getDownlineUsernames(actorUsername, true)
    allowedCreators.delete('debajoyti')
  }

  if (supabase) {
    try {
      const { data: rpcRes, error: rpcErr } = await callSupabaseRpc('rpc_rymon_bulk_reset_hwid', {
        p_creator_filter: creatorFilter || null,
        p_session_token: getStoredSessionToken()
      })
      if (rpcErr || (rpcRes && !rpcRes.success)) {
        return {
          success: false,
          message: rpcErr?.message || rpcRes?.message || 'Permission Denied: Failed to reset HWIDs.'
        }
      }
      return {
        success: true,
        message: rpcRes?.message || 'All scoped hardware ID (HWID) bindings have been reset.'
      }
    } catch (e: any) {
      return { success: false, message: e?.message || 'Database error during bulk HWID reset.' }
    }
  }

  const stored = getStoredLicenses()
  const nowMs = Date.now()
  const allAccounts = getStoredAccounts()
  const actorAcc = allAccounts.find((a) => (a.username || '').toLowerCase() === (actorUsername || '').trim().toLowerCase())
  if (!isRootOwner && (!actorAcc || (actorAcc.role !== 'owner' && actorAcc.role !== 'admin'))) {
    return { success: false, message: 'Permission Denied.' }
  }
  let resetCount = 0
  let syncAllowed: Set<string> | null = null
  if (!isRootOwner) {
    syncAllowed = getDownlineUsernamesSync(actorUsername, allAccounts, true)
    syncAllowed.delete('debajoyti')
  }
  stored.forEach((l) => {
    if (l.status === 'BANNED' || isLicenseEffectivelyExpired(l, nowMs)) return
    const creator = String(l.creator_username || '').toLowerCase()
    if (syncAllowed && !syncAllowed.has(creator)) return
    if (creatorFilter && creator !== creatorFilter.toLowerCase()) return
    if (Number(l.devices_used || 0) > 0 || Boolean((l.device_hwid || '').trim())) {
      l.device_hwid = ''
      l.devices_used = 0
      l.status = isLicenseEffectivelyPaused(l) ? 'PAUSED' : l.expires_at ? 'ACTIVE' : 'WAITING'
      resetCount++
    }
  })
  saveStoredLicenses(stored)

  const newAct: RymonActivity = {
    id: Date.now(),
    title: 'Global HWID Reset',
    event_type: 'BULK_HWID_RESET',
    details: `Reset ${resetCount} HWID binding(s) by @${actorUsername}`,
    actor_username: actorUsername,
    status: 'SUCCESS',
    created_at: nowIso
  }
  saveStoredActivities([newAct, ...getStoredActivities()])

  return {
    success: true,
    message: `Reset hardware ID (HWID) bindings across ${resetCount} bound key(s).`
  }
}

export async function bulkExtendAllKeysBackend(
  rawDays: number,
  actorUsername: string = 'debajoyti',
  creatorFilter?: string,
  quoteGuard?: { targetKeys?: string[]; maxCost?: number }
): Promise<{ success: boolean; count: number; remainingBalance?: number; quoteChanged?: boolean; message: string }> {
  let count = 0
  const rawNum = Math.floor(Number(rawDays) || 0)
  if (rawNum < 1) {
    return {
      success: false,
      count: 0,
      message: 'Invalid extension duration. Minimum extension duration is 1 day.'
    }
  }
  const days = Math.min(30, rawNum)
  const msToAdd = days * 86400000
  const max365DaysMs = Date.now() + 365 * 86400000
  const cleanActor = (actorUsername || 'debajoyti').trim()
  const isRootOwner = cleanActor.toLowerCase() === 'debajoyti'
  let remainingBalance: number | undefined = undefined

  if (supabase) {
    try {
      const rpcArgs: Record<string, unknown> = {
        p_days: days,
        p_actor_username: cleanActor,
        p_creator_filter: creatorFilter || null,
        p_session_token: getStoredSessionToken()
      }
      if (quoteGuard?.targetKeys) {
        rpcArgs.p_target_keys = quoteGuard.targetKeys
      }
      if (quoteGuard?.maxCost !== undefined) {
        rpcArgs.p_expected_max_cost = quoteGuard.maxCost
      }
      const { data: rpcRes, error: rpcErr } = await callSupabaseRpc('rpc_rymon_bulk_extend_keys', rpcArgs)

      if (rpcErr) {
        const msg = String(rpcErr.message || '')
        if ((rpcErr as { code?: string }).code === 'PGRST202' || msg.includes('Could not find the function')) {
          return {
            success: false,
            count: 0,
            message:
              'Database RPC signature mismatch (PGRST202): run 20261214000000_fix_bulk_key_lifecycle_and_plan_filters.sql in Supabase SQL Editor, or reload the PostgREST schema cache if already applied.'
          }
        }
        return { success: false, count: 0, message: rpcErr.message || 'Database error during bulk extension.' }
      }

      if (rpcRes) {
        if (!rpcRes.success) {
          return {
            success: false,
            count: 0,
            quoteChanged: Boolean(rpcRes.quote_changed),
            message: rpcRes.message || 'Failed to bulk extend keys.'
          }
        }

        const remainingBalance = rpcRes.remaining_balance !== undefined ? Number(rpcRes.remaining_balance) : undefined
        if (remainingBalance !== undefined) {
          const accounts = getStoredAccounts()
          const aIdx = accounts.findIndex((a) => (a.username || '').toLowerCase() === cleanActor.toLowerCase())
          if (aIdx !== -1) {
            accounts[aIdx].balance = remainingBalance
            saveStoredAccounts(accounts)
          }
          try {
            const rawSession = localStorage.getItem('rymon_session_user')
            if (rawSession) {
              const u = JSON.parse(rawSession)
              if ((u.username || '').toLowerCase() === cleanActor.toLowerCase()) {
                u.balance = remainingBalance
                localStorage.setItem('rymon_session_user', JSON.stringify(u))
              }
            }
          } catch {}
        }

        return {
          success: true,
          count: Number(rpcRes.count || 0),
          remainingBalance,
          message: rpcRes.message || `Successfully extended ${rpcRes.count} keys by +${days} days!`
        }
      }
    } catch (e: any) {
      return { success: false, count: 0, message: e?.message || 'Error executing bulk extend.' }
    }
  }

  const allAccounts = getStoredAccounts()
  const actorRecord = allAccounts.find((a) => (a.username || '').toLowerCase() === cleanActor.toLowerCase())
  if (!isRootOwner && (!actorRecord || (actorRecord.role !== 'owner' && actorRecord.role !== 'admin' && actorRecord.role !== 'reseller'))) {
    return {
      success: false,
      count: 0,
      message: 'Permission Denied.'
    }
  }

  const rawLicenses = getStoredLicenses()
  let syncAllowed: Set<string> | null = null
  if (!isRootOwner) {
    syncAllowed = getDownlineUsernamesSync(cleanActor, allAccounts, true)
    syncAllowed.delete('debajoyti')
  }
  const stored = rawLicenses.filter((l) => {
    const creator = String(l.creator_username || '').toLowerCase()
    return !syncAllowed || syncAllowed.has(creator)
  })

  const nowMs = Date.now()
  const isPrivilegedOwner = isRootOwner || cleanActor.toLowerCase() === 'ryzen' || actorRecord?.role === 'owner'
  const quotedSet = quoteGuard?.targetKeys
    ? new Set(quoteGuard.targetKeys.map((k) => String(k || '').trim().toUpperCase()).filter(Boolean))
    : null
  const targetLicenses = stored.filter((l) => {
    if (quotedSet && !quotedSet.has(String(l.license_key || '').trim().toUpperCase())) return false
    if (!canBulkExtendKeyByDays(l, days, nowMs)) return false
    if (creatorFilter && String(l.creator_username || '').toLowerCase() !== creatorFilter.toLowerCase()) return false
    return true
  })

  if (quotedSet && targetLicenses.length !== quotedSet.size) {
    return {
      success: false,
      count: 0,
      quoteChanged: true,
      message: 'Confirmed batch changed. Please re-open and confirm the updated batch.'
    }
  }

  if (!isPrivilegedOwner && targetLicenses.length > 0) {
    let totalCost = 0
    for (const l of targetLicenses) {
      totalCost += calculateExtensionCost(days, cleanActor, Number(l.devices_max || 1), undefined, l.plan_duration, l.game)
    }
    if (quoteGuard?.maxCost !== undefined && totalCost > quoteGuard.maxCost) {
      return {
        success: false,
        count: 0,
        quoteChanged: true,
        message: `Batch cost changed to ₹${totalCost} (quoted ₹${quoteGuard.maxCost}). Please re-open and confirm the updated quote.`
      }
    }
    const accounts = getStoredAccounts()
    const actorAcc = accounts.find((a) => (a.username || '').toLowerCase() === cleanActor.toLowerCase())
    if (!actorAcc || actorAcc.balance < totalCost) {
      return {
        success: false,
        count: 0,
        message: `Insufficient wallet balance! Bulk extending ${targetLicenses.length} key(s) by +${days} Day(s) costs ₹${totalCost}, but your balance is ₹${actorAcc?.balance || 0}.`
      }
    }
    actorAcc.balance = Math.max(0, actorAcc.balance - totalCost)
    remainingBalance = actorAcc.balance
    saveStoredAccounts(accounts)
  }

  targetLicenses.forEach((l) => {
    if (!l.expires_at) return
    l.plan_duration = addPlanDaysLabel(l.plan_duration, days)

    if (isLicenseEffectivelyPaused(l)) {
      const remMs = getEffectiveRemainingMs(l, nowMs) ?? 0
      l.expires_at = new Date(Math.min(nowMs + remMs + msToAdd, max365DaysMs)).toISOString()
      l.paused_at = new Date(nowMs).toISOString()
      l.is_paused = true
      l.status = 'PAUSED'
    } else {
      const base = new Date(l.expires_at).getTime()
      l.expires_at = new Date(
        Math.min(Math.max(base, nowMs) + msToAdd, max365DaysMs)
      ).toISOString()
      l.status = 'ACTIVE'
    }
    count++
  })
  saveStoredLicenses(rawLicenses)

  const newAct: RymonActivity = {
    id: Date.now(),
    title: `Bulk Extend (+${days}d)`,
    event_type: 'BULK_EXTEND',
    details: `Added +${days} Day(s) to ${count} key(s) by @${cleanActor}${!isRootOwner && remainingBalance !== undefined ? ` • New Bal: ₹${remainingBalance}` : ''}`,
    actor_username: cleanActor,
    status: 'SUCCESS',
    created_at: new Date().toISOString()
  }
  saveStoredActivities([newAct, ...getStoredActivities()])

  return {
    success: true,
    count,
    remainingBalance,
    message: `Added +${days} Day(s) to ${count} active license(s) (Max 30 Days cap enforced).`
  }
}

export async function grantBonusTimeToKeyBackend(
  licenseKey: string,
  bonusHours: number,
  actorUsername: string = 'debajoyti'
): Promise<{
  success: boolean
  newExpiresAt?: string | null
  status?: string
  message: string
}> {
  const cleanKey = licenseKey.trim().toUpperCase()
  const cleanActor = actorUsername.trim()
  if (!Number.isFinite(bonusHours) || bonusHours < 0.5 || bonusHours > 2160) {
    return { success: false, message: 'Bonus hours must be between 0.5 and 2160.' }
  }

  if (supabase) {
    try {
      const { data, error } = await callSupabaseRpc('rpc_rymon_grant_bonus_time', {
        p_license_key: cleanKey,
        p_bonus_hours: bonusHours,
        p_actor_username: cleanActor,
        p_session_token: getStoredSessionToken()
      })
      if (error) {
        return { success: false, message: error.message || 'Database error granting bonus time.' }
      }
      if (data && typeof data === 'object') {
        const res = data as {
          success: boolean
          new_expires_at?: string
          status?: string
          message: string
        }
        if (res.success) {
          return {
            success: true,
            newExpiresAt: res.new_expires_at,
            status: res.status,
            message: res.message
          }
        }
        return { success: false, message: res.message || 'Failed to grant bonus' }
      }
      return { success: false, message: 'Unexpected empty response granting bonus time.' }
    } catch (e: any) {
      return { success: false, message: e?.message || 'Network error granting bonus time.' }
    }
  }

  // Fallback for offline/local storage
  const stored = getStoredLicenses()
  const idx = stored.findIndex((l) => l.license_key === cleanKey)
  if (idx >= 0) {
    const lic = stored[idx]
    if (lic.status === 'BANNED') {
      return { success: false, message: 'Cannot grant bonus time to a BANNED key.' }
    }
    if (lic.status === 'WAITING' || !lic.expires_at) {
      return { success: false, message: 'Cannot grant bonus hours to an unactivated WAITING key. Use Extend Days instead.' }
    }
    const nowMs = Date.now()
    const max365DaysMs = nowMs + 365 * 86400000
    const bonusMs = bonusHours * 3600000
    const isPaused = isLicenseEffectivelyPaused(lic)
    if (isPaused) {
      const remMs = getEffectiveRemainingMs(lic, nowMs) ?? 0
      const nextExp = new Date(Math.min(nowMs + remMs + bonusMs, max365DaysMs)).toISOString()
      lic.expires_at = nextExp
      lic.paused_at = new Date(nowMs).toISOString()
      lic.is_paused = true
      lic.status = 'PAUSED'
    } else {
      const curExp = new Date(lic.expires_at).getTime()
      const base = Math.max(nowMs, curExp)
      lic.expires_at = new Date(Math.min(base + bonusMs, max365DaysMs)).toISOString()
      lic.status = 'ACTIVE'
    }
    lic.updated_at = new Date(nowMs).toISOString()
    saveStoredLicenses(stored)
    return {
      success: true,
      newExpiresAt: lic.expires_at,
      status: lic.status,
      message: `🎁 Granted +${bonusHours} hrs bonus time!`
    }
  }
  return { success: false, message: 'License key not found' }
}

export async function bulkGrantBonusTimeBackend(
  bonusHours: number,
  actorUsername: string = 'debajoyti',
  creatorFilter?: string
): Promise<{
  success: boolean
  count: number
  cappedCount?: number
  message: string
}> {
  const cleanActor = actorUsername.trim()
  if (!Number.isFinite(bonusHours) || bonusHours < 0.5 || bonusHours > 2160) {
    return { success: false, count: 0, message: 'Bonus hours must be between 0.5 and 2160.' }
  }

  if (supabase) {
    try {
      const { data, error } = await callSupabaseRpc('rpc_rymon_bulk_grant_bonus_time', {
        p_bonus_hours: bonusHours,
        p_actor_username: cleanActor,
        p_creator_filter: creatorFilter || null,
        p_session_token: getStoredSessionToken()
      })
      if (error) {
        return { success: false, count: 0, message: error.message || 'Database error granting bulk bonus time.' }
      }
      if (data && typeof data === 'object') {
        const res = data as { success: boolean; count: number; capped_count?: number; message: string }
        if (res.success) {
          return {
            success: true,
            count: res.count,
            cappedCount: res.capped_count !== undefined ? Number(res.capped_count) : undefined,
            message: res.message
          }
        }
        return { success: false, count: 0, message: res.message || 'Failed to grant bulk bonus' }
      }
      return { success: false, count: 0, message: 'Unexpected empty response granting bulk bonus time.' }
    } catch (e: any) {
      return { success: false, count: 0, message: e?.message || 'Network error granting bulk bonus time.' }
    }
  }

  // Fallback for offline: enforce staff role + downline scope + active/paused > 3 days (matches SQL)
  const isRootOwner = cleanActor.toLowerCase() === 'debajoyti'
  const allAccounts = getStoredAccounts()
  const actorAcc = allAccounts.find((a) => (a.username || '').toLowerCase() === cleanActor.toLowerCase())
  if (!isRootOwner && (!actorAcc || (actorAcc.role !== 'owner' && actorAcc.role !== 'admin' && actorAcc.role !== 'reseller'))) {
    return { success: false, count: 0, message: 'Permission Denied.' }
  }
  let syncAllowed: Set<string> | null = null
  if (!isRootOwner) {
    syncAllowed = getDownlineUsernamesSync(cleanActor, allAccounts, true)
    syncAllowed.delete('debajoyti')
  }

  const stored = getStoredLicenses()
  const nowMs = Date.now()
  const max365DaysMs = nowMs + 365 * 86400000
  const bonusMs = bonusHours * 3600000
  let affected = 0
  let cappedCount = 0
  stored.forEach((l) => {
    const creator = String(l.creator_username || '').toLowerCase()
    if (syncAllowed && !syncAllowed.has(creator)) return
    if (creatorFilter && creator !== creatorFilter.toLowerCase()) return
    if (isBulkBonusEligible(l, nowMs)) {
      if (isLicenseEffectivelyPaused(l)) {
        const remMs = getEffectiveRemainingMs(l, nowMs) ?? 0
        const rawNext = nowMs + remMs + bonusMs
        if (rawNext > max365DaysMs) cappedCount++
        l.expires_at = new Date(Math.min(rawNext, max365DaysMs)).toISOString()
        l.paused_at = new Date(nowMs).toISOString()
        l.is_paused = true
        l.status = 'PAUSED'
      } else if (l.expires_at) {
        const base = Math.max(nowMs, new Date(l.expires_at).getTime())
        const rawNext = base + bonusMs
        if (rawNext > max365DaysMs) cappedCount++
        l.expires_at = new Date(Math.min(rawNext, max365DaysMs)).toISOString()
        l.status = 'ACTIVE'
      }
      l.updated_at = new Date(nowMs).toISOString()
      affected++
    }
  })
  saveStoredLicenses(stored)
  const capSuffix = cappedCount > 0 ? ` (${cappedCount} capped at 365d limit)` : ''
  return {
    success: true,
    count: affected,
    cappedCount,
    message: `🎁 Granted +${bonusHours} hrs bonus to ${affected} key(s) with plans > 3 days!${capSuffix}`
  }
}

// ============================================================================
// HELPER STORAGE ROUTINES
// ============================================================================
function getStoredAccounts(): RymonAccount[] {
  try {
    const raw = localStorage.getItem('rymon_sovereign_accounts')
    if (raw) {
      const arr = JSON.parse(raw)
      if (Array.isArray(arr) && arr.length > 0) {
        return arr.map((a: RymonAccount) => {
          if (a.username.toLowerCase() === 'debajoyti') {
            return { ...a, role: 'owner', uplink: 'SOVEREIGN_ROOT' }
          }
          if (a.username.toLowerCase() === 'ryzen') {
            return { ...a, role: 'owner' }
          }
          return a
        })
      }
    }
  } catch {}
  return [...SOVEREIGN_FALLBACK_ACCOUNTS]
}

export function saveStoredAccounts(accounts: RymonAccount[], invalidateCache: boolean = true): void {
  try {
    localStorage.setItem('rymon_sovereign_accounts', JSON.stringify(accounts))
  } catch {}
  if (invalidateCache) {
    invalidateBackendCache([
      'accounts:',
      'accounts_raw:',
      'downline:',
      'licenses:',
      'activities:',
      'referrals:',
      'streamer_controls:'
    ])
  }
}

function getStoredLicenses(): RymonLicense[] {
  try {
    const raw = localStorage.getItem('rymon_sovereign_licenses')
    if (raw) return JSON.parse(raw)
  } catch {}
  return [...SOVEREIGN_FALLBACK_LICENSES]
}

function saveStoredLicenses(licenses: RymonLicense[]): void {
  try {
    localStorage.setItem('rymon_sovereign_licenses', JSON.stringify(licenses))
  } catch {}
  invalidateBackendCache(['licenses:', 'streamer_controls:', 'db_health:'])
}

function getStoredActivities(): RymonActivity[] {
  try {
    const raw = localStorage.getItem('rymon_sovereign_activities')
    if (raw) return JSON.parse(raw)
  } catch {}
  return [...SOVEREIGN_FALLBACK_ACTIVITIES]
}

function saveStoredActivities(activities: RymonActivity[]): void {
  try {
    localStorage.setItem('rymon_sovereign_activities', JSON.stringify(activities))
  } catch {}
  invalidateBackendCache(['activities:'])
}

export async function selfServiceResetKeyHwidBackend(
  rawKey: string,
  isOwnerOverride: boolean = false,
  _actorLabel: string = 'Customer'
): Promise<{
  success: boolean
  message: string
  htmlReply: string
  remainingResets: number
  usedToday: number
  dailyLimit: number
}> {
  const cleanKey = (rawKey || '').trim().toUpperCase()
  const policy = getSovereignSecurityPolicy()
  const clientLimit = policy.client_hwid_limit_per_day !== undefined ? Number(policy.client_hwid_limit_per_day) : 1
  const isClientResetAllowed = policy.allow_client_self_reset !== false && clientLimit > 0
  const DAILY_LIMIT = Math.max(1, clientLimit)
  const DAY_WINDOW_MS = 86400000
  const nowMs = Date.now()

  if (!isOwnerOverride && !isClientResetAllowed) {
    return {
      success: false,
      message: 'Client self-service HWID resets are disabled by the owner. Please contact your seller.',
      htmlReply: `🔒 <b>Self-Service HWID Resets Disabled</b>\nClient self-service HWID unbinding is currently disabled. Please contact your seller or administrator.`,
      remainingResets: 0,
      usedToday: 0,
      dailyLimit: 0
    }
  }

  if (!cleanKey) {
    return {
      success: false,
      message: 'Please enter a valid license key.',
      htmlReply: `ℹ️ <b>Usage:</b> Paste your license key directly and click Reset HWID!`,
      remainingResets: DAILY_LIMIT,
      usedToday: 0,
      dailyLimit: isClientResetAllowed ? DAILY_LIMIT : 0
    }
  }

  // Primary Sovereign RPC Path (atomic limit + HWID clear + audit log)
  if (supabase) {
    try {
      const { data: rpcRes, error: rpcErr } = await callSupabaseRpc('rpc_rymon_self_reset_hwid', {
        p_license_key: cleanKey,
        p_session_token: isOwnerOverride ? getStoredSessionToken() : ''
      })
      if (!rpcErr && rpcRes) {
        if (!rpcRes.success) {
          return {
            success: false,
            message: rpcRes.message || `Failed to reset ${cleanKey}.`,
            htmlReply: `❌ <b>HWID Reset Rejected:</b> ${rpcRes.message || 'Unable to reset key.'}`,
            remainingResets: Number(rpcRes.remainingResets ?? 0),
            usedToday: Number(rpcRes.usedToday ?? DAILY_LIMIT),
            dailyLimit: Number(rpcRes.dailyLimit ?? DAILY_LIMIT)
          }
        }
        const exactKey = String(rpcRes.key || cleanKey).toUpperCase()
        const usedToday = Number(rpcRes.usedToday ?? 0)
        const remainingResets = Number(rpcRes.remainingResets ?? DAILY_LIMIT)
        const effectiveLimit = Number(rpcRes.dailyLimit ?? DAILY_LIMIT)
        const overrideDone = Boolean(rpcRes.isOverride)
        const htmlReply = overrideDone
          ? [
              `👑 <b>OWNER OVERRIDE — HWID RESET COMPLETE</b>`,
              ``,
              `• <b>Key:</b> <code>${exactKey}</code>`,
              `• <b>Game:</b> ${rpcRes.game || PRIMARY_APP_NAME}`,
              `• <b>Device Lock:</b> Cleared (Unbound)`,
              `• <b>Customer Daily Quota:</b> Restored to ${effectiveLimit} / ${effectiveLimit} today`,
              `• <b>Timer:</b> Preserved`
            ].join('\n')
          : [
              `✅ <b>KEY HWID RESET SUCCESSFUL!</b>`,
              ``,
              `• <b>Key:</b> <code>${exactKey}</code>`,
              `• <b>Game:</b> ${rpcRes.game || PRIMARY_APP_NAME} (${rpcRes.plan_duration || ''})`,
              `• <b>Device Lock:</b> Unbound (Ready for new login)`,
              `• <b>Daily Resets Used:</b> ${usedToday} / ${effectiveLimit} today (<b>${remainingResets} left today</b>)`,
              `• <b>Expiry Timer:</b> Preserved`
            ].join('\n')

        return {
          success: true,
          message: `✅ HWID cleared for ${exactKey}! (${remainingResets}/${effectiveLimit} daily resets left today)`,
          htmlReply,
          remainingResets,
          usedToday,
          dailyLimit: effectiveLimit
        }
      }
    } catch {}
  }

  // Offline Fallback Registry Verification
  const localMatch = getStoredLicenses().find((l) => l.license_key.toUpperCase() === cleanKey)
  if (!localMatch) {
    return {
      success: false,
      message: `Key ${cleanKey} not found.`,
      htmlReply: `❌ <b>Key Not Found:</b> <code>${cleanKey}</code>\nPlease double-check your license key and try again.`,
      remainingResets: 0,
      usedToday: 0,
      dailyLimit: DAILY_LIMIT
    }
  }
  if (localMatch.status === 'BANNED') {
    return {
      success: false,
      message: `Key ${cleanKey} is BANNED and cannot be reset.`,
      htmlReply: `🚫 <b>Key Suspended:</b> <code>${cleanKey}</code> is BANNED and cannot be reset.`,
      remainingResets: 0,
      usedToday: DAILY_LIMIT,
      dailyLimit: DAILY_LIMIT
    }
  }
  const isExpired =
    localMatch.status === 'EXPIRED' ||
    Boolean(localMatch.expires_at && new Date(localMatch.expires_at).getTime() <= nowMs)
  if (isExpired) {
    return {
      success: false,
      message: `Key ${cleanKey} has EXPIRED.`,
      htmlReply: `⏰ <b>Key Expired:</b> <code>${cleanKey}</code> has expired. Please contact your seller to renew.`,
      remainingResets: 0,
      usedToday: DAILY_LIMIT,
      dailyLimit: DAILY_LIMIT
    }
  }

  const logMap: Record<string, number[]> = getHwidResetLog()
  const exactKey = localMatch.license_key.toUpperCase()
  const recentResets = (logMap[exactKey] || []).filter((ts) => nowMs - Number(ts) < DAY_WINDOW_MS)
  if (!isOwnerOverride) {
    if (recentResets.length >= DAILY_LIMIT) {
      const oldestTs = Math.min(...recentResets)
      const waitMs = Math.max(60000, DAY_WINDOW_MS - (nowMs - oldestTs))
      const waitStr = formatDurationShort(waitMs)
      return {
        success: false,
        message: `Daily limit reached (${DAILY_LIMIT}/${DAILY_LIMIT} resets used today for ${exactKey}). Next reset in ~${waitStr}.`,
        htmlReply: `🛡️ <b>DAILY HWID RESET LIMIT REACHED (${DAILY_LIMIT}/${DAILY_LIMIT})</b>\nNext Reset Available In: ~${waitStr}`,
        remainingResets: 0,
        usedToday: DAILY_LIMIT,
        dailyLimit: DAILY_LIMIT
      }
    }
    recentResets.push(nowMs)
    logMap[exactKey] = recentResets
  } else {
    delete logMap[exactKey]
  }
  saveHwidResetLog(logMap)

  const nextStatus = localMatch.is_paused
    ? 'PAUSED'
    : localMatch.expires_at
    ? 'ACTIVE'
    : 'WAITING'

  const stored = getStoredLicenses()
  const localItem = stored.find((l) => l.license_key.toUpperCase() === exactKey)
  if (localItem) {
    localItem.device_hwid = ''
    localItem.devices_used = 0
    localItem.status = nextStatus
    saveStoredLicenses(stored)
  }

  const usedToday = isOwnerOverride ? 0 : recentResets.length
  const remainingResets = isOwnerOverride ? DAILY_LIMIT : Math.max(0, DAILY_LIMIT - usedToday)

  const htmlReply = isOwnerOverride
    ? [
        `👑 <b>OWNER OVERRIDE — HWID RESET COMPLETE</b>`,
        ``,
        `• <b>Key:</b> <code>${exactKey}</code>`,
        `• <b>Game:</b> ${localMatch.game}`,
        `• <b>Device Lock:</b> Cleared (Unbound)`,
        `• <b>Customer Daily Quota:</b> Restored to ${DAILY_LIMIT} / ${DAILY_LIMIT} today`,
        `• <b>Timer:</b> Preserved`
      ].join('\n')
    : [
        `✅ <b>KEY HWID RESET SUCCESSFUL!</b>`,
        ``,
        `• <b>Key:</b> <code>${exactKey}</code>`,
        `• <b>Game:</b> ${localMatch.game} (${localMatch.plan_duration})`,
        `• <b>Device Lock:</b> Unbound (Ready for new login)`,
        `• <b>Daily Resets Used:</b> ${usedToday} / ${DAILY_LIMIT} today (<b>${remainingResets} left today</b>)`,
        `• <b>Expiry Timer:</b> Preserved`
      ].join('\n')

  return {
    success: true,
    message: `✅ HWID cleared for ${exactKey}! (${remainingResets}/${DAILY_LIMIT} daily resets left today)`,
    htmlReply,
    remainingResets,
    usedToday,
    dailyLimit: DAILY_LIMIT
  }
}

// ============================================================================
// SOVEREIGN REFERRAL & INVITE CODE SYSTEM
// ============================================================================
const REFERRAL_SUB_DAYS_STORAGE_KEY = 'rymon_referral_sub_days_v1'

function getLocalReferralSubDaysMap(): Record<string, 30 | 60> {
  try {
    const raw = localStorage.getItem(REFERRAL_SUB_DAYS_STORAGE_KEY)
    if (raw) return JSON.parse(raw) || {}
  } catch {}
  return {}
}

function saveReferralSubDays(code: string, days: 30 | 60): void {
  const cleanCode = code.trim().toUpperCase()
  const map = getLocalReferralSubDaysMap()
  map[cleanCode] = days === 60 ? 60 : 30
  try {
    localStorage.setItem(REFERRAL_SUB_DAYS_STORAGE_KEY, JSON.stringify(map))
  } catch {}
  if (supabase) {
    void setSystemConfigRemote('referral_subscription_days', map)
  }
}

function resolveReferralSubscriptionDays(
  code: string,
  explicitDays?: number,
  remoteMap?: Record<string, number>
): 30 | 60 {
  if (explicitDays === 60) return 60
  if (explicitDays === 30) return 30
  const upper = (code || '').trim().toUpperCase()
  if (remoteMap && remoteMap[upper] === 60) return 60
  const localMap = getLocalReferralSubDaysMap()
  if (localMap[upper] === 60) return 60
  if (upper.includes('60D') || upper.endsWith('-60')) return 60
  return 30
}

function getStoredReferrals(): RymonReferral[] {
  try {
    const raw = localStorage.getItem('rymon_sovereign_referrals')
    if (raw) return JSON.parse(raw)
  } catch {}
  return [...SOVEREIGN_FALLBACK_REFERRALS]
}

function saveStoredReferrals(referrals: RymonReferral[], invalidateCache: boolean = true): void {
  try {
    localStorage.setItem('rymon_sovereign_referrals', JSON.stringify(referrals))
  } catch {}
  if (invalidateCache) {
    invalidateBackendCache(['referrals:'])
  }
}

export async function fetchReferralCodes(
  user?: RymonAccount | null,
  force: boolean = false
): Promise<RymonReferral[]> {
  // Resellers and streamers cannot view or generate staff referrals
  if (user && (user.role === 'reseller' || user.role === 'streamer')) {
    return []
  }

  const scope = getSessionScopeKey()
  const actorKey = String(user?.username || 'debajoyti').trim().toLowerCase()
  const roleKey = String(user?.role || 'owner').toLowerCase()
  const cached = await coalesceBackendRead<{ rows: RymonReferral[]; remoteOk: boolean }>(
    `referrals:${scope}:${actorKey}:${roleKey}`,
    2500,
    async (canCommit) => {
      let remoteSubMap: Record<string, number> = {}
      if (supabase) {
        try {
          const { data: cfgRow } = await supabase
            .from('rymon_system_config')
            .select('value')
            .eq('key', 'referral_subscription_days')
            .maybeSingle()
          if (cfgRow?.value && typeof cfgRow.value === 'object') {
            remoteSubMap = cfgRow.value as Record<string, number>
            if (canCommit()) {
              try {
                const merged = { ...getLocalReferralSubDaysMap(), ...remoteSubMap }
                localStorage.setItem(REFERRAL_SUB_DAYS_STORAGE_KEY, JSON.stringify(merged))
              } catch {}
            }
          }
        } catch {}

        try {
          const actorUsername = user?.username || 'debajoyti'

          // 1. Query session-authenticated Sovereign RPC
          const { data: rpcData, error: rpcErr } = await supabase.rpc('rpc_rymon_get_referrals', {
            p_actor_username: actorUsername,
            p_actor_password: '',
            p_session_token: getStoredSessionToken()
          })

          let rows: RymonReferral[] | null = null
          if (!rpcErr && Array.isArray(rpcData)) {
            rows = rpcData as RymonReferral[]
          }

          if (rows && Array.isArray(rows)) {
            const enriched = rows.map((r) => ({
              ...r,
              subscription_days: resolveReferralSubscriptionDays(
                r.code,
                r.subscription_days,
                remoteSubMap
              )
            }))
            const isRootUser = !user || String(user.username || '').toLowerCase() === 'debajoyti'
            if (isRootUser) {
              if (canCommit()) {
                saveStoredReferrals(enriched, false)
              }
              return { rows: enriched, remoteOk: true }
            }
            // Downline check for non-root Owners & Admins — preserve hierarchy lookup status
            const downlineRes = await getDownlineUsernamesWithStatus(user?.username || '', true, force)
            return {
              rows: enriched.filter((r) => {
                const creator = String(r.created_by || '').toLowerCase()
                return creator !== 'debajoyti' && downlineRes.set.has(creator)
              }),
              remoteOk: downlineRes.ok
            }
          }
        } catch {}
      }

      const stored = getStoredReferrals().map((r) => ({
        ...r,
        subscription_days: resolveReferralSubscriptionDays(r.code, r.subscription_days, remoteSubMap)
      }))
      const isRootUser = !user || String(user.username || '').toLowerCase() === 'debajoyti'
      if (isRootUser) {
        return { rows: stored, remoteOk: false }
      }
      const allowedDownlines = getDownlineUsernamesSync(user?.username || '', getStoredAccounts(), true)
      return {
        rows: stored.filter((r) => {
          const creator = String(r.created_by || '').toLowerCase()
          return creator !== 'debajoyti' && allowedDownlines.has(creator)
        }),
        remoteOk: false
      }
    },
    force,
    (res) => res.remoteOk
  )
  return cached.rows
}

export async function createReferralCode(
  owner: string,
  targetRole: 'admin' | 'reseller',
  initialBalance: number = 0,
  customCode?: string,
  maxUses: number = 1,
  subscriptionDays: 30 | 60 = 30,
  defaultPermissions?: RymonPermissionsMathShape | null
): Promise<{ success: boolean; code?: string; remainingBalance?: number; message: string }> {
  const cleanOwner = (owner || 'debajoyti').trim()
  const isRootOwner = cleanOwner.toLowerCase() === 'debajoyti'
  const isOwnerUser = isRootOwner || cleanOwner.toLowerCase() === 'ryzen'
  const safeSubDays: 30 | 60 = subscriptionDays === 60 ? 60 : 30

  // Strict hierarchy: Only Owners (debajoyti & ryzen) can issue Admin referrals
  if (!isOwnerUser && targetRole === 'admin') {
    return {
      success: false,
      message: 'Power restriction: Only Owners (debajoyti & ryzen) can issue Admin referral codes. Admins can only invite Resellers.'
    }
  }

  const roleShort = targetRole === 'admin' ? 'ADM' : 'RES'
  const code =
    (customCode && customCode.trim().toUpperCase()) ||
    `REF-${roleShort}${safeSubDays}D-${generateCryptoCodeSegment(6)}`

  const safeBalance = Math.max(0, Number(initialBalance) || 0)
  const safeMaxUses = Math.max(1, Number(maxUses) || 1)
  const totalFundingRequired = isOwnerUser ? 0 : safeBalance * safeMaxUses
  let remainingBalance: number | undefined = undefined

  saveReferralSubDays(code, safeSubDays)

  if (supabase) {
    try {
      const { data: rpcRes, error: insErr } = await callSupabaseRpc('rpc_rymon_create_referral', {
        p_code: code,
        p_target_role: targetRole,
        p_initial_balance: safeBalance,
        p_max_uses: safeMaxUses,
        p_subscription_days: safeSubDays,
        p_actor_username: cleanOwner,
        p_actor_password: '',
        p_session_token: getStoredSessionToken(),
        p_permissions: defaultPermissions || null
      })

      if (insErr) {
        return { success: false, message: insErr.message || 'Database error creating referral code.' }
      }

      if (rpcRes?.success) {
        if (rpcRes.remaining_balance !== undefined) {
          remainingBalance = Number(rpcRes.remaining_balance)
          const accounts = getStoredAccounts()
          const aIdx = accounts.findIndex((a) => (a.username || '').toLowerCase() === cleanOwner.toLowerCase())
          if (aIdx !== -1) {
            accounts[aIdx].balance = remainingBalance
            saveStoredAccounts(accounts)
          }
          try {
            const rawSession = localStorage.getItem('rymon_session_user')
            if (rawSession) {
              const u = JSON.parse(rawSession)
              if ((u.username || '').toLowerCase() === cleanOwner.toLowerCase()) {
                u.balance = remainingBalance
                localStorage.setItem('rymon_session_user', JSON.stringify(u))
              }
            }
          } catch {}
        }

        const enrichedInserted: RymonReferral = {
          id: Date.now(),
          code,
          target_role: targetRole,
          initial_balance: safeBalance,
          created_by: cleanOwner,
          max_uses: safeMaxUses,
          times_used: 0,
          is_active: true,
          created_at: new Date().toISOString(),
          subscription_days: safeSubDays,
          default_permissions: defaultPermissions || null
        }
        const stored = getStoredReferrals()
        stored.unshift(enrichedInserted)
        saveStoredReferrals(stored)

        return {
          success: true,
          code,
          remainingBalance,
          message: `Referral code ${code} (${safeSubDays} Days Subscription) created successfully!`
        }
      } else if (rpcRes?.error) {
        return { success: false, message: rpcRes.error }
      }
      return { success: false, message: 'Unexpected empty response creating referral code.' }
    } catch (err: any) {
      return { success: false, message: err?.message || 'Network error creating referral code.' }
    }
  }

  const stored = getStoredReferrals()
  if (stored.some((r) => r.code.toUpperCase() === code)) {
    return { success: false, message: 'Referral code already exists' }
  }

  let effectiveDefaultPerms = defaultPermissions || null
  if (!isRootOwner) {
    const accountsList = getStoredAccounts()
    const actorAcc = accountsList.find((a) => (a.username || '').toLowerCase() === cleanOwner.toLowerCase())
    const actorPolicy = getSovereignSecurityPolicy()
    const actorApps = getLocalRegisteredApps()
    const actorLimits = resolveUserLimits(actorAcc, actorPolicy)
    const actorPrimaryAllowed = isUserAllowedForApp(actorAcc, PRIMARY_APP_NAME, actorPolicy, actorApps)
    const actorWildcard = Boolean(actorAcc?.permissions?.allow_custom_apps)
    if (isOwnerUser) {
      const req = defaultPermissions || {}
      const explicitHasPrimary = Array.isArray(req.allowed_apps) && req.allowed_apps.some(isCanonicalPrimaryApp)
      const reqPrimary =
        typeof req.allow_primary_app === 'boolean'
          ? req.allow_primary_app && actorPrimaryAllowed
          : req.app_access_explicit
          ? explicitHasPrimary && actorPrimaryAllowed
          : actorPrimaryAllowed
      const reqApps = Array.isArray(req.allowed_apps)
        ? req.allowed_apps.filter((appName) => {
            if (!appName || isCanonicalPrimaryApp(appName)) return false
            return isUserAllowedForApp(actorAcc, appName, actorPolicy, actorApps)
          })
        : []
      const targetDefaultDevices =
        targetRole === 'admin'
          ? (actorPolicy.admin_single_device_only ? 1 : 300)
          : Math.max(1, Number(actorPolicy.reseller_max_devices_limit ?? 1))
      effectiveDefaultPerms = {
        dashboard: true,
        generate_key: (req.generate_key ?? true) && actorLimits.canGenerateKeys,
        license_keys: true,
        telegram_bot: false,
        account_settings: true,
        app_access_explicit: true,
        allow_primary_app: reqPrimary,
        allow_custom_apps: Boolean(req.allow_custom_apps) && actorWildcard,
        allowed_apps: [...(reqPrimary ? [PRIMARY_APP_NAME] : []), ...reqApps],
        allow_trial_keys: actorLimits.allowTrialKeys ? (req.allow_trial_keys ?? null) : false,
        allow_multi_device: actorLimits.maxDevices <= 1 ? false : (req.allow_multi_device ?? null),
        max_devices_override:
          typeof req.max_devices_override === 'number'
            ? Math.max(1, Math.min(actorLimits.maxDevices, req.max_devices_override))
            : targetDefaultDevices > actorLimits.maxDevices
            ? actorLimits.maxDevices
            : null,
        max_bulk_override:
          typeof req.max_bulk_override === 'number'
            ? Math.max(1, Math.min(actorLimits.maxBulk, req.max_bulk_override))
            : actorLimits.maxBulk < 50
            ? actorLimits.maxBulk
            : null
      }
    } else {
      effectiveDefaultPerms = {
        dashboard: true,
        generate_key: true,
        license_keys: true,
        telegram_bot: false,
        account_settings: true,
        allow_custom_apps: false,
        allow_primary_app: actorPrimaryAllowed,
        allowed_apps: actorPrimaryAllowed ? [PRIMARY_APP_NAME] : [],
        app_access_explicit: true
      }
    }
  }

  if (!isOwnerUser && totalFundingRequired > 0) {
    const accounts = getStoredAccounts()
    const adminAcc = accounts.find((a) => (a.username || '').toLowerCase() === cleanOwner.toLowerCase())
    if (!adminAcc || adminAcc.balance < totalFundingRequired) {
      return {
        success: false,
        message: `Insufficient wallet balance! Requires ₹${totalFundingRequired}.`
      }
    }
    adminAcc.balance = Math.max(0, adminAcc.balance - totalFundingRequired)
    remainingBalance = adminAcc.balance
    saveStoredAccounts(accounts)
  }

  const newRef: RymonReferral = {
    id: Date.now(),
    code,
    target_role: targetRole,
    initial_balance: safeBalance,
    subscription_days: safeSubDays,
    default_permissions: effectiveDefaultPerms,
    created_by: cleanOwner,
    max_uses: safeMaxUses,
    times_used: 0,
    is_active: true,
    created_at: new Date().toISOString()
  }
  stored.unshift(newRef)
  saveStoredReferrals(stored)

  return {
    success: true,
    code,
    remainingBalance,
    message: `Referral code ${code} (${safeSubDays} Days Subscription) created successfully`
  }
}

export async function registerWithReferral(
  username: string,
  password: string,
  email: string,
  referralCode: string
): Promise<{ success: boolean; user?: RymonAccount; message: string }> {
  const cleanUser = username.trim()
  const cleanPass = password.trim()
  const cleanRef = referralCode.trim().toUpperCase()
  const cleanEmail = email && email.trim() ? email.trim() : `${cleanUser.toLowerCase()}@greenvest.shop`

  if (cleanUser.length < 3) {
    return { success: false, message: 'Username must be at least 3 characters' }
  }
  if (cleanPass.length < 4) {
    return { success: false, message: 'Password must be at least 4 characters' }
  }
  if (cleanUser.toLowerCase() === 'debajoyti' || cleanUser.toLowerCase() === 'rymon') {
    return { success: false, message: 'Reserved root owner username cannot be registered' }
  }

  if (supabase) {
    try {
      // 1. Primary Path: Call Sovereign RPC (SECURITY DEFINER, atomic registration)
      const { data: rpcRes, error: rpcErr } = await callSupabaseRpc('rpc_rymon_register_with_referral', {
        p_username: cleanUser,
        p_password: cleanPass,
        p_email: cleanEmail,
        p_referral_code: cleanRef
      })

      if (!rpcErr && rpcRes) {
        if (rpcRes.success && rpcRes.user) {
          const u = rpcRes.user
          const newUser: RymonAccount = {
            id: u.id,
            username: u.username,
            email: u.email,
            role: u.role,
            balance: Number(u.balance) || 0,
            uplink: u.uplink || 'debajoyti',
            referral_code: cleanRef,
            status: u.status || 'ACTIVE',
            expires_at: u.expires_at,
            permissions: u.permissions,
            session_token: u.session_token
          }
          const storedAccounts = getStoredAccounts()
          if (!storedAccounts.some((a) => (a.username || '').toLowerCase() === cleanUser.toLowerCase())) {
            storedAccounts.push(newUser)
            saveStoredAccounts(storedAccounts)
          }

          return {
            success: true,
            user: newUser,
            message: rpcRes.message || `Registered successfully as ${String(u.role).toUpperCase()}!`
          }
        } else {
          return {
            success: false,
            message: rpcRes.message || 'Registration failed'
          }
        }
      }

      if (rpcErr) {
        return {
          success: false,
          message: rpcErr.message || 'Registration service unavailable'
        }
      }
    } catch (err: any) {
      return {
        success: false,
        message: err?.message || 'Network error while connecting to RYMON Cloud'
      }
    }
  }

  // Local fallback if offline
  if (!cleanRef) {
    const storedAccounts = getStoredAccounts()
    if (storedAccounts.some((a) => (a.username || '').toLowerCase() === cleanUser.toLowerCase())) {
      return { success: false, message: 'Username already taken' }
    }
    const newUser: RymonAccount = {
      id:
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : '00000000-0000-4000-8000-' + Date.now().toString(16).padStart(12, '0').slice(-12),
      username: cleanUser,
      email: cleanEmail,
      role: 'user',
      balance: 0,
      uplink: 'debajoyti',
      referral_code: '',
      status: 'ACTIVE',
      expires_at: new Date(Date.now() + 365 * 86400000).toISOString()
    }
    storedAccounts.push(newUser)
    saveStoredAccounts(storedAccounts)
    return {
      success: true,
      user: newUser,
      message: 'Account created successfully! Welcome to RYMON.'
    }
  }

  const storedRefs = getStoredReferrals()
  const ref = storedRefs.find((r) => r.code.toUpperCase() === cleanRef && r.is_active)
  if (!ref) {
    return { success: false, message: 'Invalid or expired referral code' }
  }
  if (ref.times_used >= ref.max_uses) {
    return { success: false, message: 'This referral code has already reached its usage limit' }
  }

  const storedAccounts = getStoredAccounts()
  if (storedAccounts.some((a) => (a.username || '').toLowerCase() === cleanUser.toLowerCase())) {
    return { success: false, message: 'Username already taken' }
  }

  const subDays = resolveReferralSubscriptionDays(ref.code, ref.subscription_days)

  const newUser: RymonAccount = {
    id:
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : '00000000-0000-4000-8000-' + Date.now().toString(16).padStart(12, '0').slice(-12),
    username: cleanUser,
    email: cleanEmail,
    role: ref.target_role,
    balance: ref.initial_balance,
    uplink: ref.created_by,
    referral_code: cleanRef,
    status: 'ACTIVE',
    expires_at: new Date(Date.now() + subDays * 86400000).toISOString(),
    permissions: ref.default_permissions || {
      dashboard: true,
      generate_key: true,
      license_keys: true,
      telegram_bot: false,
      account_settings: true,
      allow_custom_apps: false
    }
  }

  ref.times_used += 1
  if (ref.times_used >= ref.max_uses) ref.is_active = false
  saveStoredReferrals(storedRefs)

  storedAccounts.push(newUser)
  saveStoredAccounts(storedAccounts)

  return {
    success: true,
    user: newUser,
    message: `Registered successfully as ${ref.target_role} (${subDays} Days Subscription)!`
  }
}

export async function deleteReferralCode(
  id: number,
  code?: string,
  actorUsername: string = 'debajoyti'
): Promise<boolean> {
  if (supabase) {
    try {
      const { data: rpcRes, error: rpcErr } = await callSupabaseRpc('rpc_rymon_delete_referral', {
        p_id: id,
        p_code: code || null,
        p_actor_username: actorUsername || 'debajoyti',
        p_session_token: getStoredSessionToken()
      })

      if (!rpcErr && rpcRes?.success) {
        const stored = getStoredReferrals().filter((r) => r.id !== id && (!code || r.code !== code))
        saveStoredReferrals(stored)
        return true
      }
      return false
    } catch {
      return false
    }
  }

  const stored = getStoredReferrals()
  const filtered = stored.filter((r) => r.id !== id && (!code || r.code !== code))
  saveStoredReferrals(filtered)
  return true
}

// ============================================================================
// SOVEREIGN CONNECT API SPECIFICATION (FOR ANDROID APK & STRANGER DAEMON)
// ============================================================================
export const SOVEREIGN_CONNECT_CONFIG = {
  endpoint_url: 'https://zvjqpigduyvczidzafus.supabase.co/rest/v1/rpc/rpc_rymon_verify_license',
  dashboard_url: 'https://greenvest.shop/',
  anon_key: 'sb_publishable_sLfTUi9HAd2Nu9OAIYWGwQ_FjGYcoVR',
  method: 'POST',
  headers: {
    'apikey': 'sb_publishable_sLfTUi9HAd2Nu9OAIYWGwQ_FjGYcoVR',
    'Authorization': 'Bearer sb_publishable_sLfTUi9HAd2Nu9OAIYWGwQ_FjGYcoVR',
    'Content-Type': 'application/json'
  },
  sample_request: {
    p_license_key: 'RYMON-EK-XXXX-XXXX',
    p_hwid: 'ANDROID-DEVICE-ID-9481',
    p_game: PRIMARY_APP_NAME,
    p_secret: 'YOUR_APP_SECRET',
    p_version: '1.0.0'
  }
}

// ============================================================================
// MULTI-APP & ECOSYSTEM MANAGEMENT (OWNER & STAFF APP SUITE)
// ============================================================================
export interface RegisteredApp {
  id: string
  name: string
  package_name?: string
  platform?: string
  icon?: string
  status: 'ACTIVE' | 'INACTIVE' | 'MAINTENANCE'
  secret?: string
  version?: string
  min_version?: string
  version_mode?: KeyAuthVersionMode
  force_update?: boolean
  download_url?: string
  announcement?: string
  description?: string
  created_at: string
}

/** Computes a deterministic per-application secret matching SQL fn_rymon_compute_app_secret. */
export function computeAppSecret(appName: string): string {
  const clean = String(appName || '').trim()
  if (!clean) return ''
  let hash1 = 0x811c9dc5
  let hash2 = 0x55555555
  for (let i = 0; i < clean.length; i++) {
    const ch = clean.charCodeAt(i)
    hash1 = Math.imul((hash1 ^ ch) | 0, 0x01000193) >>> 0
    hash2 = (Math.imul(hash2 | 0, 33) + ch) >>> 0
  }
  const part1 = hash1.toString(16).padStart(8, '0')
  const part2 = hash2.toString(16).padStart(8, '0')
  return (part1 + part2 + '1e584eab26bac5030d2a5fbfec013059afac1d348431d892632d8961').substring(0, 48)
}

/** Resolves the configured secret for an application from registered_apps or falls back deterministically. */
export function getAppSecret(appName: string, apps?: RegisteredApp[]): string {
  const clean = String(appName || '').trim()
  if (!clean) return ''
  const matched = findRegisteredAppEntry(apps, clean)
  if (matched?.secret && matched.secret.trim()) {
    return matched.secret.trim()
  }
  return computeAppSecret(clean)
}

const DEFAULT_REGISTERED_APPS: RegisteredApp[] = [
  {
    id: PRIMARY_APP_ID,
    name: PRIMARY_APP_NAME,
    package_name: '',
    platform: 'Custom Platform',
    icon: '🎮',
    status: 'ACTIVE',
    secret: '',
    version: '1.0.0',
    min_version: '1.0.0',
    version_mode: 'strict',
    force_update: true,
    description: 'Custom KeyAuth Application',
    created_at: '2026-12-20T11:06:56.008Z'
  }
]

const REGISTERED_APPS_CONFIG_KEY = 'registered_apps'
const REGISTERED_APPS_LOCAL_STORAGE = 'rymon_registered_apps_cache'
const REGISTERED_APPS_PUBLIC_META_STORAGE = 'rymon_registered_apps_public_meta_cache'

function getRegisteredAppsCacheKey(ownerVerified: boolean = isCurrentSessionRootOwner()): string {
  return `registered_apps:${getSessionScopeKey()}:${ownerVerified ? 'owner' : 'public'}`
}

function sanitizeAppsAsPublic(apps: RegisteredApp[]): RegisteredApp[] {
  const hasPrimary = apps.some(isCanonicalPrimaryAppRow)
  const combined = hasPrimary ? apps : [...DEFAULT_REGISTERED_APPS, ...apps]
  return combined.map((a) => ({ ...a, secret: '' }))
}

function isCurrentSessionRootOwner(): boolean {
  try {
    const raw = localStorage.getItem('rymon_session_user')
    if (!raw) return false
    const parsed = JSON.parse(raw)
    const uname = String(parsed?.username || '').trim().toLowerCase()
    const hasToken = !supabase || Boolean(String(parsed?.session_token || '').trim())
    return hasToken && uname === 'debajoyti'
  } catch {
    return false
  }
}

export function getLocalRegisteredApps(): RegisteredApp[] {
  if (isCurrentSessionRootOwner()) {
    try {
      const raw = localStorage.getItem(REGISTERED_APPS_LOCAL_STORAGE)
      if (raw) {
        const parsed = JSON.parse(raw)
        if (Array.isArray(parsed) && parsed.length > 0) {
          // Ensure default primary app (external kernal) is always present
          const hasPrimary = parsed.some(isCanonicalPrimaryAppRow)
          return hasPrimary ? parsed : [...DEFAULT_REGISTERED_APPS, ...parsed]
        }
      }
    } catch {}
    return [...DEFAULT_REGISTERED_APPS]
  }
  try {
    const rawPublic = localStorage.getItem(REGISTERED_APPS_PUBLIC_META_STORAGE)
    if (rawPublic) {
      const parsed = JSON.parse(rawPublic)
      if (Array.isArray(parsed) && parsed.length > 0) {
        return sanitizeAppsAsPublic(parsed)
      }
    }
  } catch {}
  return sanitizeAppsAsPublic(DEFAULT_REGISTERED_APPS)
}

function generateRandomAppSecret(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(20)
    crypto.getRandomValues(bytes)
    const hex = Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('')
    return `rymon_sec_${hex}`
  }
  return `rymon_sec_${generateCryptoCodeSegment(16).toLowerCase()}`
}

let configRegistryMutexQueue: Promise<void> = Promise.resolve()
let registeredAppsCommitVersion = 0
let crossTabEventSeq = 0
const CONFIG_CROSS_TAB_EVENT_KEY = 'rymon_config_cross_tab_event'
const REGISTRY_SYNC_CHANNEL_NAME = 'rymon_registry_sync'

export function getRegisteredAppsCommitVersion(): number {
  return registeredAppsCommitVersion
}

function notifyCrossTabConfigCommit(type: 'REGISTRY_COMMITTED' | 'POLICY_COMMITTED'): void {
  crossTabEventSeq += 1
  const revStamp = `${Date.now()}:${registeredAppsCommitVersion}:${crossTabEventSeq}:${Math.random().toString(36).slice(2, 8)}`
  const payload = { type, revision: revStamp }
  try {
    localStorage.setItem(CONFIG_CROSS_TAB_EVENT_KEY, JSON.stringify(payload))
  } catch {}
  try {
    if (typeof BroadcastChannel === 'function') {
      const ch = new BroadcastChannel(REGISTRY_SYNC_CHANNEL_NAME)
      ch.postMessage(payload)
      ch.close()
    }
  } catch {}
}

function notifyCrossTabRegistryCommit(): void {
  notifyCrossTabConfigCommit('REGISTRY_COMMITTED')
}

export function subscribeRegistryCrossTabCommits(
  onRegistryCommit: () => void,
  onPolicyCommit?: () => void
): () => void {
  if (typeof window === 'undefined') return () => {}
  let disposed = false
  const seenRevisions = new Set<string>()
  const handleNotify = (rawPayload: unknown) => {
    if (disposed || !rawPayload || typeof rawPayload !== 'object') return
    const type = (rawPayload as { type?: unknown }).type
    const revision = String((rawPayload as { revision?: unknown }).revision || '')
    if (!revision) return
    if (seenRevisions.has(revision)) return
    seenRevisions.add(revision)
    if (seenRevisions.size > 48) {
      const oldest = seenRevisions.values().next().value
      if (oldest) seenRevisions.delete(oldest)
    }
    if (type === 'REGISTRY_COMMITTED') {
      invalidateBackendCache(['registered_apps:'])
      onRegistryCommit()
    } else if (type === 'POLICY_COMMITTED') {
      invalidateSecurityPolicyCache()
      onPolicyCommit?.()
    }
  }
  const onStorage = (e: StorageEvent) => {
    if (e.key === CONFIG_CROSS_TAB_EVENT_KEY && e.newValue) {
      try {
        handleNotify(JSON.parse(e.newValue))
      } catch {}
    }
  }
  window.addEventListener('storage', onStorage)
  let bc: BroadcastChannel | null = null
  try {
    if (typeof BroadcastChannel === 'function') {
      bc = new BroadcastChannel(REGISTRY_SYNC_CHANNEL_NAME)
      bc.onmessage = (ev) => {
        handleNotify(ev?.data)
      }
    }
  } catch {}
  return () => {
    disposed = true
    window.removeEventListener('storage', onStorage)
    try {
      bc?.close()
    } catch {}
  }
}

async function withBrowserCrossTabLock<T>(fn: () => Promise<T>): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
    return navigator.locks.request('rymon_config_registry_lock', fn)
  }
  return fn()
}

async function fetchRegisteredAppsForCurrentMode(
  expectedSession: { token: string; scopeId: string; localUser: string }
): Promise<RegisteredApp[]> {
  if (!expectedSession.scopeId || getCurrentSessionIdentity().scopeId !== expectedSession.scopeId) {
    throw new Error('Active session expired or changed. Please retry.')
  }
  if (!supabase) {
    if (!expectedSession.localUser || !isCurrentSessionRootOwner()) {
      throw new Error('Active Root Owner (@debajoyti) session required to edit application registry.')
    }
    return getLocalRegisteredApps()
  }
  if (!expectedSession.token) {
    throw new Error('Valid server session required to modify application registry.')
  }
  const { data, error } = await supabase.rpc('rpc_rymon_get_registered_apps', {
    p_session_token: expectedSession.token
  })
  if (error || !Array.isArray(data)) {
    throw new Error('Unable to load latest application registry from cloud. Please retry.')
  }
  const remoteApps = data as RegisteredApp[]
  // Explicitly confirm Root Owner authority via rpc_rymon_get_account whenever any returned row
  // lacks a nonblank `secret` (which could mean a public fallback OR legacy blank-secret owner rows).
  if (remoteApps.some((a) => !String(a?.secret || '').trim())) {
    const expectedUsername = expectedSession.localUser ? expectedSession.localUser.split(':')[0] || '' : ''
    const { data: acctData, error: acctErr } = await supabase.rpc('rpc_rymon_get_account', {
      p_username: expectedUsername,
      p_session_token: expectedSession.token
    })
    const isRootActor =
      !acctErr &&
      Boolean(acctData?.found) &&
      String(acctData?.username || '').toLowerCase() === 'debajoyti'
    if (!isRootActor) {
      throw new Error('Root Owner (@debajoyti) credentials required to modify application registry. Please sign in again.')
    }
  }
  if (remoteApps.length === 0) {
    const { data: bootData, error: bootErr } = await supabase.rpc('rpc_rymon_public_boot_config')
    const bootApps =
      !bootErr && bootData && Array.isArray((bootData as { apps?: unknown }).apps)
        ? (bootData as { apps: RegisteredApp[] }).apps
        : null
    if (bootErr || (bootApps && bootApps.length > 0)) {
      throw new Error('Incomplete application registry snapshot received. Please refresh and retry.')
    }
  }
  const hasPrimary = remoteApps.some(isCanonicalPrimaryAppRow)
  return hasPrimary ? remoteApps : [...DEFAULT_REGISTERED_APPS, ...remoteApps]
}

async function withConfigRegistryLock<T>(
  expectedScopeOverride: string | undefined,
  fn: (session: { token: string; scopeId: string; localUser: string }) => Promise<T>
): Promise<T> {
  const initiating = getCurrentSessionIdentity()
  if (expectedScopeOverride && initiating.scopeId !== expectedScopeOverride) {
    throw new Error('Session changed before starting update. Please retry.')
  }
  if (supabase && !initiating.token) {
    throw new Error('Authentication required for cloud registry updates.')
  }
  if (!supabase && (!initiating.localUser || !isCurrentSessionRootOwner())) {
    throw new Error('Active Root Owner (@debajoyti) session required.')
  }

  let release!: () => void
  const prev = configRegistryMutexQueue
  configRegistryMutexQueue = new Promise<void>((resolve) => {
    release = resolve
  })
  await prev
  try {
    return await withBrowserCrossTabLock(async () => {
      if (getCurrentSessionIdentity().scopeId !== initiating.scopeId) {
        throw new Error('Session changed before applying configuration update.')
      }
      return fn(initiating)
    })
  } finally {
    release()
  }
}

async function withRegisteredAppsMutationLock<T>(
  expectedScopeOverride: string | undefined,
  fn: (currentApps: RegisteredApp[], session: { token: string; scopeId: string; localUser: string }) => Promise<T>
): Promise<T> {
  return withConfigRegistryLock(expectedScopeOverride, async (initiating) => {
    const currentApps = await fetchRegisteredAppsForCurrentMode(initiating)
    if (getCurrentSessionIdentity().scopeId !== initiating.scopeId) {
      throw new Error('Session changed before applying application update.')
    }
    return fn(currentApps, initiating)
  })
}

export async function fetchRegisteredApps(force: boolean = false): Promise<RegisteredApp[]> {
  const ownerVerified = isCurrentSessionRootOwner()
  const cacheKey = getRegisteredAppsCacheKey(ownerVerified)
  return coalesceBackendRead<RegisteredApp[]>(
    cacheKey,
    60000,
    async (canCommit) => {
      const fallbackApps = ownerVerified ? getLocalRegisteredApps() : sanitizeAppsAsPublic(getLocalRegisteredApps())
      if (supabase) {
        try {
          const token = getStoredSessionToken()
          let fullApps: RegisteredApp[] | null = null
          let publicMetaApps: RegisteredApp[] | null = null

          if (token) {
            const { data, error } = await supabase.rpc('rpc_rymon_get_registered_apps', {
              p_session_token: token
            })
            if (!error && Array.isArray(data)) {
              fullApps = data as RegisteredApp[]
            }
          }

          if (fullApps && fullApps.length > 0) {
            const hasPrimary = fullApps.some(isCanonicalPrimaryAppRow)
            const hasCredentials = fullApps.some(
              (a) => typeof a?.secret === 'string' && a.secret.trim().length > 0
            )
            if (hasCredentials && ownerVerified) {
              const normalized = hasPrimary ? fullApps : [...DEFAULT_REGISTERED_APPS, ...fullApps]
              if (canCommit()) {
                try {
                  localStorage.setItem(REGISTERED_APPS_LOCAL_STORAGE, JSON.stringify(normalized))
                } catch {}
              }
              return normalized
            }
            const sanitizedPublic = sanitizeAppsAsPublic(fullApps)
            if (canCommit()) {
              try {
                localStorage.setItem(REGISTERED_APPS_PUBLIC_META_STORAGE, JSON.stringify(sanitizedPublic))
              } catch {}
            }
            return sanitizedPublic
          }

          // Public boot metadata fallback (for logged-out screens or non-owner sessions whose RPC returns error/empty/non-array):
          // Stored WITHOUT secrets in a SEPARATE metadata key so Owner credentials never leak or get overwritten.
          const { data: bootData, error: bootErr } = await supabase.rpc('rpc_rymon_public_boot_config')
          if (!bootErr && bootData && Array.isArray((bootData as { apps?: unknown }).apps)) {
            publicMetaApps = (bootData as { apps: RegisteredApp[] }).apps
          }
          if (publicMetaApps && publicMetaApps.length > 0) {
            const normalizedPublic = sanitizeAppsAsPublic(publicMetaApps)
            if (canCommit()) {
              try {
                localStorage.setItem(REGISTERED_APPS_PUBLIC_META_STORAGE, JSON.stringify(normalizedPublic))
              } catch {}
            }
            return normalizedPublic
          }
        } catch (err) {
          console.warn('fetchRegisteredApps warning:', err)
        }
      }
      return fallbackApps
    },
    force
  )
}

async function saveRegisteredApps(
  apps: RegisteredApp[],
  expectedSession: { token: string; scopeId: string; localUser: string }
): Promise<boolean> {
  if (getCurrentSessionIdentity().scopeId !== expectedSession.scopeId) {
    invalidateBackendCache(['registered_apps:'])
    return false
  }

  let cloudCommitted = false
  if (supabase) {
    try {
      const res = await setSystemConfigRemote(REGISTERED_APPS_CONFIG_KEY, apps, expectedSession.token)
      if (!res.success) {
        invalidateBackendCache(['registered_apps:'])
        return false
      }
      cloudCommitted = true
      registeredAppsCommitVersion += 1
      invalidateBackendCache(['registered_apps:'])
      notifyCrossTabRegistryCommit()
    } catch (err) {
      console.error('saveRegisteredApps error:', err)
      invalidateBackendCache(['registered_apps:'])
      return false
    }
  }

  // Skip local browser commits if user signed out or switched accounts while saving
  if (getCurrentSessionIdentity().scopeId !== expectedSession.scopeId) {
    invalidateBackendCache(['registered_apps:'])
    return true
  }

  const sanitizedPublic = sanitizeAppsAsPublic(apps)
  try {
    localStorage.setItem(REGISTERED_APPS_LOCAL_STORAGE, JSON.stringify(apps))
    localStorage.setItem(REGISTERED_APPS_PUBLIC_META_STORAGE, JSON.stringify(sanitizedPublic))
  } catch (storageErr) {
    if (!supabase) {
      console.error('saveRegisteredApps local storage error:', storageErr)
      invalidateBackendCache(['registered_apps:'])
      return false
    }
  }
  invalidateBackendCache(['registered_apps:'])
  if (isCurrentSessionRootOwner()) {
    backendReadCache.set(getRegisteredAppsCacheKey(true), { value: apps, expiresAt: Date.now() + 60000 })
  }
  backendReadCache.set(getRegisteredAppsCacheKey(false), { value: sanitizedPublic, expiresAt: Date.now() + 60000 })
  if (!cloudCommitted) {
    registeredAppsCommitVersion += 1
    notifyCrossTabRegistryCommit()
  }
  return true
}

async function persistRegisteredAppsOrThrow(
  nextApps: RegisteredApp[],
  expectedSession: { token: string; scopeId: string; localUser: string },
  errorMessage: string
): Promise<void> {
  const saved = await saveRegisteredApps(nextApps, expectedSession)
  if (!saved) {
    throw new Error(errorMessage)
  }
}

export async function addRegisteredAppWithResult(newApp: {
  name: string
  package_name?: string
  platform?: string
  icon?: string
  description?: string
  version?: string
  min_version?: string
  version_mode?: KeyAuthVersionMode
  force_update?: boolean
}, expectedScopeOverride?: string): Promise<{
  apps: RegisteredApp[]
  commitVersion: number
  app: RegisteredApp
  alreadyExists: boolean
}> {
  return withRegisteredAppsMutationLock(expectedScopeOverride, async (current, session) => {
    const cleanName = newApp.name.trim()
    const isSameSession = getCurrentSessionIdentity().scopeId === session.scopeId
    const existing = current.find((a) =>
      isCanonicalPrimaryApp(cleanName)
        ? isCanonicalPrimaryAppRow(a)
        : (a?.name || '').toLowerCase() === cleanName.toLowerCase()
    )
    if (existing) {
      const safeCurrent = isSameSession ? current : sanitizeAppsAsPublic(current)
      const safeExisting = isSameSession ? existing : { ...existing, secret: '' }
      return {
        apps: safeCurrent,
        commitVersion: getRegisteredAppsCommitVersion(),
        app: safeExisting,
        alreadyExists: true
      }
    }

    const cleanVersion = (newApp.version || '').trim() || '1.0.0'
    const versionMode: KeyAuthVersionMode =
      newApp.version_mode || (newApp.force_update === false ? 'optional' : 'strict')
    const forceUpdate = newApp.force_update ?? versionMode !== 'optional'
    const cleanMinVersion =
      versionMode === 'strict'
        ? cleanVersion
        : (newApp.min_version || '').trim() || cleanVersion
    if (!isComparableSemVer(cleanVersion) || !isComparableSemVer(cleanMinVersion)) {
      throw new Error('Invalid version format. Use numeric versions such as 1.0.0 or 1.1.1.')
    }
    if (versionMode === 'minimum' && compareSemVer(cleanMinVersion, cleanVersion) > 0) {
      throw new Error('Min allowed version cannot exceed Latest version.')
    }

    const generatedId = cleanName.toLowerCase().replace(/[^a-z0-9]/g, '_') + '_' + Date.now().toString(36).substring(3, 7)
    const appToAdd: RegisteredApp = {
      id: generatedId,
      name: cleanName,
      package_name: (newApp.package_name || '').trim(),
      platform: newApp.platform || 'Android Mobile',
      icon: newApp.icon || '🎮',
      status: 'ACTIVE',
      secret: generateRandomAppSecret(),
      version: cleanVersion,
      min_version: cleanMinVersion,
      version_mode: versionMode,
      force_update: forceUpdate,
      description: (newApp.description || '').trim(),
      created_at: new Date().toISOString()
    }

    const updated = [...current, appToAdd]
    await persistRegisteredAppsOrThrow(updated, session, 'Failed to register application in cloud. Please retry.')
    const sameAfter = getCurrentSessionIdentity().scopeId === session.scopeId
    const safeUpdated = sameAfter ? updated : sanitizeAppsAsPublic(updated)
    return {
      apps: safeUpdated,
      commitVersion: getRegisteredAppsCommitVersion(),
      app: sameAfter ? appToAdd : { ...appToAdd, secret: '' },
      alreadyExists: false
    }
  })
}

export async function deleteRegisteredAppWithResult(
  appIdOrName: string,
  expectedScopeOverride?: string
): Promise<{ apps: RegisteredApp[]; commitVersion: number }> {
  return withRegisteredAppsMutationLock(expectedScopeOverride, async (current, session) => {
    if (isCanonicalPrimaryApp(appIdOrName)) {
      return { apps: current, commitVersion: getRegisteredAppsCommitVersion() }
    }
    const targetApp = findRegisteredAppEntry(current, appIdOrName)
    if (!targetApp || isCanonicalPrimaryAppRow(targetApp)) {
      return { apps: current, commitVersion: getRegisteredAppsCommitVersion() }
    }
    const filtered = current.filter((a) => a !== targetApp)
    await persistRegisteredAppsOrThrow(filtered, session, 'Failed to remove application from cloud registry. Please retry.')
    const safeFiltered = getCurrentSessionIdentity().scopeId === session.scopeId ? filtered : sanitizeAppsAsPublic(filtered)
    return { apps: safeFiltered, commitVersion: getRegisteredAppsCommitVersion() }
  })
}

type RegisteredAppUpdatesShape = Omit<Partial<RegisteredApp>, 'min_version' | 'version_mode' | 'force_update'> & {
  version_mode?: KeyAuthVersionMode | null
  force_update?: boolean | null
  min_version?: string | null
}

export type ExpectedAppVersionSnapshot =
  | {
      version: string
      min_version: string
      version_mode: KeyAuthVersionMode | 'inherit'
      download_url?: string
    }
  | {
      download_url: string
    }

async function updateRegisteredAppInLock(
  session: { token: string; scopeId: string; localUser: string },
  current: RegisteredApp[],
  appIdOrName: string,
  updates: RegisteredAppUpdatesShape,
  skipPolicySync: boolean = false,
  expectedVersionSnapshot?: ExpectedAppVersionSnapshot
): Promise<{
  apps: RegisteredApp[]
  commitVersion: number
  policySyncError?: string
  committedPolicy?: SovereignSecurityPolicy
  failedGlobalBaseline?: PolicyVersionBaseline
  versionConflict?: boolean
}> {
  const targetApp = findRegisteredAppEntry(current, appIdOrName)
  if (!targetApp) {
    throw new Error(`Application "${appIdOrName}" no longer exists in registry. Refreshing list.`)
  }

  if (expectedVersionSnapshot) {
    const checkVersionConflict = 'version' in expectedVersionSnapshot
    let policyForConflict: SovereignSecurityPolicy | undefined
    let versionMismatch = false

    if (checkVersionConflict) {
      const latestPolicyRes = await fetchLatestSecurityPolicyForWrite()
      const isTargetPrimary = isCanonicalPrimaryAppRow(targetApp)
      const hasExplicitTargetPolicy =
        Boolean(targetApp.version_mode) || typeof targetApp.force_update === 'boolean'
      if (!latestPolicyRes.ok && isTargetPrimary && !hasExplicitTargetPolicy) {
        throw new Error(
          latestPolicyRes.error ||
            `Unable to verify latest server Security Policy before updating ${PRIMARY_APP_NAME} version settings.`
        )
      }
      policyForConflict = latestPolicyRes.ok ? latestPolicyRes.policy : getSovereignSecurityPolicy()
      const effTarget = resolveEffectiveAppVersionPolicy(targetApp, policyForConflict)
      const liveMode: KeyAuthVersionMode | 'inherit' =
        isTargetPrimary && !hasExplicitTargetPolicy ? 'inherit' : effTarget.versionMode
      versionMismatch =
        liveMode !== expectedVersionSnapshot.version_mode ||
        effTarget.version !== expectedVersionSnapshot.version ||
        effTarget.minVersion !== expectedVersionSnapshot.min_version
    }

    const downloadUrlMismatch =
      expectedVersionSnapshot.download_url !== undefined &&
      String(targetApp.download_url || '').trim() !== expectedVersionSnapshot.download_url
    if (versionMismatch || downloadUrlMismatch) {
      const safeCurrent =
        getCurrentSessionIdentity().scopeId === session.scopeId ? current : sanitizeAppsAsPublic(current)
      return {
        apps: safeCurrent,
        commitVersion: getRegisteredAppsCommitVersion(),
        ...(policyForConflict ? { committedPolicy: policyForConflict } : {}),
        versionConflict: true
      }
    }
  }

  const clearExplicitPolicy =
    ('version_mode' in updates && !updates.version_mode) ||
    ('force_update' in updates && updates.force_update === null)

  let matchedUpdated: RegisteredApp = targetApp
  const updated = current.map((a) => {
    if (a === targetApp) {
      const merged: RegisteredApp = { ...a, ...updates } as RegisteredApp
      if (clearExplicitPolicy) {
        delete merged.version_mode
        delete merged.force_update
        delete merged.min_version
        matchedUpdated = merged
        return merged
      }

      const touchesPolicyFields =
        'version_mode' in updates ||
        'force_update' in updates ||
        'min_version' in updates ||
        'version' in updates

      // Preserve existing version/policy fields (whether explicit, legacy, or implicit Free Fire inheritance)
      // when only status, download_url, or announcement changes.
      if (!touchesPolicyFields) {
        matchedUpdated = merged
        return merged
      }

      const nextVersion = String(merged.version || '').trim() || '1.0.0'
      const nextMin = String(merged.min_version || '').trim() || nextVersion
      const rawMode = updates.version_mode ?? merged.version_mode
      let nextMode: KeyAuthVersionMode =
        rawMode === 'optional' || rawMode === 'minimum' || rawMode === 'strict'
          ? rawMode
          : merged.force_update
            ? deriveVersionModeFromForce(nextVersion, nextMin, true)
            : 'optional'
      let nextForce = typeof merged.force_update === 'boolean' ? merged.force_update : nextMode !== 'optional'

      if ('version_mode' in updates && updates.version_mode) {
        nextMode = updates.version_mode
        nextForce = updates.version_mode !== 'optional'
      } else if ('force_update' in updates && typeof updates.force_update === 'boolean') {
        nextForce = updates.force_update
        if (!updates.force_update) {
          nextMode = 'optional'
        } else if (nextMode === 'optional') {
          nextMode = deriveVersionModeFromForce(nextVersion, nextMin, true)
        }
      }

      matchedUpdated = {
        ...merged,
        version: nextVersion,
        min_version: nextMin,
        version_mode: nextMode,
        force_update: nextForce
      }
      return matchedUpdated
    }
    return a
  })
  await persistRegisteredAppsOrThrow(updated, session, 'Failed to persist application changes to cloud. Please retry.')
  const commitVersion = getRegisteredAppsCommitVersion()

  const touchedVersion =
    !clearExplicitPolicy &&
    ('version' in updates ||
      'min_version' in updates ||
      'version_mode' in updates ||
      'force_update' in updates)

  let policySyncError: string | undefined
  let committedPolicy: SovereignSecurityPolicy | undefined
  let failedGlobalBaseline: PolicyVersionBaseline | undefined
  if (!skipPolicySync && touchedVersion) {
    const isPrimary = isCanonicalPrimaryAppRow(matchedUpdated)
    if (isPrimary) {
      if (getCurrentSessionIdentity().scopeId !== session.scopeId) {
        policySyncError = 'Session changed before syncing Global Security Policy.'
      } else {
        const latestPolicyRes = await fetchLatestSecurityPolicyForWrite()
        if (!latestPolicyRes.ok) {
          policySyncError = latestPolicyRes.error || 'Failed to read latest Global Security Policy from cloud.'
        } else if (getCurrentSessionIdentity().scopeId !== session.scopeId) {
          policySyncError = 'Session changed before dispatching Global Security Policy mirror.'
        } else {
          failedGlobalBaseline = toPolicyVersionBaseline(latestPolicyRes.policy)
          const syncedPolicy = normalizeSecurityPolicy({
            ...latestPolicyRes.policy,
            apk_latest_version: matchedUpdated.version || '1.0.0',
            apk_min_version: matchedUpdated.min_version || matchedUpdated.version || '1.0.0',
            apk_force_update: Boolean(matchedUpdated.force_update)
          })
          if (supabase) {
            const remoteRes = await setSystemConfigRemote('sovereign_security_policy', syncedPolicy, session.token)
            if (!remoteRes.success) {
              policySyncError = remoteRes.error || 'Failed to sync Global Security Policy in cloud.'
            } else {
              committedPolicy = syncedPolicy
              failedGlobalBaseline = undefined
              notifyCrossTabConfigCommit('POLICY_COMMITTED')
            }
          }
          if (!policySyncError && getCurrentSessionIdentity().scopeId === session.scopeId) {
            let localWriteOk = true
            try {
              localStorage.setItem(SECURITY_POLICY_STORAGE_KEY, JSON.stringify(syncedPolicy))
            } catch {
              if (!supabase) {
                localWriteOk = false
                policySyncError = 'Browser storage full: unable to mirror local security policy.'
              }
            }
            if (localWriteOk) {
              committedPolicy = syncedPolicy
              failedGlobalBaseline = undefined
              if (!supabase) {
                notifyCrossTabConfigCommit('POLICY_COMMITTED')
              }
              securityPolicyCommitVersion += 1
              invalidateSecurityPolicyCache()
              backendReadCache.set(`security_policy:${getSessionScopeKey()}`, {
                value: syncedPolicy,
                expiresAt: Date.now() + 60000
              })
            }
          }
        }
      }
    }
  }

  const safeUpdated =
    getCurrentSessionIdentity().scopeId === session.scopeId ? updated : sanitizeAppsAsPublic(updated)
  return { apps: safeUpdated, commitVersion, policySyncError, committedPolicy, failedGlobalBaseline }
}

export async function retryPrimaryAppPolicyMirror(
  expectedVersionFields: {
    version: string
    min_version: string
    version_mode: KeyAuthVersionMode
    force_update: boolean
  },
  expectedGlobalBaseline?: PolicyVersionBaseline,
  expectedScopeOverride?: string
): Promise<{
  success: boolean
  apps: RegisteredApp[]
  commitVersion: number
  committedPolicy?: SovereignSecurityPolicy
  refreshedGlobalBaseline?: PolicyVersionBaseline
  staleAppChanged?: boolean
  stalePolicyChanged?: boolean
  error?: string
}> {
  return withRegisteredAppsMutationLock(expectedScopeOverride, async (current, session) => {
    const commitVersion = getRegisteredAppsCommitVersion()
    const safeCurrent = () =>
      getCurrentSessionIdentity().scopeId === session.scopeId ? current : sanitizeAppsAsPublic(current)
    const primaryApp = current.find(isCanonicalPrimaryAppRow) || findRegisteredAppEntry(current, PRIMARY_APP_NAME)
    if (!primaryApp) {
      return {
        success: false,
        apps: safeCurrent(),
        commitVersion,
        staleAppChanged: true,
        error: `${PRIMARY_APP_NAME} application entry was not found.`
      }
    }
    const latestPolicyRes = await fetchLatestSecurityPolicyForWrite()
    if (!latestPolicyRes.ok) {
      return {
        success: false,
        apps: safeCurrent(),
        commitVersion,
        error: latestPolicyRes.error
      }
    }
    const currentPolicy = resolveEffectiveAppVersionPolicy(primaryApp, latestPolicyRes.policy)
    const versionsMatch =
      currentPolicy.version === expectedVersionFields.version &&
      currentPolicy.minVersion === expectedVersionFields.min_version &&
      currentPolicy.versionMode === expectedVersionFields.version_mode &&
      Boolean(primaryApp.force_update ?? (currentPolicy.versionMode !== 'optional')) === Boolean(expectedVersionFields.force_update)
    if (!versionsMatch) {
      return {
        success: false,
        apps: safeCurrent(),
        commitVersion,
        committedPolicy: latestPolicyRes.policy,
        staleAppChanged: true,
        error: `${PRIMARY_APP_NAME} version settings changed in another session. Refreshed app state; inspect before saving.`
      }
    }

    const serverBaseline = toPolicyVersionBaseline(latestPolicyRes.policy)
    if (!expectedGlobalBaseline) {
      return {
        success: false,
        apps: safeCurrent(),
        commitVersion,
        committedPolicy: latestPolicyRes.policy,
        refreshedGlobalBaseline: serverBaseline,
        stalePolicyChanged: true,
        error: `Loaded live Global Policy (v${serverBaseline.apk_latest_version || '—'}, min v${serverBaseline.apk_min_version || '—'}, force: ${serverBaseline.apk_force_update ? 'ON' : 'OFF'}). Confirm below to overwrite Global Policy with App v${expectedVersionFields.version}.`
      }
    }
    if (
      serverBaseline.apk_latest_version !== expectedGlobalBaseline.apk_latest_version ||
      serverBaseline.apk_min_version !== expectedGlobalBaseline.apk_min_version ||
      serverBaseline.apk_force_update !== expectedGlobalBaseline.apk_force_update
    ) {
      return {
        success: false,
        apps: safeCurrent(),
        commitVersion,
        committedPolicy: latestPolicyRes.policy,
        refreshedGlobalBaseline: serverBaseline,
        stalePolicyChanged: true,
        error: `Global Security Policy changed in another session (now v${serverBaseline.apk_latest_version || '—'}, min v${serverBaseline.apk_min_version || '—'}, force: ${serverBaseline.apk_force_update ? 'ON' : 'OFF'}). Confirm below to overwrite it with App v${expectedVersionFields.version}, or Cancel.`
      }
    }

    if (getCurrentSessionIdentity().scopeId !== session.scopeId) {
      return {
        success: false,
        apps: safeCurrent(),
        commitVersion,
        error: 'Session changed before dispatching Global Security Policy mirror.'
      }
    }

    const syncedPolicy = normalizeSecurityPolicy({
      ...latestPolicyRes.policy,
      apk_latest_version: expectedVersionFields.version,
      apk_min_version: expectedVersionFields.min_version,
      apk_force_update: expectedVersionFields.force_update
    })

    if (supabase) {
      const remoteRes = await setSystemConfigRemote('sovereign_security_policy', syncedPolicy, session.token)
      if (!remoteRes.success) {
        return {
          success: false,
          apps: safeCurrent(),
          commitVersion,
          error: remoteRes.error || 'Failed to sync Global Security Policy in cloud.'
        }
      }
      notifyCrossTabConfigCommit('POLICY_COMMITTED')
    }

    if (getCurrentSessionIdentity().scopeId === session.scopeId) {
      try {
        localStorage.setItem(SECURITY_POLICY_STORAGE_KEY, JSON.stringify(syncedPolicy))
      } catch {
        if (!supabase) {
          return {
            success: false,
            apps: safeCurrent(),
            commitVersion,
            error: 'Browser storage full: unable to mirror local security policy.'
          }
        }
      }
      if (!supabase) {
        notifyCrossTabConfigCommit('POLICY_COMMITTED')
      }
      securityPolicyCommitVersion += 1
      invalidateSecurityPolicyCache()
      backendReadCache.set(`security_policy:${getSessionScopeKey()}`, {
        value: syncedPolicy,
        expiresAt: Date.now() + 60000
      })
    }

    return {
      success: true,
      apps: safeCurrent(),
      commitVersion,
      committedPolicy: syncedPolicy
    }
  })
}

export async function updateRegisteredAppWithResult(
  appIdOrName: string,
  updates: RegisteredAppUpdatesShape,
  skipPolicySync: boolean = false,
  expectedScopeOverride?: string,
  expectedVersionSnapshot?: ExpectedAppVersionSnapshot
): Promise<{
  apps: RegisteredApp[]
  commitVersion: number
  policySyncError?: string
  committedPolicy?: SovereignSecurityPolicy
  failedGlobalBaseline?: PolicyVersionBaseline
  versionConflict?: boolean
}> {
  return withRegisteredAppsMutationLock(expectedScopeOverride, async (current, session) =>
    updateRegisteredAppInLock(
      session,
      current,
      appIdOrName,
      updates,
      skipPolicySync,
      expectedVersionSnapshot
    )
  )
}

export interface DatabaseHealthReport {
  dbMb: number
  quotaMb: number
  usedPercent: number
  isLive: boolean
  isStale?: boolean
  counts?: {
    licenses: number
    expiredLicenses: number
    activities: number
    sessions: number
    accounts: number
  }
}

const lastKnownDbHealthBySession = new Map<string, DatabaseHealthReport>()

export async function fetchDatabaseStorageHealth(force: boolean = false): Promise<DatabaseHealthReport | null> {
  const client = supabase
  if (!client) return null
  const sessionScope = getSessionScopeKey()
  const cacheKey = `db_health:${sessionScope}`
  const outcome = await coalesceBackendRead<{ report: DatabaseHealthReport | null; fresh: boolean }>(
    cacheKey,
    60000,
    async (canCommit) => {
      try {
        const { data, error } = await client.rpc('rpc_rymon_get_db_health', {
          p_session_token: getStoredSessionToken()
        })
        if (!error && data && data.success) {
          const report: DatabaseHealthReport = {
            dbMb: Number(data.db_mb ?? 0),
            quotaMb: Number(data.quota_mb ?? 500),
            usedPercent: Number(data.used_percent ?? 0),
            isLive: true,
            isStale: false,
            counts: data.counts
              ? {
                  licenses: Number(data.counts.licenses ?? 0),
                  expiredLicenses: Number(data.counts.expired_licenses ?? 0),
                  activities: Number(data.counts.activities ?? 0),
                  sessions: Number(data.counts.sessions ?? 0),
                  accounts: Number(data.counts.accounts ?? 0)
                }
              : undefined
          }
          if (canCommit()) {
            lastKnownDbHealthBySession.set(sessionScope, report)
          }
          return { report, fresh: true }
        }
      } catch {}
      const stale = lastKnownDbHealthBySession.get(sessionScope)
      return {
        report: stale ? { ...stale, isLive: false, isStale: true } : null,
        fresh: false
      }
    },
    force,
    (res) => res.fresh && res.report !== null
  )
  return outcome.report
}




