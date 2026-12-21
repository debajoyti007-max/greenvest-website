// Pure deterministic license calculation, pricing, expiry, and pause-timer helpers.
// Shared between rymonBackend.ts, RymonConnect.tsx, and unit tests so client math
// stays 1:1 with PostgreSQL RPCs.

export const DEFAULT_KEY_PRICES: Record<string, number> = {
  '2 Hours': 20,
  '1 Day': 35,
  '3 Days': 50,
  '7 Days': 100,
  '15 Days': 180,
  '30 Days': 350
}

export interface KeyMathLicenseShape {
  status?: string
  is_paused?: boolean
  paused_at?: string | null
  pause_reason?: string | null
  expires_at?: string | null
  plan_duration?: string
  devices_max?: number
  device_hwid?: string | null
  last_heartbeat?: string | null
  creator_username?: string | null
}

export interface CreatorAccountStatusShape {
  username?: string
  role?: string
  status?: string
  expires_at?: string | null
}

export type CreatorBlockReason = 'deleted' | 'banned' | 'expired' | null

const SYSTEM_EXEMPT_CREATORS = new Set(['rymon', 'system'])

/**
 * Mirrors SQL `fn_rymon_creator_block_reason`: determines whether a license's creator
 * account has been deleted, banned/suspended, or has an expired non-owner subscription.
 */
export function getCreatorAccountBlockReason(
  creatorUsername?: string | null,
  accountsByLowerName?: Map<string, CreatorAccountStatusShape> | null,
  options?: {
    checkDeleted?: boolean
    autoPauseOnExpiry?: boolean
    nowMs?: number
  }
): CreatorBlockReason {
  const creator = String(creatorUsername || '').trim().toLowerCase()
  if (!creator || SYSTEM_EXEMPT_CREATORS.has(creator)) return null
  if (!accountsByLowerName) return null

  const acc = accountsByLowerName.get(creator)
  if (!acc) {
    if (options?.checkDeleted && accountsByLowerName.size > 0 && creator !== 'debajoyti') {
      return 'deleted'
    }
    return null
  }

  if (creator !== 'debajoyti' && String(acc.status || 'ACTIVE').toUpperCase() !== 'ACTIVE') {
    return 'banned'
  }

  const autoPause = options?.autoPauseOnExpiry !== false
  const nowMs = options?.nowMs ?? Date.now()
  if (String(acc.role || '').toLowerCase() !== 'owner' && autoPause && acc.expires_at) {
    const expMs = new Date(acc.expires_at).getTime()
    if (Number.isFinite(expMs) && expMs <= nowMs) {
      return 'expired'
    }
  }

  return null
}

const DAY_MS = 86400000
const HOUR_MS = 3600000
export const KEY_HEARTBEAT_TIMEOUT_MS = 90000 // 90 seconds grace window for mobile heartbeats

/** True when a license row is currently frozen via flag or PAUSED status. */
export function isLicenseEffectivelyPaused(lic?: KeyMathLicenseShape | null): boolean {
  if (!lic) return false
  return Boolean(lic.is_paused || String(lic.status || '').toUpperCase() === 'PAUSED')
}

/**
 * Evaluates whether a license is expired while preserving frozen time on PAUSED keys
 * whose raw expires_at timestamp passed while paused.
 */
export function isLicenseEffectivelyExpired(
  lic?: KeyMathLicenseShape | null,
  nowMs: number = Date.now()
): boolean {
  if (!lic) return false
  const status = String(lic.status || '').toUpperCase()
  if (status === 'EXPIRED') return true
  if (status === 'BANNED' || status === 'WAITING') return false

  if (isLicenseEffectivelyPaused(lic)) {
    if (lic.paused_at && lic.expires_at) {
      const pausedMs = new Date(lic.paused_at).getTime()
      const expMs = new Date(lic.expires_at).getTime()
      if (Number.isFinite(pausedMs) && Number.isFinite(expMs)) {
        return expMs <= pausedMs
      }
    }
    return false
  }

  if (!lic.expires_at) return false
  const expMs = new Date(lic.expires_at).getTime()
  return Number.isFinite(expMs) && expMs <= nowMs
}

/**
 * True when an activated, bound, non-paused, non-expired license sent a heartbeat within
 * KEY_HEARTBEAT_TIMEOUT_MS and its creator account is active and in good standing.
 */
export function isLicenseKeyActivelyPlaying(
  lic?: KeyMathLicenseShape | null,
  nowMs: number = Date.now(),
  accountsByLowerName?: Map<string, CreatorAccountStatusShape> | null,
  creatorOptions?: {
    checkDeleted?: boolean
    autoPauseOnExpiry?: boolean
  }
): boolean {
  if (!lic) return false
  if (String(lic.status || '').toUpperCase() !== 'ACTIVE') return false
  if (isLicenseEffectivelyPaused(lic) || isLicenseEffectivelyExpired(lic, nowMs)) return false
  if (!String(lic.device_hwid || '').trim()) return false
  if (!lic.last_heartbeat) return false
  if (
    accountsByLowerName &&
    getCreatorAccountBlockReason(lic.creator_username, accountsByLowerName, {
      ...creatorOptions,
      nowMs
    }) !== null
  ) {
    return false
  }
  const hbMs = new Date(lic.last_heartbeat).getTime()
  if (!Number.isFinite(hbMs)) return false
  return nowMs - hbMs <= KEY_HEARTBEAT_TIMEOUT_MS
}

/** Plans of 3 days or less (2 Hours, 1 Day, 3 Days) are excluded from bulk time additions. */
export function isShortPlanExcludedFromBulk(planDuration?: string): boolean {
  return computeDurationMsFromPlan(planDuration || '1 Day') <= 3 * DAY_MS
}

function isNonBannedNonExpiredStatus(
  lic: KeyMathLicenseShape | null | undefined,
  allowWaiting: boolean,
  nowMs: number = Date.now()
): boolean {
  if (!lic) return false
  const status = String(lic.status || '').toUpperCase()
  if (status === 'ACTIVE' || status === 'PAUSED') {
    if (!allowWaiting && !lic.expires_at) return false
  } else if (!(allowWaiting && status === 'WAITING')) {
    return false
  }
  return !isLicenseEffectivelyExpired(lic, nowMs)
}

function isWithin365DayExtendCap(
  lic: KeyMathLicenseShape,
  addDays: number,
  nowMs: number
): boolean {
  const safeDays = Math.max(1, Math.floor(Number(addDays) || 1))
  const maxExtendMs = 365 * DAY_MS

  if (!lic.expires_at) {
    const currentPlanMs = computeDurationMsFromPlan(lic.plan_duration || '1 Day')
    return currentPlanMs + safeDays * DAY_MS <= maxExtendMs
  }

  const expMs = new Date(lic.expires_at).getTime()
  if (!Number.isFinite(expMs)) return false

  let baseExpMs: number
  if (isLicenseEffectivelyPaused(lic)) {
    const pausedMs = lic.paused_at ? new Date(lic.paused_at).getTime() : NaN
    const frozenRem = Number.isFinite(pausedMs) ? Math.max(0, expMs - pausedMs) : Math.max(0, expMs - nowMs)
    baseExpMs = nowMs + frozenRem
  } else {
    baseExpMs = Math.max(expMs, nowMs)
  }

  return baseExpMs + safeDays * DAY_MS <= nowMs + maxExtendMs
}

/**
 * Bulk extend targets only activated, non-banned, non-expired keys (ACTIVE or PAUSED with
 * a started timer) on plans strictly longer than 3 days (skips WAITING, 2 Hours, 1 Day, 3 Days).
 */
export function isBulkExtendEligible(
  lic?: KeyMathLicenseShape | null,
  nowMs: number = Date.now()
): boolean {
  if (!isNonBannedNonExpiredStatus(lic, false, nowMs)) return false
  return !isShortPlanExcludedFromBulk(lic?.plan_duration)
}

/** Bulk grant bonus time follows the exact same eligibility rules as bulk extend. */
export function isBulkBonusEligible(
  lic?: KeyMathLicenseShape | null,
  nowMs: number = Date.now()
): boolean {
  return isBulkExtendEligible(lic, nowMs)
}

/**
 * Bulk pause skips unused WAITING keys (only freezes keys with a started clock);
 * bulk resume unfreezes any non-expired PAUSED key (cleanly restoring legacy paused WAITING rows).
 */
export function isBulkPauseEligible(
  lic: KeyMathLicenseShape | null | undefined,
  pauseState: boolean,
  nowMs: number = Date.now()
): boolean {
  if (!lic) return false
  const status = String(lic.status || '').toUpperCase()
  if (status === 'BANNED') return false
  if (isLicenseEffectivelyExpired(lic, nowMs)) return false
  const currentlyPaused = isLicenseEffectivelyPaused(lic)
  if (pauseState) {
    return !currentlyPaused && Boolean(lic.expires_at) && status !== 'WAITING'
  }
  return currentlyPaused
}

/**
 * Checks whether a single key (WAITING, ACTIVE, or PAUSED) fits within the 365-day cap
 * for individual key extension (rpc_rymon_extend_key parity).
 */
export function canExtendKeyByDays(
  lic?: KeyMathLicenseShape | null,
  addDays: number = 1,
  nowMs: number = Date.now()
): boolean {
  if (!lic || !isNonBannedNonExpiredStatus(lic, true, nowMs)) return false
  return isWithin365DayExtendCap(lic, addDays, nowMs)
}

/**
 * Checks whether a key is eligible for bulk extend (ACTIVE/PAUSED with started clock,
 * plan > 3 days) AND fits within the 365-day maximum validity cap (rpc_rymon_bulk_extend_keys parity).
 */
export function canBulkExtendKeyByDays(
  lic?: KeyMathLicenseShape | null,
  addDays: number = 1,
  nowMs: number = Date.now()
): boolean {
  if (!lic || !isBulkExtendEligible(lic, nowMs)) return false
  return isWithin365DayExtendCap(lic, addDays, nowMs)
}

/**
 * Returns remaining milliseconds on an activated license, frozen at paused_at when paused.
 * Returns null when the license has not started (expires_at missing/invalid).
 */
export function getEffectiveRemainingMs(
  lic?: KeyMathLicenseShape | null,
  nowMs: number = Date.now()
): number | null {
  if (!lic?.expires_at) return null
  const expMs = new Date(lic.expires_at).getTime()
  if (!Number.isFinite(expMs)) return null

  if (isLicenseEffectivelyPaused(lic)) {
    const pausedMs = lic.paused_at ? new Date(lic.paused_at).getTime() : NaN
    const anchorMs = Number.isFinite(pausedMs) ? pausedMs : nowMs
    return Math.max(0, expMs - anchorMs)
  }

  return Math.max(0, expMs - nowMs)
}

/** Unit-aware cumulative plan duration formatter matching fn_rymon_add_plan_days. */
export function addPlanDaysLabel(planDuration: string = '1 Day', addDays: number = 1): string {
  const plan = String(planDuration || '1 Day')
  const safeAddDays = Math.max(1, Math.floor(Number(addDays) || 1))
  const match = plan.match(/(\d+)/)
  const parsedNum = match ? parseInt(match[1], 10) : NaN
  const lower = plan.toLowerCase()

  if (lower.includes('hour')) {
    const currHours = Number.isFinite(parsedNum) ? parsedNum : 2
    const nextHours = currHours + safeAddDays * 24
    return `${nextHours} Hours`
  }
  if (lower.includes('month')) {
    const currMonths = Number.isFinite(parsedNum) ? parsedNum : 1
    return `${currMonths * 30 + safeAddDays} Days`
  }
  if (lower.includes('year')) {
    const currYears = Number.isFinite(parsedNum) ? parsedNum : 1
    return `${currYears * 365 + safeAddDays} Days`
  }

  const currDays = Number.isFinite(parsedNum) ? parsedNum : 1
  const totalDays = currDays + safeAddDays
  return `${totalDays} ${totalDays === 1 ? 'Day' : 'Days'}`
}

/** Parses duration milliseconds from any plan label (supports extended multi-day/hour plans). */
export function computeDurationMsFromPlan(planDuration: string = '1 Day'): number {
  const lower = String(planDuration || '1 Day').toLowerCase()
  const match = lower.match(/(\d+)/)
  const parsedNum = match ? parseInt(match[1], 10) : NaN

  if (lower.includes('hour')) {
    return (Number.isFinite(parsedNum) && parsedNum > 0 ? parsedNum : 2) * HOUR_MS
  }
  if (lower.includes('month')) {
    return (Number.isFinite(parsedNum) && parsedNum > 0 ? parsedNum : 1) * 30 * DAY_MS
  }
  if (lower.includes('year')) {
    return (Number.isFinite(parsedNum) && parsedNum > 0 ? parsedNum : 1) * 365 * DAY_MS
  }
  return (Number.isFinite(parsedNum) && parsedNum > 0 ? parsedNum : 1) * DAY_MS
}

/** Strips non-alphanumeric ASCII chars before uppercasing (matching SQL REGEXP_REPLACE) and falls back to 'RYMON'. */
export function sanitizeLicensePrefix(rawPrefix?: string): string {
  const clean = String(rawPrefix || '')
    .trim()
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase()
  return clean || 'RYMON'
}

/** Computes key extension cost matching SQL fn_rymon_get_key_unit_cost + devices_max. */
export function computeExtensionCost(params: {
  days: number
  username?: string
  role?: string
  devicesMax?: number
  priceMap?: Record<string, number>
}): number {
  const { days, username, role, devicesMax = 1, priceMap } = params
  const cleanUser = String(username || '').trim().toLowerCase()
  const cleanRole = String(role || '').trim().toLowerCase()

  if (cleanRole === 'owner' || cleanUser === 'debajoyti' || cleanUser === 'ryzen') {
    return 0
  }
  if (!cleanUser && !cleanRole) {
    return 0
  }

  const map = priceMap || DEFAULT_KEY_PRICES
  const safeDays = Math.max(1, Math.floor(Number(days) || 1))
  const devMult = Math.max(1, Math.floor(Number(devicesMax) || 1))

  let unit: number
  if (safeDays === 1) unit = map['1 Day'] ?? DEFAULT_KEY_PRICES['1 Day']
  else if (safeDays === 3) unit = map['3 Days'] ?? DEFAULT_KEY_PRICES['3 Days']
  else if (safeDays === 7) unit = map['7 Days'] ?? DEFAULT_KEY_PRICES['7 Days']
  else if (safeDays === 15) unit = map['15 Days'] ?? DEFAULT_KEY_PRICES['15 Days']
  else if (safeDays === 30) unit = map['30 Days'] ?? DEFAULT_KEY_PRICES['30 Days']
  else {
    const dailyRate = map['1 Day'] ?? DEFAULT_KEY_PRICES['1 Day']
    unit = Math.round(dailyRate * safeDays)
  }

  return Math.max(0, unit * devMult)
}

export type KeyAuthVersionMode = 'optional' | 'minimum' | 'strict'

export interface KeyAuthAppVersionFields {
  id?: string
  name?: string
  version?: string
  min_version?: string
  version_mode?: KeyAuthVersionMode | string
  force_update?: boolean
}

export interface KeyAuthFallbackPolicyFields {
  apk_latest_version?: string
  apk_min_version?: string
  apk_force_update?: boolean
}

function splitSemVerParts(raw: string): [string, string] {
  const trimmed = String(raw || '').trim().replace(/^v/i, '')
  const plusIdx = trimmed.indexOf('+')
  const beforeBuild = plusIdx === -1 ? trimmed : trimmed.slice(0, plusIdx)
  const buildMeta = plusIdx === -1 ? '' : trimmed.slice(plusIdx + 1)
  if (plusIdx !== -1 && (!buildMeta || !buildMeta.split('.').every((p) => /^[0-9A-Za-z-]+$/.test(p)))) {
    return ['', '']
  }
  const dashIdx = beforeBuild.indexOf('-')
  if (dashIdx === -1) return [beforeBuild, '']
  const pre = beforeBuild.slice(dashIdx + 1)
  if (!pre || !pre.split('.').every((p) => /^[0-9A-Za-z-]+$/.test(p))) {
    return ['', '']
  }
  return [beforeBuild.slice(0, dashIdx), pre]
}

function compareDigitStr(aRaw: string, bRaw: string): number {
  const a = String(aRaw || '').replace(/^0+(?=\d)/, '') || '0'
  const b = String(bRaw || '').replace(/^0+(?=\d)/, '') || '0'
  if (a.length !== b.length) return a.length < b.length ? -1 : 1
  if (a === b) return 0
  return a < b ? -1 : 1
}

/** True when `raw` has a valid SemVer core + optional well-formed pre-release/build suffix. */
export function isComparableSemVer(raw: string): boolean {
  const [core] = splitSemVerParts(raw)
  return /^\d+(?:\.\d+)*$/.test(core)
}

/** SemVer comparison (-1 if a < b, 0 if equal/incomparable, 1 if a > b). */
export function compareSemVer(aRaw: string, bRaw: string): number {
  const [aCore, aPre] = splitSemVerParts(aRaw)
  const [bCore, bPre] = splitSemVerParts(bRaw)
  if (!/^\d+(?:\.\d+)*$/.test(aCore) || !/^\d+(?:\.\d+)*$/.test(bCore)) return 0
  if (aCore === bCore && aPre === bPre) return 0

  const aParts = aCore.split('.')
  const bParts = bCore.split('.')
  const len = Math.max(aParts.length, bParts.length)
  for (let i = 0; i < len; i++) {
    const aSeg = (aParts[i] || '0').match(/^\d+/)?.[0] || '0'
    const bSeg = (bParts[i] || '0').match(/^\d+/)?.[0] || '0'
    const diff = compareDigitStr(aSeg, bSeg)
    if (diff !== 0) return diff
  }

  if (!aPre && !bPre) return 0
  if (aPre && !bPre) return -1
  if (!aPre && bPre) return 1

  const ap = aPre.split('.')
  const bp = bPre.split('.')
  const pLen = Math.max(ap.length, bp.length)
  for (let i = 0; i < pLen; i++) {
    const x = ap[i]
    const y = bp[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xNum = /^\d+$/.test(x)
    const yNum = /^\d+$/.test(y)
    if (xNum && yNum) {
      const diff = compareDigitStr(x, y)
      if (diff !== 0) return diff
    } else if (xNum !== yNum) {
      return xNum ? -1 : 1
    } else if (x !== y) {
      return x < y ? -1 : 1
    }
  }
  return 0
}

function decrementDigitStr(raw: string): string {
  const digits = String(raw || '').replace(/^0+(?=\d)/, '') || '0'
  if (digits === '0') return '0'
  const out = digits.split('')
  for (let i = out.length - 1; i >= 0; i--) {
    const d = Number(out[i])
    if (d > 0) {
      out[i] = String(d - 1)
      break
    }
    out[i] = '9'
  }
  return out.join('').replace(/^0+(?=\d)/, '') || '0'
}

/**
 * Computes a deterministic comparable SemVer strictly below `enforcedRaw`
 * for testing update rejections, or returns `null` if no lower comparable version exists.
 */
export function computeOlderSemVerSample(enforcedRaw: string): string | null {
  const [core] = splitSemVerParts(enforcedRaw)
  if (!/^\d+(?:\.\d+)*$/.test(core)) return null
  const parts = core.split('.').map((p) => p.replace(/^0+(?=\d)/, '') || '0')
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i] !== '0') {
      const next = [...parts]
      next[i] = decrementDigitStr(next[i])
      for (let j = i + 1; j < next.length; j++) {
        next[j] = '9'
      }
      if (i === 0 && next.length >= 2 && next[next.length - 1] === '9') {
        next[next.length - 1] = '0'
      }
      const candidate = next.join('.')
      if (isComparableSemVer(candidate) && compareSemVer(candidate, enforcedRaw) < 0) {
        return candidate
      }
    }
  }
  const zeroCorePre = `${parts.join('.')}-0`
  if (isComparableSemVer(zeroCorePre) && compareSemVer(zeroCorePre, enforcedRaw) < 0) {
    return zeroCorePre
  }
  return null
}

/** Derives KeyAuth version_mode ('optional' | 'minimum' | 'strict') from version bounds + force flag. */
export function deriveVersionModeFromForce(
  version: string,
  minVersion: string,
  forceUpdate: boolean
): KeyAuthVersionMode {
  if (!forceUpdate) return 'optional'
  return minVersion &&
    isComparableSemVer(minVersion) &&
    isComparableSemVer(version) &&
    compareSemVer(minVersion, version) < 0
    ? 'minimum'
    : 'strict'
}

/**
 * Resolves effective KeyAuth version mode, target version, and minimum allowed version
 * matching Cloudflare Edge Gateway resolveAppVersionInfo() 1:1.
 */
export function resolveEffectiveAppVersionPolicy(
  app?: KeyAuthAppVersionFields | null,
  policy?: KeyAuthFallbackPolicyFields | null
): {
  version: string
  minVersion: string
  enforcedVersion: string
  versionMode: KeyAuthVersionMode
  forceUpdate: boolean
} {
  const isPrimaryApk = isCanonicalPrimaryAppRow(app)
  const policyLatest = String(policy?.apk_latest_version || '').trim()
  const policyMin = String(policy?.apk_min_version || '').trim()
  const appVersion = String(app?.version || '').trim() || '1.0.0'
  const appMin = String(app?.min_version || '').trim()
  const rawMode = String(app?.version_mode || '').trim().toLowerCase()
  const hasExplicitMode = rawMode === 'optional' || rawMode === 'minimum' || rawMode === 'strict'
  const hasExplicitForce = typeof app?.force_update === 'boolean'

  const hasExplicitConfig = hasExplicitMode || hasExplicitForce
  const version = !hasExplicitConfig && isPrimaryApk && policyLatest ? policyLatest : appVersion
  const minVersion = (hasExplicitConfig ? appMin : (isPrimaryApk && policyMin ? policyMin : appMin)) || version

  let versionMode: KeyAuthVersionMode = 'optional'
  let forceUpdate = false
  let enforcedVersion = version

  if (hasExplicitMode) {
    versionMode = rawMode as KeyAuthVersionMode
    forceUpdate = rawMode !== 'optional'
    if (rawMode === 'minimum') {
      enforcedVersion = minVersion
    }
  } else if (hasExplicitForce) {
    forceUpdate = Boolean(app?.force_update)
    versionMode = deriveVersionModeFromForce(version, minVersion, forceUpdate)
    if (versionMode === 'minimum') {
      enforcedVersion = minVersion
    }
  } else {
    // Isolate non-primary KeyAuth apps so global primary policy does not force-update them.
    // When primary app inherits global Security Policy with apk_min_version < apk_latest_version, honor minimum mode.
    forceUpdate = isPrimaryApk ? Boolean(policy?.apk_force_update) : false
    versionMode = deriveVersionModeFromForce(version, minVersion, forceUpdate)
    enforcedVersion = versionMode === 'minimum' ? minVersion : version
  }

  return {
    version,
    minVersion,
    enforcedVersion,
    versionMode,
    forceUpdate
  }
}

export interface RymonPermissionsMathShape {
  dashboard?: boolean
  generate_key?: boolean
  license_keys?: boolean
  telegram_bot?: boolean
  account_settings?: boolean
  security?: boolean
  allow_custom_apps?: boolean
  allowed_apps?: string[]
  allow_primary_app?: boolean
  app_access_explicit?: boolean
  allow_trial_keys?: boolean | null
  allow_multi_device?: boolean | null
  max_devices_override?: number | null
  max_bulk_override?: number | null
}

export interface RymonAccountMathShape {
  username?: string
  role?: string
  permissions?: RymonPermissionsMathShape | null
}

export interface RymonAppAccessMetaShape {
  id?: string
  name?: string
  status?: string
  icon?: string
}

export interface RymonRolePolicyMathShape {
  allow_admin_custom_apps?: boolean
  allow_reseller_custom_apps?: boolean
  allow_admin_trial_keys?: boolean
  allow_reseller_trial_keys?: boolean
  admin_single_device_only?: boolean
  reseller_max_devices_limit?: number
  reseller_max_bulk_limit?: number
}

export const PRIMARY_APP_ID = 'external_kernal_qr5v'
export const PRIMARY_APP_NAME = 'external kernal'

/** Matches only the canonical primary app (external kernal / external_kernal_qr5v). */
export function isCanonicalPrimaryApp(appName?: string | null): boolean {
  const lower = String(appName || '').trim().toLowerCase()
  return lower === PRIMARY_APP_NAME || lower === PRIMARY_APP_ID
}

/** Matches canonical primary app whether passed a RegisteredApp-like object or name/id string. */
export function isCanonicalPrimaryAppRow(
  app?: { id?: string | null; name?: string | null } | string | null
): boolean {
  if (!app) return false
  if (typeof app === 'string') return isCanonicalPrimaryApp(app)
  return isCanonicalPrimaryApp(app.id) || isCanonicalPrimaryApp(app.name)
}

/** Looks up a registered app by exact normalized ID first (with primary app alias), then by name. */
export function findRegisteredAppEntry<T extends RymonAppAccessMetaShape>(
  apps?: T[] | null,
  appIdOrName?: string | null
): T | undefined {
  const target = String(appIdOrName || '').trim().toLowerCase()
  if (!target || !Array.isArray(apps)) return undefined
  const byId = apps.find((a) => a && String(a.id || '').trim().toLowerCase() === target)
  if (byId) return byId
  if (isCanonicalPrimaryApp(target)) {
    const byPrimaryAlias = apps.find((a) => a && isCanonicalPrimaryAppRow(a))
    if (byPrimaryAlias) return byPrimaryAlias
  }
  return apps.find((a) => a && String(a.name || '').trim().toLowerCase() === target)
}

function isAppListedInAllowList(
  allowedApps: string[],
  targetAppName: string,
  registeredApps?: RymonAppAccessMetaShape[]
): boolean {
  const cleanTarget = String(targetAppName || '').trim().toLowerCase()
  if (!cleanTarget) return false
  const matchedApp = findRegisteredAppEntry(registeredApps, targetAppName)
  const targetNames = new Set<string>([cleanTarget])
  if (matchedApp?.name) targetNames.add(String(matchedApp.name).trim().toLowerCase())
  if (matchedApp?.id) targetNames.add(String(matchedApp.id).trim().toLowerCase())

  return allowedApps.some((entry) => {
    const cleanEntry = String(entry || '').trim().toLowerCase()
    if (!cleanEntry) return false
    if (targetNames.has(cleanEntry)) return true
    const entryApp = findRegisteredAppEntry(registeredApps, entry)
    return Boolean(
      entryApp &&
        ((entryApp.name && targetNames.has(String(entryApp.name).trim().toLowerCase())) ||
          (entryApp.id && targetNames.has(String(entryApp.id).trim().toLowerCase())))
    )
  })
}

/**
 * Checks whether a staff account is authorized to generate keys for targetApp.
 * Supports revoking the primary app (allow_primary_app: false), explicit per-app
 * checklists (app_access_explicit), and legacy pre-migration defaults.
 */
export function isUserAllowedForApp(
  user?: RymonAccountMathShape | null,
  targetApp?: string | null,
  policy?: RymonRolePolicyMathShape | null,
  registeredApps?: RymonAppAccessMetaShape[]
): boolean {
  if (!user) return false
  const cleanUser = String(user.username || '').trim().toLowerCase()
  const role = String(user.role || '').trim().toLowerCase()
  if (cleanUser === 'debajoyti') return true

  const perms = user.permissions || {}
  const allowedList = Array.isArray(perms.allowed_apps) ? perms.allowed_apps : []
  const cleanTarget = String(targetApp || PRIMARY_APP_NAME).trim() || PRIMARY_APP_NAME

  if (isCanonicalPrimaryApp(cleanTarget)) {
    if (typeof perms.allow_primary_app === 'boolean') return perms.allow_primary_app
    if (perms.app_access_explicit === true) {
      return isAppListedInAllowList(allowedList, PRIMARY_APP_NAME, registeredApps)
    }
    return true
  }

  // Non-owners cannot target unregistered or disabled apps when registeredApps is loaded.
  if (Array.isArray(registeredApps) && registeredApps.length > 0) {
    const appRec = findRegisteredAppEntry(registeredApps, cleanTarget)
    if (!appRec) return false
    const st = String(appRec.status || 'ACTIVE').toUpperCase()
    if (st === 'INACTIVE' || st === 'MAINTENANCE') return false
  }

  if (isAppListedInAllowList(allowedList, cleanTarget, registeredApps)) {
    return true
  }
  if (perms.allow_custom_apps === true) {
    return true
  }
  if (perms.app_access_explicit === true) {
    return false
  }
  if (role === 'admin') {
    return policy?.allow_admin_custom_apps !== false
  }
  if (role === 'reseller') {
    return policy?.allow_reseller_custom_apps === true
  }
  return false
}

/** Returns ordered list of registered apps an account is permitted to generate keys for. */
export function getPermittedAppsForUser<T extends RymonAppAccessMetaShape>(
  user?: RymonAccountMathShape | null,
  registeredApps?: T[],
  policy?: RymonRolePolicyMathShape | null
): T[] {
  const source = Array.isArray(registeredApps) && registeredApps.length > 0
    ? registeredApps
    : ([{ id: PRIMARY_APP_ID, name: PRIMARY_APP_NAME, status: 'ACTIVE', icon: '🎮' }] as T[])

  const seen = new Set<string>()
  const result: T[] = []
  const hasPrimaryInList = source.some((a) => isCanonicalPrimaryApp(a?.name) || isCanonicalPrimaryApp(a?.id))
  const listWithPrimary = hasPrimaryInList
    ? source
    : ([{ id: PRIMARY_APP_ID, name: PRIMARY_APP_NAME, status: 'ACTIVE', icon: '🎮' } as T, ...source])

  for (const app of listWithPrimary) {
    const cleanName = String(app?.name || '').trim()
    if (!cleanName) continue
    const key = cleanName.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    if (isUserAllowedForApp(user, cleanName, policy, listWithPrimary)) {
      result.push(app)
    }
  }
  return result
}

/** Produces an accurate summary badge matching the account's actual effective app permissions. */
export function formatUserAppAccessBadge(
  user?: RymonAccountMathShape | null,
  registeredApps?: RymonAppAccessMetaShape[],
  policy?: RymonRolePolicyMathShape | null
): { label: string; tone: 'cyan' | 'emerald' | 'amber' | 'red'; hasAny: boolean; allowPrimaryApp: boolean } {
  const perms = user?.permissions || {}
  const allowPrimary = isUserAllowedForApp(user, PRIMARY_APP_NAME, policy, undefined)
  const customApps = (Array.isArray(registeredApps) ? registeredApps : []).filter(
    (a) => a?.name && !isCanonicalPrimaryApp(a.name) && !isCanonicalPrimaryApp(a.id)
  )
  const allowedExplicit = Array.isArray(perms.allowed_apps)
    ? perms.allowed_apps.filter((n) => n && !isCanonicalPrimaryApp(n))
    : []

  const wildcardViaUser = perms.allow_custom_apps === true
  const roleCustomEnabled =
    perms.app_access_explicit !== true &&
    ((String(user?.role || '').toLowerCase() === 'admin' && policy?.allow_admin_custom_apps !== false) ||
      (String(user?.role || '').toLowerCase() === 'reseller' && policy?.allow_reseller_custom_apps === true))

  const permittedCustomNames = customApps
    .map((a) => String(a.name || '').trim())
    .filter((name) => isUserAllowedForApp(user, name, policy, registeredApps))

  const customCount = wildcardViaUser || roleCustomEnabled
    ? Math.max(permittedCustomNames.length, customApps.length)
    : Math.max(permittedCustomNames.length, allowedExplicit.length)

  if (wildcardViaUser) {
    return {
      label: allowPrimary ? '✨ All Apps' : '✨ Custom Only',
      tone: 'cyan',
      hasAny: true,
      allowPrimaryApp: allowPrimary
    }
  }

  if (customCount > 0) {
    const firstCustom = permittedCustomNames[0] || allowedExplicit[0] || 'Custom'
    const prefix = roleCustomEnabled ? '🌐 Role' : allowPrimary ? '🛡️' : '🎯'
    const label = allowPrimary
      ? `${prefix} Primary + ${firstCustom}${customCount > 1 ? ` (+${customCount - 1})` : ''}`
      : `${prefix} ${firstCustom}${customCount > 1 ? ` (${customCount})` : ' Only'}`
    return { label, tone: 'emerald', hasAny: true, allowPrimaryApp: allowPrimary }
  }

  if (roleCustomEnabled) {
    return {
      label: allowPrimary ? '🌐 Role All + Primary' : '🌐 Role Custom Only',
      tone: 'cyan',
      hasAny: true,
      allowPrimaryApp: allowPrimary
    }
  }

  if (allowPrimary) {
    return { label: `🎮 ${PRIMARY_APP_NAME} Only`, tone: 'amber', hasAny: true, allowPrimaryApp: true }
  }

  return { label: '🚫 No Apps', tone: 'red', hasAny: false, allowPrimaryApp: false }
}

/** Resolves effective per-user generation, trial, device, and batch caps matching SQL 1:1. */
export function resolveUserLimits(
  user?: RymonAccountMathShape | null,
  policy?: RymonRolePolicyMathShape | null
): {
  canGenerateKeys: boolean
  allowTrialKeys: boolean
  maxDevices: number
  maxBulk: number
} {
  const cleanUser = String(user?.username || '').trim().toLowerCase()
  const role = String(user?.role || '').trim().toLowerCase()
  if (cleanUser === 'debajoyti') {
    return { canGenerateKeys: true, allowTrialKeys: true, maxDevices: 300, maxBulk: 50 }
  }

  const isOwnerRole = role === 'owner' || cleanUser === 'ryzen'
  const perms = user?.permissions || {}
  const canGenerateKeys = perms.generate_key !== false

  let allowTrialKeys = false
  if (typeof perms.allow_trial_keys === 'boolean') {
    allowTrialKeys = perms.allow_trial_keys
  } else if (isOwnerRole) {
    allowTrialKeys = true
  } else if (role === 'admin') {
    allowTrialKeys = policy?.allow_admin_trial_keys !== false
  } else if (role === 'reseller') {
    allowTrialKeys = Boolean(policy?.allow_reseller_trial_keys)
  }

  let maxDevices = isOwnerRole
    ? 300
    : role === 'admin'
    ? (policy?.admin_single_device_only ? 1 : 300)
    : Math.max(1, Number(policy?.reseller_max_devices_limit ?? 1))
  const devOverride = Number(perms.max_devices_override)
  if (Number.isFinite(devOverride) && devOverride >= 1) {
    maxDevices = Math.min(300, Math.floor(devOverride))
  } else if (perms.allow_multi_device === false) {
    maxDevices = 1
  } else if (perms.allow_multi_device === true && maxDevices < 2) {
    maxDevices = 2
  }

  let maxBulk = isOwnerRole
    ? 50
    : role === 'reseller'
    ? Math.max(1, Math.min(50, Number(policy?.reseller_max_bulk_limit ?? 10)))
    : 50
  const bulkOverride = Number(perms.max_bulk_override)
  if (Number.isFinite(bulkOverride) && bulkOverride >= 1) {
    maxBulk = Math.max(1, Math.min(50, Math.floor(bulkOverride)))
  }

  return { canGenerateKeys, allowTrialKeys, maxDevices, maxBulk }
}

/**
 * Resolves effective key price map supporting global defaults, per-app rates, generic per-user rates,
 * and exact user::app overrides matching SQL fn_rymon_get_key_unit_cost 1:1.
 */
export function resolveEffectivePriceMap(params: {
  globalPrices?: Record<string, number> | null
  appPricesMap?: Record<string, Record<string, number>> | null
  userCustomPrices?: Record<string, Record<string, number>> | null
  username?: string
  game?: string
}): Record<string, number> {
  const base: Record<string, number> = { ...DEFAULT_KEY_PRICES, ...(params.globalPrices || {}) }
  const findMapCI = (
    container?: Record<string, Record<string, number>> | null,
    lookupKey?: string
  ): Record<string, number> | undefined => {
    if (!container || !lookupKey) return undefined
    const target = lookupKey.trim().toLowerCase()
    const matched = Object.keys(container).find((k) => k.trim().toLowerCase() === target)
    return matched ? container[matched] : undefined
  }

  const cleanGame = String(params.game || '').trim()
  const canonicalGame = !cleanGame || isCanonicalPrimaryApp(cleanGame) ? PRIMARY_APP_NAME : cleanGame.toLowerCase()
  const isPrimary = canonicalGame === PRIMARY_APP_NAME

  const appOverride = findMapCI(params.appPricesMap, canonicalGame)
  const cleanUser = String(params.username || '').trim().toLowerCase()
  const userGenericOverride = cleanUser ? findMapCI(params.userCustomPrices, cleanUser) : undefined
  const userAppOverride = cleanUser ? findMapCI(params.userCustomPrices, `${cleanUser}::${canonicalGame}`) : undefined

  if (isPrimary) {
    return {
      ...base,
      ...(appOverride || {}),
      ...(userGenericOverride || {}),
      ...(userAppOverride || {})
    }
  }

  if (appOverride) {
    return {
      ...base,
      ...appOverride,
      ...(userAppOverride || {})
    }
  }

  return {
    ...base,
    ...(userGenericOverride || {}),
    ...(userAppOverride || {})
  }
}
