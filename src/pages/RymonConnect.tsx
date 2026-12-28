import React, {
  Component,
  Suspense,
  lazy,
  memo,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import '../styles/rymon-responsive.css'
import { supabase } from '../lib/supabase'
import {
  type RymonAccount,
  type RymonLicense,
  type RymonActivity,
  loginWithCredentials,
  verifyLicenseKey,
  fetchAllLicensesResult,
  fetchAllAccounts,
  fetchAllActivities,
  generateLicenseKeyBackend,
  topUpUserBalanceBackend,
  resetHwidBackend,
  deleteLicenseWithResult,
  deleteAccountBackend,
  bulkDeleteKeysWithResult,
  bulkBanKeysWithResult,
  toggleBanStatusBackend,
  extendLicenseBackend,
  selfServiceResetKeyHwidBackend,
  SOVEREIGN_CONNECT_CONFIG,
  type RymonReferral,
  fetchReferralCodes,
  createReferralCode,
  deleteReferralCode,
  registerWithReferral,
  renewUserSubscriptionBackend,
  updateUserPermissionsBackend,
  togglePauseLicenseBackend,
  bulkTogglePauseAllKeysBackend,
  grantBonusTimeToKeyBackend,
  bulkGrantBonusTimeBackend,
  bulkResetAllHwidBackend,
  bulkExtendAllKeysBackend,
  DEFAULT_KEY_PRICES,
  getGlobalPriceMap,
  saveGlobalPriceMapWithSync,
  getAllAppPriceMaps,
  getAppPriceMap,
  saveAppPriceMapWithSync,
  clearAppPriceMapWithSync,
  getAllUserCustomPriceMaps,
  getUserCustomPriceMap,
  saveUserCustomPriceMap,
  clearUserCustomPriceMap,
  getEffectivePriceMap,
  syncPricingFromSupabase,
  calculateExtensionCost,
  isLicenseEffectivelyPaused,
  isLicenseEffectivelyExpired,
  isBulkBonusEligible,
  isBulkPauseEligible,
  canBulkExtendKeyByDays,
  getEffectiveRemainingMs,
  isLicenseKeyActivelyPlaying,
  type SovereignSecurityPolicy,
  type PolicyVersionBaseline,
  getSovereignSecurityPolicy,
  getSecurityPolicyCommitVersion,
  saveSovereignSecurityPolicy,
  syncSecurityPolicyFromSupabase,
  resetUserPasswordBackend,
  type KeyAuthVersionMode,
  type RymonPermissionsMathShape,
  isComparableSemVer,
  compareSemVer,
  computeOlderSemVerSample,
  resolveEffectiveAppVersionPolicy,
  PRIMARY_APP_NAME,
  isCanonicalPrimaryApp,
  isCanonicalPrimaryAppRow,
  findRegisteredAppEntry,
  isUserAllowedForApp,
  getPermittedAppsForUser,
  formatUserAppAccessBadge,
  resolveUserLimits,
  type RegisteredApp,
  KEY_HEARTBEAT_TIMEOUT_MS,
  getCreatorAccountBlockReason,
  type CreatorAccountStatusShape,
  getLocalRegisteredApps,
  fetchRegisteredApps,
  subscribeRegistryCrossTabCommits,
  getRegisteredAppsCommitVersion,
  addRegisteredAppWithResult,
  type ExpectedAppVersionSnapshot,
  updateRegisteredAppWithResult,
  retryPrimaryAppPolicyMirror,
  deleteRegisteredAppWithResult,
  preflightLegacyRpcVersionGate,
  getAppSecret,
  saveStoredAccounts,
  getStoredSessionToken,
  getCurrentSessionScopeId,
  logoutBackend,
  fetchDatabaseStorageHealth,
  type DatabaseHealthReport,
} from '../lib/rymonBackend'
import RymonAnimatedLogo from '../components/RymonAnimatedLogo'
import CyberCoreCanvas from '../components/CyberCoreCanvas'
import ThemePopupSwitcher from '../components/ThemePopupSwitcher'
import RymonSelect from '../components/RymonSelect'
import {
  AnimatedCounter,
  AudioWaveformBars,
  SpotlightTracker
} from '../components/HolographicHud'
import {
  clearAllIslandActivities,
  emitIslandKeyMint,
  emitIslandPolicyAlert,
  emitIslandToast,
  endIslandProgress,
  startIslandProgress,
  type IslandTone,
} from '../lib/rymonIslandBus'
import {
  buildCompactAiContext,
  normalizeRole,
  type AiActionProposal,
} from '../lib/rymonAiAssistant'

const RymonDynamicIsland = lazy(() => import('../components/RymonDynamicIsland'))
const RymonAiAssistant = lazy(() => import('../components/RymonAiAssistant'))

class IslandErrorBoundary extends Component<
  { children: ReactNode; onError?: () => void },
  { failed: boolean }
> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch() {
    this.props.onError?.()
  }

  render() {
    return this.state.failed ? null : this.props.children
  }
}

type TabType =
  | 'overview'
  | 'license'
  | 'generate'
  | 'keys'
  | 'users'
  | 'connect-api'
  | 'apps'
  | 'referrals'
  | 'add-balance'
  | 'delete'
  | 'extend'
  | 'advance'

const DEFAULT_ANON_STREAMER: RymonAccount = {
  id: 'usr-streamer',
  username: 'License Holder',
  email: 'portal@greenvest.shop',
  role: 'streamer',
  balance: 0,
  uplink: 'debajoyti',
  status: 'ACTIVE'
}

// ── Minimal Vector Icons (Zero-Dependency SVG) ──────────────────────
interface IconProps {
  size?: number
  color?: string
}

const IconMenu = ({ size = 20, color }: IconProps = {}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color || "currentColor"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <line x1="3" y1="12" x2="21" y2="12" />
    <line x1="3" y1="6" x2="21" y2="6" />
    <line x1="3" y1="18" x2="21" y2="18" />
  </svg>
)

const IconClose = ({ size = 20, color }: IconProps = {}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color || "currentColor"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <line x1="18" y1="6" x2="6" y2="18" />
    <line x1="6" y1="6" x2="18" y2="18" />
  </svg>
)

const IconOverview = ({ size = 18, color }: IconProps = {}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color || "currentColor"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="3" width="7" height="7" rx="1" />
    <rect x="14" y="3" width="7" height="7" rx="1" />
    <rect x="14" y="14" width="7" height="7" rx="1" />
    <rect x="3" y="14" width="7" height="7" rx="1" />
  </svg>
)

const IconKey = ({ size = 18, color }: IconProps = {}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color || "currentColor"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M21 2l-2 2m-1.5 1.5L16 7l-2 2-2-2-4 4 2 2-6 6a2.828 2.828 0 1 1-4-4l6-6 2 2 4-4-2-2 1.5-1.5L19 4l2-2z" />
  </svg>
)

const IconPlus = ({ size = 18, color }: IconProps = {}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color || "currentColor"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <line x1="12" y1="5" x2="12" y2="19" />
    <line x1="5" y1="12" x2="19" y2="12" />
  </svg>
)

const IconUsers = ({ size = 18, color }: IconProps = {}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color || "currentColor"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
    <circle cx="9" cy="7" r="4" />
    <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
    <path d="M16 3.13a4 4 0 0 1 0 7.75" />
  </svg>
)

const IconWallet = ({ size = 16, color }: IconProps = {}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color || "currentColor"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="2" y="4" width="20" height="16" rx="2" />
    <line x1="2" y1="10" x2="22" y2="10" />
  </svg>
)

const IconPricing = ({ size = 18, color }: IconProps = {}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color || "currentColor"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="10" />
    <path d="M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8" />
    <line x1="12" y1="6" x2="12" y2="8" />
    <line x1="12" y1="16" x2="12" y2="18" />
  </svg>
)

const IconApi = ({ size = 18, color }: IconProps = {}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color || "currentColor"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
    <polyline points="15 3 21 3 21 9" />
    <line x1="10" y1="14" x2="21" y2="3" />
  </svg>
)

const IconApps = ({ size = 18, color }: IconProps = {}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color || "currentColor"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="2" y="3" width="20" height="14" rx="2" />
    <line x1="8" y1="21" x2="16" y2="21" />
    <line x1="12" y1="17" x2="12" y2="21" />
  </svg>
)

const IconTrash = ({ size = 16, color }: IconProps = {}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color || "currentColor"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <polyline points="3 6 5 6 21 6" />
    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
  </svg>
)

const IconCopy = ({ size = 16, color }: IconProps = {}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color || "currentColor"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="9" y="9" width="13" height="13" rx="2" />
    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
  </svg>
)

const IconPlay = ({ size = 14, color }: IconProps = {}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill={color || "currentColor"}>
    <polygon points="5 3 19 12 5 21 5 3" />
  </svg>
)

const IconPause = ({ size = 14, color }: IconProps = {}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill={color || "currentColor"}>
    <rect x="6" y="4" width="4" height="16" rx="1" />
    <rect x="14" y="4" width="4" height="16" rx="1" />
  </svg>
)

const IconRefresh = ({ size = 16, color }: IconProps = {}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color || "currentColor"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M23 4v6h-6" />
    <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
  </svg>
)

const IconLogout = ({ size = 16, color }: IconProps = {}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color || "currentColor"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
    <polyline points="16 17 21 12 16 7" />
    <line x1="21" y1="12" x2="9" y2="12" />
  </svg>
)

const IconCheck = ({ size = 14, color }: IconProps = {}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color || "currentColor"} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
    <polyline points="20 6 9 17 4 12" />
  </svg>
)

const IconInvite = ({ size = 18, color }: IconProps = {}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color || "currentColor"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="10" />
    <line x1="12" y1="8" x2="12" y2="12" />
    <line x1="12" y1="16" x2="12.01" y2="16" />
  </svg>
)

const IconGamepad = ({ size = 18, color }: IconProps = {}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color || "currentColor"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="2" y="6" width="20" height="12" rx="4" />
    <line x1="6" y1="12" x2="10" y2="12" />
    <line x1="8" y1="10" x2="8" y2="14" />
    <circle cx="15" cy="11" r="1" fill={color || "currentColor"} />
    <circle cx="17" cy="13" r="1" fill={color || "currentColor"} />
  </svg>
)

const IconAlert = ({ size = 16, color }: IconProps = {}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color || "currentColor"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="10" />
    <line x1="12" y1="8" x2="12" y2="12" />
    <line x1="12" y1="16" x2="12.01" y2="16" />
  </svg>
)

const IconDownload = ({ size = 16, color }: IconProps = {}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color || "currentColor"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <polyline points="7 10 12 15 17 10" />
    <line x1="12" y1="15" x2="12" y2="3" />
  </svg>
)

const IconShare = ({ size = 16, color }: IconProps = {}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color || "currentColor"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="18" cy="5" r="3" />
    <circle cx="6" cy="12" r="3" />
    <circle cx="18" cy="19" r="3" />
    <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
    <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
  </svg>
)

const IconReceipt = ({ size = 14, color }: IconProps = {}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color || "currentColor"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1z" />
    <line x1="8" y1="8" x2="16" y2="8" />
    <line x1="8" y1="12" x2="16" y2="12" />
    <line x1="8" y1="16" x2="12" y2="16" />
  </svg>
)

// ── Rate Limiting & Brute-Force Lockout Engine (5-Minute Window) ──
interface RymonThrottleRecord {
  count: number
  lockedUntil: number
}

function getRymonThrottle(key: string): RymonThrottleRecord {
  try {
    const raw = localStorage.getItem(key)
    if (raw) {
      const parsed = JSON.parse(raw) as RymonThrottleRecord
      if (parsed.lockedUntil && Date.now() > parsed.lockedUntil) {
        localStorage.removeItem(key)
        return { count: 0, lockedUntil: 0 }
      }
      return parsed
    }
  } catch {}
  return { count: 0, lockedUntil: 0 }
}

function recordRymonFailedAttempt(
  key: string,
  maxAttempts = 5,
  lockDurationMs = 5 * 60 * 1000
): { locked: boolean; remaining: number; waitSecs: number } {
  const now = Date.now()
  const rec = getRymonThrottle(key)
  const count = rec.count + 1
  let lockedUntil = rec.lockedUntil

  if (count >= maxAttempts) {
    lockedUntil = now + lockDurationMs
  }

  try {
    localStorage.setItem(key, JSON.stringify({ count, lockedUntil }))
  } catch {}

  const remaining = Math.max(0, maxAttempts - count)
  const waitSecs = Math.max(0, Math.ceil((lockedUntil - now) / 1000))
  return { locked: count >= maxAttempts, remaining, waitSecs }
}

function clearRymonThrottle(key: string): void {
  try {
    localStorage.removeItem(key)
  } catch {}
}

function formatLockCountdown(totalSeconds: number): string {
  const m = Math.floor(totalSeconds / 60)
  const s = totalSeconds % 60
  return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`
}

const compactViewportQuery = '(max-width: 768px)'

function subscribeCompactViewport(onChange: () => void): () => void {
  if (typeof window === 'undefined' || !window.matchMedia) return () => {}
  const mq = window.matchMedia(compactViewportQuery)
  mq.addEventListener('change', onChange)
  return () => mq.removeEventListener('change', onChange)
}

function getCompactViewport(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false
  return window.matchMedia(compactViewportQuery).matches
}

function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState<T>(value)
  useEffect(() => {
    if (value === '') {
      setDebounced(value)
      return
    }
    const timer = setTimeout(() => setDebounced(value), delayMs)
    return () => clearTimeout(timer)
  }, [value, delayMs])
  return value === '' ? value : debounced
}

const ALL_GAMES_FILTER = 'all'
const GAME_FILTER_PREFIX = 'game:'
const encodeGameFilter = (gameName: string): string => `${GAME_FILTER_PREFIX}${gameName}`
const decodeGameFilter = (filterVal: string): string => {
  if (!filterVal || filterVal === ALL_GAMES_FILTER) return ''
  return filterVal.startsWith(GAME_FILTER_PREFIX)
    ? filterVal.slice(GAME_FILTER_PREFIX.length)
    : filterVal
}

function pickConflictDraftField<T>(
  curDraft: T,
  draftAtStart: T,
  preSaveBase: T,
  refreshedServer: T
): T {
  const norm = (v: T): T => (typeof v === 'string' ? (v.trim() as unknown as T) : v)
  if (curDraft !== draftAtStart) return curDraft
  if (norm(draftAtStart) !== norm(preSaveBase)) return curDraft
  return refreshedServer
}

function isValidHttpDownloadUrl(raw: string): boolean {
  const clean = raw.trim()
  if (!clean) return true
  if (!/^https?:\/\//i.test(clean)) return false
  try {
    const parsed = new URL(clean)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}
function mergePolicyPreservingUnsavedDrafts(
  prevDraft: SovereignSecurityPolicy,
  serverPolicy: SovereignSecurityPolicy,
  prevCommitted: SovereignSecurityPolicy,
  explicitPatch?: Partial<SovereignSecurityPolicy>
): SovereignSecurityPolicy {
  const pickField = <K extends keyof SovereignSecurityPolicy>(key: K): SovereignSecurityPolicy[K] => {
    if (explicitPatch && key in explicitPatch) {
      return prevDraft[key] !== explicitPatch[key] ? prevDraft[key] : serverPolicy[key]
    }
    return prevDraft[key] !== prevCommitted[key] ? prevDraft[key] : serverPolicy[key]
  }
  return {
    ...serverPolicy,
    admin_sub_renew_fee_30d: pickField('admin_sub_renew_fee_30d'),
    admin_sub_renew_fee_60d: pickField('admin_sub_renew_fee_60d'),
    apk_latest_version: pickField('apk_latest_version'),
    apk_min_version: pickField('apk_min_version'),
    apk_release_notes: pickField('apk_release_notes')
  }
}

type KeyStatusFilterType = 'ALL' | 'PLAYING' | 'ACTIVE' | 'PAUSED' | 'WAITING' | 'EXPIRED' | 'BANNED'

function isLicenseActivelyPlaying(
  k: RymonLicense | null | undefined,
  onlineKeySet: Set<string>
): boolean {
  if (!k) return false
  if (isLicenseEffectivelyPaused(k) || String(k.status || '').toUpperCase() !== 'ACTIVE') {
    return false
  }
  if (isLicenseEffectivelyExpired(k)) return false
  return onlineKeySet.has(String(k.license_key || '').trim().toUpperCase())
}

function filterLicenseRows(
  keys: RymonLicense[],
  query: string,
  statusFilter: KeyStatusFilterType,
  creatorFilter: string,
  gameFilter: string,
  onlineKeySet: Set<string>,
  accountsByLowerName?: Map<string, CreatorAccountStatusShape> | null,
  creatorBlockOpts?: { checkDeleted?: boolean; autoPauseOnExpiry?: boolean }
): RymonLicense[] {
  const q = query.trim().toLowerCase()
  const creatorFilterLower = creatorFilter.toLowerCase()
  const selectedGameLower = decodeGameFilter(gameFilter).trim().toLowerCase()
  const nowMs = Date.now()

  return keys.filter((k) => {
    if (!k) return false
    const licKey = String(k.license_key || '').toUpperCase()
    const creator = String(k.creator_username || '').toLowerCase()
    const gameName = String(k.game || PRIMARY_APP_NAME).trim().toLowerCase()
    const hwid = String(k.device_hwid || '').toLowerCase()
    const creatorBlock = accountsByLowerName
      ? getCreatorAccountBlockReason(k.creator_username, accountsByLowerName, { ...creatorBlockOpts, nowMs })
      : null
    const effPaused = isLicenseEffectivelyPaused(k) || Boolean(creatorBlock && k.status !== 'BANNED' && k.status !== 'WAITING')

    if (statusFilter === 'PLAYING' && !isLicenseActivelyPlaying(k, onlineKeySet)) {
      return false
    }
    if (statusFilter === 'PAUSED' && (k.status === 'BANNED' || !effPaused || isLicenseEffectivelyExpired(k, nowMs))) return false
    if (statusFilter === 'ACTIVE' && (effPaused || k.status !== 'ACTIVE' || isLicenseEffectivelyExpired(k, nowMs))) return false
    if (statusFilter === 'WAITING' && k.status !== 'WAITING') return false
    if (statusFilter === 'EXPIRED' && !isLicenseEffectivelyExpired(k, nowMs)) return false
    if (statusFilter === 'BANNED' && k.status !== 'BANNED') return false
    if (creatorFilter !== 'ALL' && creator !== creatorFilterLower) return false
    if (gameFilter !== ALL_GAMES_FILTER && selectedGameLower !== '' && gameName !== selectedGameLower) return false
    if (!q) return true
    return (
      licKey.toLowerCase().includes(q) ||
      gameName.includes(q) ||
      creator.includes(q) ||
      hwid.includes(q)
    )
  })
}

function formatExpiryRemaining(
  expiryDate: Date | null,
  isWaiting?: boolean,
  isPaused?: boolean,
  pausedAt?: string | null
): string {
  if (!expiryDate) return isWaiting ? 'Starts on 1st Login' : '--d --h --m --s'
  const diff = isPaused
    ? getEffectiveRemainingMs({ expires_at: expiryDate.toISOString(), is_paused: true, paused_at: pausedAt }) ?? 0
    : expiryDate.getTime() - Date.now()
  if (diff <= 0) return isPaused ? 'PAUSED (0s left)' : 'EXPIRED'
  const days = Math.floor(diff / (1000 * 60 * 60 * 24))
  const hours = Math.floor((diff / (1000 * 60 * 60)) % 24)
  const mins = Math.floor((diff / (1000 * 60)) % 60)
  const secs = Math.floor((diff / 1000) % 60)
  return isPaused ? `${days}d ${hours}h ${mins}m ${secs}s (Paused)` : `${days}d ${hours}h ${mins}m ${secs}s`
}

const ExpiryCountdownValue = memo(({
  expiryDate,
  isWaiting,
  isPaused,
  pausedAt
}: {
  expiryDate: Date | null
  isWaiting?: boolean
  isPaused?: boolean
  pausedAt?: string | null
}) => {
  const [, setTick] = useState(0)

  useEffect(() => {
    if (!expiryDate || isPaused) return
    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
      setTick((t) => t + 1)
    }, 1000)
    return () => clearInterval(interval)
  }, [expiryDate, isPaused])

  return (
    <span className="sg-mono-num">
      {formatExpiryRemaining(expiryDate, isWaiting, isPaused, pausedAt)}
    </span>
  )
})

export default function RymonConnect() {
  // Navigation
  const [activeTab, setActiveTab] = useState<TabType>('overview')
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const isCompactViewport = useSyncExternalStore(subscribeCompactViewport, getCompactViewport, () => false)

  const handleSelectTab = (tab: TabType) => {
    setActiveTab(tab)
    setMobileMenuOpen(false)
    if (typeof window !== 'undefined') {
      window.scrollTo({ top: 0, behavior: 'instant' })
    }
  }

  // Auth Gateway State (Tri-Mode: Staff Login vs Streamer Remote vs Dedicated HWID Key Reset Portal)
  const [authMode, setAuthMode] = useState<'staff' | 'key' | 'keyreset'>(() => {
    if (typeof window !== 'undefined') {
      const p = (window.location.pathname || '').toLowerCase()
      const s = (window.location.search || '').toLowerCase()
      if (
        p.includes('keyreset') ||
        p.includes('key-reset') ||
        p.replace(/\/$/, '') === '/reset' ||
        s.includes('keyreset') ||
        s.includes('action=reset')
      ) {
        return 'keyreset'
      }
    }
    return 'staff'
  })
  const [staffUsername, setStaffUsername] = useState('')
  const [staffPassword, setStaffPassword] = useState('')
  const [keyInput, setKeyInput] = useState('')
  const [authLoading, setAuthLoading] = useState(false)
  const [authError, setAuthError] = useState('')

  // Sovereign Staff Registration (Invite-Only) State
  const [isRegisterMode, setIsRegisterMode] = useState(false)
  const [regUsername, setRegUsername] = useState('')
  const [regPassword, setRegPassword] = useState('')
  const [regEmail, setRegEmail] = useState('')
  const [regInviteCode, setRegInviteCode] = useState('')
  const [regLoading, setRegLoading] = useState(false)
  const [regError, setRegError] = useState('')

  // Rate Limiting & Brute-Force Lockout State (5-min lock duration)
  const [staffLockSeconds, setStaffLockSeconds] = useState(0)
  const [keyLockSeconds, setKeyLockSeconds] = useState(0)
  const [lastAuthSubmitTime, setLastAuthSubmitTime] = useState(0)

  // Authenticated Session State
  const [currentUser, setCurrentUser] = useState<RymonAccount | null>(null)
  const isRootOwner = currentUser?.username?.toLowerCase() === 'debajoyti'
  const isOwner = currentUser?.role === 'owner'
  const isAdmin = currentUser?.role === 'admin'
  const isReseller = currentUser?.role === 'reseller'
  const isStreamer = currentUser?.role === 'streamer'

  const [currentKey, setCurrentKey] = useState('')
  const [isAuthenticated, setIsAuthenticated] = useState(false)
  const [walletBalance, setWalletBalance] = useState(0)


  // Portal Telemetry State
  const [expiryDate, setExpiryDate] = useState<Date | null>(null)
  const [ping, setPing] = useState<number | null>(null)
  const [isLiveConnected, setIsLiveConnected] = useState(false)

  const isLoggingOutRef = useRef(false)
  const licenseSnapshotSeqRef = useRef(0)
  const currentUserRef = useRef(currentUser)
  currentUserRef.current = currentUser
  const refreshLicensesCommitted = (userOverride?: RymonAccount | null) => {
    const targetUser = userOverride === undefined ? currentUserRef.current : userOverride
    const startToken = getStoredSessionToken()
    const startUsername = String(targetUser?.username || '').toLowerCase()
    const seq = ++licenseSnapshotSeqRef.current
    return fetchAllLicensesResult(targetUser).then((res) => {
      const activeUser = currentUserRef.current
      const activeUsername = String(activeUser?.username || '').toLowerCase()
      const sameSession =
        !isLoggingOutRef.current &&
        getStoredSessionToken() === startToken &&
        (!activeUser || activeUsername === startUsername)
      if (
        sameSession &&
        seq === licenseSnapshotSeqRef.current &&
        (res.remoteOk || keysListRef.current.length === 0)
      ) {
        setKeysList(res.rows)
      }
      return res.rows
    })
  }

  // Local UI interval ticker for live validity & heartbeat badges (Zero Supabase network egress; skips background tabs)
  const [localTimeTicker, setLocalTimeTicker] = useState(0)
  useEffect(() => {
    if (!isAuthenticated) return
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
      setLocalTimeTicker((t) => t + 1)
    }, 60000)
    return () => clearInterval(timer)
  }, [isAuthenticated])

  // Live Database Collections
  const [keysList, setKeysList] = useState<RymonLicense[]>([])
  const [usersList, setUsersList] = useState<RymonAccount[]>([])
  const [activities, setActivities] = useState<RymonActivity[]>([])
  const [dbHealth, setDbHealth] = useState<DatabaseHealthReport | null>(null)

  const keysListRef = useRef(keysList)
  keysListRef.current = keysList
  const activeTabRef = useRef(activeTab)
  activeTabRef.current = activeTab

  // Dynamic Pricing Management State (Owner)
  const [globalPrices, setGlobalPrices] = useState<Record<string, number>>(() => getGlobalPriceMap())
  const [pricingAppTarget, setPricingAppTarget] = useState<string>('')
  const [pricingBusy, setPricingBusy] = useState(false)
  const pricingOpSeqRef = useRef(0)
  const [themeDialogOpen, setThemeDialogOpen] = useState(false)
  const [aiAssistantOpen, setAiAssistantOpen] = useState(false)
  const [aiAssistantLoaded, setAiAssistantLoaded] = useState(false)
  const [appPricesMaps, setAppPricesMaps] = useState<Record<string, Record<string, number>>>(() =>
    getAllAppPriceMaps()
  )
  const [targetPriceUser, setTargetPriceUser] = useState<string>('')
  const [targetPriceAppScope, setTargetPriceAppScope] = useState<string>('')
  const [customUserPrices, setCustomUserPrices] = useState<Record<string, number>>(() => getGlobalPriceMap())
  const [allCustomUserMaps, setAllCustomUserMaps] = useState<Record<string, Record<string, number>>>(() =>
    getAllUserCustomPriceMaps()
  )

  // Generate Key Form State
  const [genGame, setGenGame] = useState<string>(() => localStorage.getItem('rymon_selected_gen_game') || PRIMARY_APP_NAME)
  const [genCreatedGame, setGenCreatedGame] = useState<string>(() => localStorage.getItem('rymon_selected_gen_game') || PRIMARY_APP_NAME)
  const [isCustomAppMode, setIsCustomAppMode] = useState(false)
  const [customAppNameInput, setCustomAppNameInput] = useState('')
  const [genDuration, setGenDuration] = useState('1 Day')
  const [genCustomPrefix, setGenCustomPrefix] = useState('')
  const [genDevicesMax, setGenDevicesMax] = useState(1)
  const [genQuantity, setGenQuantity] = useState(1)
  const [genCreatedKeysList, setGenCreatedKeysList] = useState<string[]>([])
  const [genError, setGenError] = useState('')
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [copiedDeliverySlip, setCopiedDeliverySlip] = useState<string | null>(null)


  // Top Up Balance Form State
  const [topUpTargetUser, setTopUpTargetUser] = useState('')
  const [topUpAmount, setTopUpAmount] = useState<number | ''>('')
  const [topUpMode, setTopUpMode] = useState<'set' | 'add'>('set')
  const [topUpLoading, setTopUpLoading] = useState(false)

  // Search & Filter
  const [searchKeyQuery, setSearchKeyQuery] = useState('')
  const [keyStatusFilter, setKeyStatusFilter] = useState<
    'ALL' | 'PLAYING' | 'ACTIVE' | 'PAUSED' | 'WAITING' | 'EXPIRED' | 'BANNED'
  >('ALL')
  const [keyCreatorFilter, setKeyCreatorFilter] = useState<string>('ALL')
  const [keyGameFilter, setKeyGameFilter] = useState<string>(ALL_GAMES_FILTER)
  const [searchUserQuery, setSearchUserQuery] = useState('')

  // Ecosystem & Multi-App Management State
  const [registeredApps, setRegisteredApps] = useState<RegisteredApp[]>(() => getLocalRegisteredApps())
  const [appsLoading, setAppsLoading] = useState(false)
  const [newAppName, setNewAppName] = useState('')
  const [newAppPackage, setNewAppPackage] = useState('')
  const [newAppPlatform, setNewAppPlatform] = useState('Android Mobile')
  const [newAppDesc, setNewAppDesc] = useState('')
  const [newAppIcon, setNewAppIcon] = useState('🎮')
  const [newAppVersion, setNewAppVersion] = useState('1.0.0')
  const [newAppVersionMode, setNewAppVersionMode] = useState<'strict' | 'optional'>('strict')
  const [appActionError, setAppActionError] = useState('')
  const [appActionSuccess, setAppActionSuccess] = useState('')
  const [selectedSnippetAppId, setSelectedSnippetAppId] = useState<string | null>(null)
  const selectedSnippetApp = useMemo(() => {
    if (!selectedSnippetAppId) return null
    const cleanTarget = selectedSnippetAppId.trim().toLowerCase()
    return (
      registeredApps.find((a) => String(a?.id || '').trim().toLowerCase() === cleanTarget) ||
      registeredApps.find((a) => String(a?.name || '').trim().toLowerCase() === cleanTarget) ||
      null
    )
  }, [registeredApps, selectedSnippetAppId])
  const [snippetLanguage, setSnippetLanguage] = useState<'curl' | 'java' | 'cpp' | 'csharp' | 'python'>('curl')

  // Management Action State
  const [targetDeleteUser, setTargetDeleteUser] = useState('__ALL__')
  const [deleteKeyType, setDeleteKeyType] = useState<'expired' | 'unused' | 'all'>('expired')
  const [targetExtendKey, setTargetExtendKey] = useState('')
  const [extendAmount, setExtendAmount] = useState(7)
  const [extendLoading, setExtendLoading] = useState(false)
  const [showBulkExtendModal, setShowBulkExtendModal] = useState(false)
  const [bulkExtendDays, setBulkExtendDays] = useState<number>(1)
  const [bulkExtendBusy, setBulkExtendBusy] = useState(false)
  const [bulkExtendCreatorOverride, setBulkExtendCreatorOverride] = useState<string | null>(null)
  const [bonusCreatorOverride, setBonusCreatorOverride] = useState<string | null>(null)
  const [userKeyControlTarget, setUserKeyControlTarget] = useState<RymonAccount | null>(null)
  const [userKeyControlBusy, setUserKeyControlBusy] = useState(false)
  const [deleteUserModalTarget, setDeleteUserModalTarget] = useState<{
    username: string
    role: string
    uplink: string
  } | null>(null)
  const [deleteUserCascadeDownlines, setDeleteUserCascadeDownlines] = useState(false)
  const [deleteUserBusy, setDeleteUserBusy] = useState(false)
  const bulkDeletingRef = useRef(false)
  const bulkExtendingRef = useRef(false)
  const [actionSuccessMsg, setActionSuccessMsg] = useState('')
  const [islandFailed, setIslandFailed] = useState(false)
  const canUseIsland = isAuthenticated && !islandFailed

  // Advanced System Toggles & Sovereign Security Policy
  const [securityPolicy, setSecurityPolicy] = useState<SovereignSecurityPolicy>(() => getSovereignSecurityPolicy())
  const [committedSecurityPolicy, setCommittedSecurityPolicy] = useState<SovereignSecurityPolicy>(() =>
    getSovereignSecurityPolicy()
  )

  // Resolved Per-User App Permissions & Capability Caps
  const permittedGenApps = useMemo(
    () => getPermittedAppsForUser(currentUser, registeredApps, securityPolicy),
    [currentUser, registeredApps, securityPolicy]
  )
  const currentUserLimits = useMemo(
    () => resolveUserLimits(currentUser, securityPolicy),
    [currentUser, securityPolicy]
  )

  // Password Reset Modal State
  const [pwdModalUser, setPwdModalUser] = useState<string | null>(null)
  const [pwdNewValue, setPwdNewValue] = useState('')
  const [pwdLoading, setPwdLoading] = useState(false)

  // App Permission & Limits Modal State (Debajoyti Granular Permission Engine)
  const [appPermModalUser, setAppPermModalUser] = useState<RymonAccount | null>(null)
  const [appPermWildcard, setAppPermWildcard] = useState(false)
  const [appPermAllowPrimaryApp, setAppPermAllowPrimaryApp] = useState(true)
  const [appPermSelectedApps, setAppPermSelectedApps] = useState<string[]>([])
  const [appPermCanGenerate, setAppPermCanGenerate] = useState(true)
  const [appPermTrialMode, setAppPermTrialMode] = useState<'inherit' | 'allow' | 'deny'>('inherit')
  const [appPermDevicesMode, setAppPermDevicesMode] = useState<'inherit' | 'custom'>('inherit')
  const [appPermDevicesMax, setAppPermDevicesMax] = useState(2)
  const [appPermBulkMode, setAppPermBulkMode] = useState<'inherit' | 'custom'>('inherit')
  const [appPermBulkMax, setAppPermBulkMax] = useState(10)
  const [appPermLoading, setAppPermLoading] = useState(false)

  const [selfResetMsg, setSelfResetMsg] = useState('')
  const [selfResetBusy, setSelfResetBusy] = useState(false)

  // Sovereign Referral Codes Engine State
  const [referralList, setReferralList] = useState<RymonReferral[]>([])
  const [refTargetRole, setRefTargetRole] = useState<'reseller' | 'admin'>('reseller')
  const [refSubDays, setRefSubDays] = useState<30 | 60>(30)
  const [refInitialBal, setRefInitialBal] = useState<number | ''>('')
  const [refCustomCode, setRefCustomCode] = useState('')
  const [refMaxUses, setRefMaxUses] = useState(1)
  const [refAllowPrimaryApp, setRefAllowPrimaryApp] = useState(true)
  const [refAllowAllCustom, setRefAllowAllCustom] = useState(false)
  const [refSelectedApps, setRefSelectedApps] = useState<string[]>([])
  const [refCanGenerate, setRefCanGenerate] = useState(true)
  const [refTrialMode, setRefTrialMode] = useState<'inherit' | 'allow' | 'deny'>('inherit')
  const [refCreating, setRefCreating] = useState(false)
  const [copiedRefCode, setCopiedRefCode] = useState<string | null>(null)

  // Subscription Renew Confirmation Modal State
  const [renewConfirmTarget, setRenewConfirmTarget] = useState<string | null>(null)
  const [renewConfirmDays, setRenewConfirmDays] = useState<30 | 60>(30)
  const [renewConfirmLoading, setRenewConfirmLoading] = useState(false)

  // Per-key pause loading set — prevents double-tap race condition
  const [pauseLoadingKeys, setPauseLoadingKeys] = useState<Set<string>>(new Set())
  const [isBulkPausing, setIsBulkPausing] = useState(false)
  const [hwidLoadingKeys, setHwidLoadingKeys] = useState<Set<string>>(new Set())
  const [banLoadingKeys, setBanLoadingKeys] = useState<Set<string>>(new Set())
  const [deleteLoadingKeys, setDeleteLoadingKeys] = useState<Set<string>>(new Set())

  // Bonus Time Modal State (Pause, Resume & Bonus system)
  const [bonusModalKey, setBonusModalKey] = useState<string | null>(null)
  const [bonusHoursInput, setBonusHoursInput] = useState<number>(1)
  const [bonusLoading, setBonusLoading] = useState<boolean>(false)

  // Sovereign Connect URL & APK Test Sandbox State
  const [testConnectKey, setTestConnectKey] = useState('')
  const [testConnectHwid, setTestConnectHwid] = useState('DEVICE-SIM-ANDROID-9981')
  const [testConnectVersion, setTestConnectVersion] = useState('1.0.0')
  const testConnectIsAutoRef = useRef(true)
  const testConnectAutoDefaultRef = useRef('1.0.0')
  const [testConnectLoading, setTestConnectLoading] = useState(false)
  const [testConnectResult, setTestConnectResult] = useState<string>('')
  const [codeSnippetTab, setCodeSnippetTab] = useState<'cpp' | 'csharp' | 'java' | 'python' | 'curl'>('cpp')
  const [editingApp, setEditingApp] = useState<RegisteredApp | null>(null)
  const [editAppVersion, setEditAppVersion] = useState('')
  const [editAppMinVersion, setEditAppMinVersion] = useState('')
  const [editAppVersionMode, setEditAppVersionMode] = useState<KeyAuthVersionMode | 'inherit'>('strict')
  const [editAppDownloadUrl, setEditAppDownloadUrl] = useState('')
  const [editAppAnnouncement, setEditAppAnnouncement] = useState('')
  const [editAppStatus, setEditAppStatus] = useState<'ACTIVE' | 'INACTIVE' | 'MAINTENANCE'>('ACTIVE')
  const [editAppLoading, setEditAppLoading] = useState(false)
  const [pendingPolicyMirrorRetry, setPendingPolicyMirrorRetry] = useState<{
    version: string
    min_version: string
    version_mode: KeyAuthVersionMode
    force_update: boolean
    error: string
    failedGlobalBaseline?: PolicyVersionBaseline
  } | null>(null)
  const committedSecurityPolicyRef = useRef<SovereignSecurityPolicy>(committedSecurityPolicy)
  committedSecurityPolicyRef.current = committedSecurityPolicy
  const policySnapshotAppliedSeqRef = useRef(0)
  const lastCommittedPolicyVersionRef = useRef(getSecurityPolicyCommitVersion())
  const applyCommittedSecurityPolicy = (
    nextCommitted: SovereignSecurityPolicy,
    explicitDraftPatch?: Partial<SovereignSecurityPolicy>
  ) => {
    const prevCommitted = committedSecurityPolicyRef.current
    committedSecurityPolicyRef.current = nextCommitted
    setCommittedSecurityPolicy(nextCommitted)
    setSecurityPolicy((prevDraft) =>
      mergePolicyPreservingUnsavedDrafts(prevDraft, nextCommitted, prevCommitted, explicitDraftPatch)
    )
  }
  const commitSecurityPolicyFromWrite = (
    nextCommitted: SovereignSecurityPolicy,
    explicitDraftPatch?: Partial<SovereignSecurityPolicy>
  ) => {
    lastCommittedPolicyVersionRef.current = Math.max(
      lastCommittedPolicyVersionRef.current,
      getSecurityPolicyCommitVersion()
    )
    policySnapshotAppliedSeqRef.current += 1
    applyCommittedSecurityPolicy(nextCommitted, explicitDraftPatch)
  }
  const commitSecurityPolicyFromRead = (
    nextCommitted: SovereignSecurityPolicy,
    commitVerAtStart: number,
    snapshotBaselineAtStart: number,
    opScope?: string
  ): boolean => {
    if (opScope && !isRegistrySessionActive(opScope)) return false
    if (policySnapshotAppliedSeqRef.current !== snapshotBaselineAtStart) return false
    if (getSecurityPolicyCommitVersion() !== commitVerAtStart) return false
    if (lastCommittedPolicyVersionRef.current > commitVerAtStart) return false
    lastCommittedPolicyVersionRef.current = Math.max(lastCommittedPolicyVersionRef.current, commitVerAtStart)
    policySnapshotAppliedSeqRef.current += 1
    applyCommittedSecurityPolicy(nextCommitted)
    return true
  }
  const clearObsoletePendingRetry = (
    ffRow: RegisteredApp | undefined,
    effectivePolicy: SovereignSecurityPolicy
  ) => {
    if (!ffRow) {
      setPendingPolicyMirrorRetry(null)
      return
    }
    const liveEff = resolveEffectiveAppVersionPolicy(ffRow, effectivePolicy)
    setPendingPolicyMirrorRetry((prev) =>
      prev &&
      (prev.version !== liveEff.version ||
        prev.min_version !== liveEff.minVersion ||
        prev.version_mode !== liveEff.versionMode)
        ? null
        : prev
    )
  }
  const [unfinishedGlobalMirrorPending, setUnfinishedGlobalMirrorPending] = useState(false)
  const editInitialStatusRef = useRef<'ACTIVE' | 'INACTIVE' | 'MAINTENANCE'>('ACTIVE')
  const editInitialDownloadUrlRef = useRef('')
  const editInitialAnnouncementRef = useRef('')
  const editInitialVersionRef = useRef('')
  const editInitialMinVersionRef = useRef('')
  const editInitialVersionModeRef = useRef<KeyAuthVersionMode | 'inherit'>('optional')
  const applyEditorStateFromRow = (row: RegisteredApp, policy: SovereignSecurityPolicy) => {
    const isPrimaryApp = isCanonicalPrimaryAppRow(row)
    const hasExplicitAppPolicy =
      Boolean(row.version_mode) || typeof row.force_update === 'boolean'
    const eff = resolveEffectiveAppVersionPolicy(row, policy)
    const mode: KeyAuthVersionMode | 'inherit' = isPrimaryApp && !hasExplicitAppPolicy ? 'inherit' : eff.versionMode
    const st = row.status || 'ACTIVE'
    const dl = row.download_url || ''
    const ann = row.announcement || ''
    editInitialStatusRef.current = st
    editInitialDownloadUrlRef.current = dl.trim()
    editInitialAnnouncementRef.current = ann.trim()
    editInitialVersionRef.current = eff.version
    editInitialMinVersionRef.current = eff.minVersion
    editInitialVersionModeRef.current = mode
    setEditingApp(row)
    setEditAppVersion(eff.version)
    setEditAppMinVersion(eff.minVersion)
    setEditAppVersionMode(mode)
    setEditAppDownloadUrl(dl)
    setEditAppAnnouncement(ann)
    setEditAppStatus(st)
  }
  const [connectSelectedApp, setConnectSelectedApp] = useState<string>(() => {
    const saved = localStorage.getItem('rymon_connect_selected_app') || PRIMARY_APP_NAME
    return saved === 'Custom' || saved === '__CUSTOM__' ? PRIMARY_APP_NAME : saved
  })
  const [isRegisteringConnectApp, setIsRegisteringConnectApp] = useState(false)
  const isRegisteringConnectAppRef = useRef(isRegisteringConnectApp)
  isRegisteringConnectAppRef.current = isRegisteringConnectApp
  const connectRegFormRevRef = useRef(0)
  const [connectConflictPending, setConnectConflictPending] = useState(false)
  const [hasHydratedRegistry, setHasHydratedRegistry] = useState(() => !supabase)
  const [connectCustomAppName, setConnectCustomAppName] = useState('Tool X')
  const [connectCustomAppVersion, setConnectCustomAppVersion] = useState('1.0.0')
  const [connectCustomAppMode, setConnectCustomAppMode] = useState<'strict' | 'optional'>('strict')
  const [connectDraftVersion, setConnectDraftVersion] = useState('1.0.0')
  const [connectDraftMinVersion, setConnectDraftMinVersion] = useState('1.0.0')
  const [connectDraftMode, setConnectDraftMode] = useState<KeyAuthVersionMode>('strict')
  const [connectDraftDownloadUrl, setConnectDraftDownloadUrl] = useState('')
  const [connectVersionSaving, setConnectVersionSaving] = useState(false)
  const connectVersionOpRef = useRef(false)
  const connectDraftRef = useRef({
    version: connectDraftVersion,
    minVersion: connectDraftMinVersion,
    mode: connectDraftMode,
    downloadUrl: connectDraftDownloadUrl
  })
  connectDraftRef.current = {
    version: connectDraftVersion,
    minVersion: connectDraftMinVersion,
    mode: connectDraftMode,
    downloadUrl: connectDraftDownloadUrl
  }
  const connectBaselineRef = useRef<{
    app: string
    version: string
    minVersion: string
    versionMode: KeyAuthVersionMode
    snapshotMode: KeyAuthVersionMode | 'inherit'
    downloadUrl: string
  } | null>(null)
  const showToastRef = useRef<(msg: string, tone?: IslandTone) => void>(() => {})
  const [flippedAppIds, setFlippedAppIds] = useState<Record<string, boolean>>({})
  const [revealedCurlCardKeys, setRevealedCurlCardKeys] = useState<Record<string, boolean>>({})
  const [revealedDownloadCardKeys, setRevealedDownloadCardKeys] = useState<Record<string, boolean>>({})
  const authSessionInstanceRef = useRef(0)
  const bootRegistryReqRef = useRef(0)
  const crossTabRegistryRevRef = useRef(0)
  const crossTabPolicyRevRef = useRef(0)
  const registrySnapshotAppliedSeqRef = useRef(0)
  const lastCommittedRegistryVersionRef = useRef(getRegisteredAppsCommitVersion())
  const sessionIdentityRef = useRef(getCurrentSessionScopeId())
  sessionIdentityRef.current = getCurrentSessionScopeId()
  const genGameRef = useRef(genGame)
  genGameRef.current = genGame
  const connectSelectedAppRef = useRef(connectSelectedApp)
  connectSelectedAppRef.current = connectSelectedApp
  const addAppOpRef = useRef(false)
  const deleteAppOpRef = useRef<Set<string>>(new Set())
  const killswitchOpRef = useRef<Set<string>>(new Set())
  const editAppOpRef = useRef(false)
  const isRegistrySessionActive = (opScope: string): boolean =>
    !isLoggingOutRef.current &&
    sessionIdentityRef.current === opScope &&
    getCurrentSessionScopeId() === opScope
  const commitRegisteredAppsFromWrite = (
    apps: RegisteredApp[],
    commitVersion: number,
    opScope: string
  ): boolean => {
    if (!isRegistrySessionActive(opScope)) return false
    if (commitVersion < lastCommittedRegistryVersionRef.current) return false
    lastCommittedRegistryVersionRef.current = commitVersion
    registrySnapshotAppliedSeqRef.current += 1
    setRegisteredApps(apps)
    return true
  }
  const commitRegisteredAppsFromRead = (
    apps: RegisteredApp[],
    commitVersionAtReadStart: number,
    snapshotBaselineAtReadStart: number,
    opScope: string
  ): boolean => {
    if (!isRegistrySessionActive(opScope)) return false
    if (registrySnapshotAppliedSeqRef.current !== snapshotBaselineAtReadStart) return false
    if (getRegisteredAppsCommitVersion() !== commitVersionAtReadStart) return false
    if (lastCommittedRegistryVersionRef.current > commitVersionAtReadStart) return false
    lastCommittedRegistryVersionRef.current = Math.max(
      lastCommittedRegistryVersionRef.current,
      commitVersionAtReadStart
    )
    registrySnapshotAppliedSeqRef.current += 1
    setRegisteredApps(apps)
    return true
  }
  const appFlipBtnRefs = useRef<Record<string, HTMLButtonElement | null>>({})
  const appBackBtnRefs = useRef<Record<string, HTMLButtonElement | null>>({})
  const sdkSectionHeadingRef = useRef<HTMLHeadingElement | null>(null)

  useEffect(() => {
    if (isRegisteringConnectApp) return
    const matched = findRegisteredAppEntry(registeredApps, connectSelectedApp)
    const targetAppName = String(matched?.name || connectSelectedApp || PRIMARY_APP_NAME).trim()
    const eff = resolveEffectiveAppVersionPolicy(matched, committedSecurityPolicy)
    const dlUrl = String(matched?.download_url || '').trim()
    const hasExplicit = Boolean(matched?.version_mode) || typeof matched?.force_update === 'boolean'
    const nextSnapMode: KeyAuthVersionMode | 'inherit' =
      matched && isCanonicalPrimaryAppRow(matched) && !hasExplicit ? 'inherit' : eff.versionMode
    const prevBase = connectBaselineRef.current
    const draft = connectDraftRef.current

    if (!prevBase || prevBase.app.toLowerCase() !== targetAppName.toLowerCase()) {
      connectBaselineRef.current = {
        app: targetAppName,
        version: eff.version,
        minVersion: eff.minVersion,
        versionMode: eff.versionMode,
        snapshotMode: nextSnapMode,
        downloadUrl: dlUrl
      }
      setConnectDraftVersion(eff.version)
      setConnectDraftMinVersion(eff.minVersion)
      setConnectDraftMode(eff.versionMode)
      setConnectDraftDownloadUrl(dlUrl)
      testConnectAutoDefaultRef.current = eff.version
      testConnectIsAutoRef.current = true
      setTestConnectVersion(eff.version)
      return
    }

    const dirtyVer = draft.version.trim() !== prevBase.version
    const dirtyMin = draft.mode === 'minimum' && draft.minVersion.trim() !== prevBase.minVersion
    const dirtyMode = draft.mode !== prevBase.versionMode
    const dirtyDl = draft.downloadUrl.trim() !== prevBase.downloadUrl
    const hasDirtyVersion = dirtyVer || dirtyMin || dirtyMode

    if (testConnectIsAutoRef.current) {
      setTestConnectVersion(eff.version)
    }
    testConnectAutoDefaultRef.current = eff.version

    if (!hasDirtyVersion) {
      setConnectDraftVersion(eff.version)
      setConnectDraftMinVersion(eff.minVersion)
      setConnectDraftMode(eff.versionMode)
    }
    if (!dirtyDl) setConnectDraftDownloadUrl(dlUrl)

    const versionRemoteChanged =
      eff.version !== prevBase.version ||
      eff.minVersion !== prevBase.minVersion ||
      eff.versionMode !== prevBase.versionMode ||
      nextSnapMode !== prevBase.snapshotMode
    const urlRemoteChanged = dlUrl !== prevBase.downloadUrl

    connectBaselineRef.current = {
      app: targetAppName,
      version: hasDirtyVersion ? prevBase.version : eff.version,
      minVersion: hasDirtyVersion ? prevBase.minVersion : eff.minVersion,
      versionMode: hasDirtyVersion ? prevBase.versionMode : eff.versionMode,
      snapshotMode: hasDirtyVersion ? prevBase.snapshotMode : nextSnapMode,
      downloadUrl: dirtyDl ? prevBase.downloadUrl : dlUrl
    }

    if ((hasDirtyVersion && versionRemoteChanged) || (dirtyDl && urlRemoteChanged)) {
      showToastRef.current(`⚠️ Remote settings updated for ${targetAppName}; preserved your unsaved draft.`)
    }
  }, [connectSelectedApp, isRegisteringConnectApp, registeredApps, committedSecurityPolicy])

  // Rate Limiting Live Cooldown Monitors
  useEffect(() => {
    const cleanUser = staffUsername.trim().toLowerCase()
    if (!cleanUser) {
      setStaffLockSeconds(0)
      return
    }
    const rec = getRymonThrottle(`rymon_auth_lock_${cleanUser}`)
    if (rec.lockedUntil && rec.lockedUntil > Date.now()) {
      setStaffLockSeconds(Math.ceil((rec.lockedUntil - Date.now()) / 1000))
    } else {
      setStaffLockSeconds(0)
    }
  }, [staffUsername])

  useEffect(() => {
    const rec = getRymonThrottle('rymon_keyauth_lock')
    if (rec.lockedUntil && rec.lockedUntil > Date.now()) {
      setKeyLockSeconds(Math.ceil((rec.lockedUntil - Date.now()) / 1000))
    } else {
      setKeyLockSeconds(0)
    }
  }, [authMode])

  useEffect(() => {
    if (staffLockSeconds <= 0 && keyLockSeconds <= 0) return
    const timer = setInterval(() => {
      setStaffLockSeconds((prev) => (prev > 1 ? prev - 1 : 0))
      setKeyLockSeconds((prev) => (prev > 1 ? prev - 1 : 0))
    }, 1000)
    return () => clearInterval(timer)
  }, [staffLockSeconds, keyLockSeconds])


  // 1. Initial Session & Database Verification on Mount
  useEffect(() => {
    // 0. Explicit logout guard: If user explicitly logged out in this session, DO NOT auto-restore session!
    const isExplicitlyLoggedOut =
      typeof window !== 'undefined' &&
      window.sessionStorage.getItem('rymon_explicit_logout') === 'true'

    if (isExplicitlyLoggedOut) {
      try {
        localStorage.removeItem('rymon_session_user')
        localStorage.removeItem('rymon_remote_key')
        localStorage.removeItem('rymon_remote_expiry')
        if (window.history?.replaceState) {
          window.history.replaceState({}, document.title, window.location.pathname || '/')
        }
      } catch {}
      setIsAuthenticated(false)
      setCurrentUser(null)
      return
    }

    // Check if key or auto-reset is provided via query parameter (?key=..., ?k=..., or ?reset=...)
    let queryKey = ''
    let queryResetKey = ''
    try {
      const urlParams = new URLSearchParams(window.location.search)
      queryResetKey = (urlParams.get('reset') || urlParams.get('reset_key') || (urlParams.get('action') === 'reset' ? urlParams.get('key') : '') || '').trim()
      if (!queryResetKey) {
        queryKey = (urlParams.get('key') || urlParams.get('k') || '').trim()
      }
      const queryInvite = (urlParams.get('ref') || urlParams.get('invite') || urlParams.get('code') || '').trim()
      if (queryInvite) {
        setRegInviteCode(queryInvite)
        setIsRegisterMode(true)
        setAuthMode('staff')
      }
    } catch {}

    if (queryResetKey) {
      setKeyInput(queryResetKey)
      setSelfResetBusy(true)
      selfServiceResetKeyHwidBackend(queryResetKey, false, 'AutoResetLink')
        .then((res) => {
          setSelfResetBusy(false)
          setSelfResetMsg(res.message)
        })
        .catch(() => {
          setSelfResetBusy(false)
          setSelfResetMsg('Failed to process automatic HWID reset.')
        })
    }

    const mountPolicyVer = getSecurityPolicyCommitVersion()
    const mountPolicySeq = policySnapshotAppliedSeqRef.current
    const mountScope = getCurrentSessionScopeId()
    syncSecurityPolicyFromSupabase()
      .then((synced) => {
        commitSecurityPolicyFromRead(synced, mountPolicyVer, mountPolicySeq, mountScope)
      })
      .catch(() => {})

    // Restore saved session
    const isResetRoute = typeof window !== 'undefined' && (
      window.location.pathname.toLowerCase().includes('keyreset') ||
      window.location.pathname.toLowerCase().includes('key-reset') ||
      window.location.pathname.toLowerCase().replace(/\/$/, '') === '/reset'
    )

    const savedUserJson = isResetRoute ? null : localStorage.getItem('rymon_session_user')
    const savedKey = queryKey || localStorage.getItem('rymon_remote_key')
    const savedExp = localStorage.getItem('rymon_remote_expiry')

    if (queryKey) {
      if (isResetRoute) {
        setKeyInput(queryKey)
      } else {
        try {
          localStorage.setItem('rymon_remote_key', queryKey)
        } catch {}
        setCurrentKey(queryKey)
        setIsAuthenticated(true)
        setActiveTab('license')
        if (!savedUserJson) {
          setCurrentUser(DEFAULT_ANON_STREAMER)
        }
      }
    }

    if (savedUserJson) {
      try {
        let u = JSON.parse(savedUserJson) as RymonAccount
        if (supabase && u.role !== 'streamer' && (!u.session_token || !String(u.session_token).trim())) {
          localStorage.removeItem('rymon_session_user')
          setAuthError('🔒 Security update: please sign in again to activate a verified session.')
          return
        }
        // Immediate Sovereign Role Enforcement for Root Founder & Owner:
        if (u.username && (u.username.toLowerCase() === 'ryzen' || u.username.toLowerCase() === 'debajoyti')) {
          u.role = 'owner'
          try {
            localStorage.setItem('rymon_session_user', JSON.stringify(u))
          } catch {}
        }
        setCurrentUser(u)
        setWalletBalance(u.balance || 0)
        setIsAuthenticated(true)
        if (savedKey && savedKey !== 'RYMON-MASTER-KEY') setCurrentKey(savedKey)

        // Live Cloud Sync: ensure role, permissions, and wallet balance are up to date from Supabase
        if (supabase && u.username) {
          ;(async () => {
            try {
              const token = u.session_token || getStoredSessionToken()
              const { data: rpcAcc, error: rpcErr } = await supabase.rpc('rpc_rymon_get_account', {
                p_username: u.username,
                p_session_token: token
              })

              if (!rpcErr && rpcAcc?.auth_error) {
                if (!isLoggingOutRef.current) {
                  localStorage.removeItem('rymon_session_user')
                  setIsAuthenticated(false)
                  setCurrentUser(null)
                }
                return
              }

              const liveAcc = !rpcErr && rpcAcc && rpcAcc.found ? rpcAcc : null

              if (liveAcc && !isLoggingOutRef.current && localStorage.getItem('rymon_session_user')) {
                const isSovereignOwner =
                  liveAcc.username?.toLowerCase() === 'debajoyti' || liveAcc.username?.toLowerCase() === 'ryzen'
                const effectiveRole = isSovereignOwner ? 'owner' : (liveAcc.role || u.role)
                const refreshedUser: RymonAccount = {
                  ...u,
                  id: liveAcc.id || u.id,
                  username: liveAcc.username,
                  email: liveAcc.email,
                  role: effectiveRole,
                  balance: Number(liveAcc.balance ?? u.balance ?? 0),
                  uplink: liveAcc.uplink || u.uplink,
                  status: liveAcc.status || u.status,
                  expires_at: liveAcc.expires_at || u.expires_at,
                  permissions: liveAcc.permissions || u.permissions,
                  session_token: token || u.session_token
                }
                setCurrentUser(refreshedUser)
                setWalletBalance(Number(refreshedUser.balance) || 0)
                try {
                  localStorage.setItem('rymon_session_user', JSON.stringify(refreshedUser))
                } catch {}
              }
            } catch {}
          })()
        }
      } catch {}
    } else if (savedKey && savedKey !== 'RYMON-MASTER-KEY') {
      setCurrentKey(savedKey)
      setIsAuthenticated(true)
      const exp = savedExp ? new Date(savedExp) : new Date(Date.now() + 30 * 86400000)
      setExpiryDate(exp)
      if (!queryKey) {
        setCurrentUser(DEFAULT_ANON_STREAMER)
      }
      setActiveTab('license')
    }
  }, [])


  // 2. Fetch Live Supabase Data when Authenticated (Zero Realtime WebSockets for Free Tier)
  useEffect(() => {
    if (!isAuthenticated) return

    let isMounted = true
    const sessionTokenAtStart = getStoredSessionToken()
    const isCurrentSessionValid = () =>
      isMounted && !isLoggingOutRef.current && getStoredSessionToken() === sessionTokenAtStart
    const isStreamerRole = currentUser?.role === 'streamer'
    const isStaffManager = currentUser?.role === 'owner' || currentUser?.role === 'admin'
    let lastStaffSyncAt = Date.now()
    let sessionRevoked = false

    const forceRevokedLogout = (reason: string) => {
      if (sessionRevoked || isLoggingOutRef.current) return
      sessionRevoked = true
      try {
        localStorage.removeItem('rymon_session_user')
      } catch {}
      setIsAuthenticated(false)
      setCurrentUser(null)
      setKeysList([])
      setUsersList([])
      setAuthError(reason)
      showToast(reason, 'danger')
    }

    const isAccountExpiredOrBanned = (acc: { role?: string; status?: string; expires_at?: string | null } | null | undefined) => {
      if (!acc) return false
      if (String(acc.status || 'ACTIVE').toUpperCase() !== 'ACTIVE') return true
      if (acc.role && acc.role !== 'owner' && acc.expires_at) {
        const expMs = new Date(acc.expires_at).getTime()
        if (Number.isFinite(expMs) && expMs <= Date.now()) return true
      }
      return false
    }

    async function loadLiveData() {
      const bootLicenseSeq = ++licenseSnapshotSeqRef.current
      const bootReqId = ++bootRegistryReqRef.current
      const bootCommitVersionAtStart = getRegisteredAppsCommitVersion()
      const bootSnapshotBaseline = registrySnapshotAppliedSeqRef.current
      const bootPolicyCommitVersionAtStart = getSecurityPolicyCommitVersion()
      const bootPolicySnapshotBaseline = policySnapshotAppliedSeqRef.current
      const bootScope = getCurrentSessionScopeId()

      const [
        ,
        secPolicyRes,
        lcsRes,
        usrsRes,
        actsRes,
        refsRes,
        appsRes
      ] = await Promise.allSettled([
        syncPricingFromSupabase(),
        syncSecurityPolicyFromSupabase(),
        fetchAllLicensesResult(currentUser),
        fetchAllAccounts(currentUser),
        isStreamerRole ? Promise.resolve([]) : fetchAllActivities(currentUser),
        fetchReferralCodes(currentUser),
        fetchRegisteredApps()
      ])

      if (isCurrentSessionValid()) {
        setGlobalPrices(getGlobalPriceMap())
        setAppPricesMaps(getAllAppPriceMaps())
        setAllCustomUserMaps(getAllUserCustomPriceMaps())
        const fetchedPolicy =
          secPolicyRes.status === 'fulfilled' ? secPolicyRes.value : getSovereignSecurityPolicy()
        commitSecurityPolicyFromRead(
          fetchedPolicy,
          bootPolicyCommitVersionAtStart,
          bootPolicySnapshotBaseline,
          bootScope
        )

        const lcsOutcome = lcsRes.status === 'fulfilled' ? lcsRes.value : { rows: [], remoteOk: false }
        const lcs: RymonLicense[] = lcsOutcome.remoteOk || keysListRef.current.length === 0 ? lcsOutcome.rows : keysListRef.current
        const usrs: RymonAccount[] = usrsRes.status === 'fulfilled' ? usrsRes.value : []
        const acts: RymonActivity[] = actsRes.status === 'fulfilled' ? actsRes.value : []
        const refs: RymonReferral[] = refsRes.status === 'fulfilled' ? refsRes.value : []

        if (isStreamerRole && currentKey) {
          const verified = await verifyLicenseKey(currentKey)
          if (isCurrentSessionValid() && verified.valid && verified.key && bootLicenseSeq === licenseSnapshotSeqRef.current) {
            const hydratedLic: RymonLicense = {
              id: verified.key,
              license_key: verified.key,
              game: verified.game || PRIMARY_APP_NAME,
              plan_duration: verified.plan || '30 Days',
              creator_username: 'debajoyti',
              devices_used: verified.devicesUsed ?? 0,
              devices_max: verified.devicesMax ?? 1,
              device_hwid: verified.deviceHwid || '',
              status: (verified.status as RymonLicense['status']) || 'ACTIVE',
              is_paused: Boolean(verified.isPaused),
              paused_at: verified.pausedAt || null,
              expires_at: verified.expiresAt || null,
              last_heartbeat: verified.lastHeartbeat,
              created_at: verified.createdAt
            }
            setKeysList([hydratedLic])
            if (verified.expiresAt) {
              setExpiryDate(new Date(verified.expiresAt))
            } else if (verified.status === 'WAITING') {
              setExpiryDate(null)
            }
          }
        } else if (bootLicenseSeq === licenseSnapshotSeqRef.current && (lcsOutcome.remoteOk || keysListRef.current.length === 0)) {
          setKeysList(lcs)
        }
        setUsersList(usrs)
        setActivities(acts)
        setReferralList(refs)
        setIsLiveConnected(Boolean(lcsOutcome.remoteOk || !supabase))
        if (appsRes.status === 'fulfilled' && bootRegistryReqRef.current === bootReqId) {
          commitRegisteredAppsFromRead(
            appsRes.value,
            bootCommitVersionAtStart,
            bootSnapshotBaseline,
            bootScope
          )
          setHasHydratedRegistry(true)
        }

        // Auto-select a target license key for Staff so License Portal works immediately
        setCurrentKey((prevKey) => {
          if (prevKey) return prevKey
          if (lcs.length === 0) return ''
          const playingLic = lcs.find((k) => isLicenseKeyActivelyPlaying(k))
          if (playingLic) return playingLic.license_key
          const boundActive = lcs.find((k) => k.status === 'ACTIVE' && k.device_hwid)
          if (boundActive) return boundActive.license_key
          const anyActive = lcs.find((k) => k.status === 'ACTIVE')
          return anyActive ? anyActive.license_key : lcs[0].license_key
        })

        // Sync fresh balance & permissions if currentUser in list
        if (currentUser && currentUser.username) {
          const freshMe = usrs.find(
            (u) => (u.username || '').toLowerCase() === currentUser.username.toLowerCase()
          )
          if (freshMe) {
            if (isAccountExpiredOrBanned(freshMe)) {
              forceRevokedLogout('🔒 Account suspended or subscription expired. Please contact your Administrator.')
              return
            }
            setWalletBalance(freshMe.balance)
            setCurrentUser((prev) => {
              if (!prev || isLoggingOutRef.current) return null
              if (
                prev.balance !== freshMe.balance ||
                prev.role !== freshMe.role ||
                prev.status !== freshMe.status ||
                prev.expires_at !== freshMe.expires_at ||
                prev.uplink !== freshMe.uplink ||
                JSON.stringify(prev.permissions || {}) !== JSON.stringify(freshMe.permissions || {})
              ) {
                const hydratedMe: RymonAccount = {
                  ...freshMe,
                  session_token: prev.session_token || getStoredSessionToken(),
                  local_session_id: prev.local_session_id
                }
                localStorage.setItem('rymon_session_user', JSON.stringify(hydratedMe))
                return hydratedMe
              }
              return prev
            })
          } else if (supabase) {
            // Reseller or Streamer account: fetchAllAccounts is intentionally empty for privacy.
            // Sync live account & permissions directly from rpc_rymon_get_account
            try {
              const { data: myAcc, error: myAccErr } = await supabase.rpc('rpc_rymon_get_account', {
                p_username: currentUser.username,
                p_session_token: currentUser.session_token || getStoredSessionToken()
              })
              if (!myAccErr && (myAcc?.auth_error || myAcc?.found === false)) {
                forceRevokedLogout('🔒 Session expired, account deleted, or subscription ended. Please sign in again.')
                return
              }
              if (myAcc && myAcc.found && !isLoggingOutRef.current) {
                if (isAccountExpiredOrBanned(myAcc)) {
                  forceRevokedLogout('🔒 Account suspended or subscription expired. Please contact your Administrator.')
                  return
                }
                setWalletBalance(Number(myAcc.balance) || 0)
                setCurrentUser((prev) => {
                  if (!prev || isLoggingOutRef.current) return null
                  if (
                    prev.balance !== Number(myAcc.balance) ||
                    prev.role !== myAcc.role ||
                    prev.status !== myAcc.status ||
                    prev.expires_at !== myAcc.expires_at ||
                    JSON.stringify(prev.permissions || {}) !== JSON.stringify(myAcc.permissions || {})
                  ) {
                    const updatedUser: RymonAccount = {
                      id: myAcc.id || prev.id,
                      username: myAcc.username || prev.username,
                      email: myAcc.email || prev.email,
                      uplink: myAcc.uplink || prev.uplink,
                      referral_code: myAcc.referral_code || prev.referral_code,
                      balance: Number(myAcc.balance) || 0,
                      role: myAcc.role || prev.role,
                      status: myAcc.status || prev.status,
                      expires_at: myAcc.expires_at || prev.expires_at,
                      permissions: myAcc.permissions || prev.permissions,
                      session_token: prev.session_token || getStoredSessionToken(),
                      local_session_id: prev.local_session_id
                    }
                    localStorage.setItem('rymon_session_user', JSON.stringify(updatedUser))
                    return updatedUser
                  }
                  return prev
                })
              }
            } catch {}
          }
        }
      }
    }

    loadLiveData()

    const syncStaffCollections = async (forceRefresh: boolean = false) => {
      if (!isCurrentSessionValid()) return
      const syncLicenseSeq = ++licenseSnapshotSeqRef.current
      lastStaffSyncAt = Date.now()
      const [lRes, uRes] = await Promise.allSettled([
        fetchAllLicensesResult(currentUser, forceRefresh),
        isStaffManager ? fetchAllAccounts(currentUser, forceRefresh) : Promise.resolve(null)
      ])
      if (!isCurrentSessionValid()) return
      const lOutcome = lRes.status === 'fulfilled' ? lRes.value : { rows: keysListRef.current, remoteOk: false }
      if (lOutcome.remoteOk && syncLicenseSeq === licenseSnapshotSeqRef.current) {
        setKeysList(lOutcome.rows)
        setIsLiveConnected(true)
      }
      if (uRes.status === 'fulfilled' && Array.isArray(uRes.value)) {
        setUsersList(uRes.value)
        if (currentUser?.username) {
          const freshMe = uRes.value.find(
            (u) => (u.username || '').toLowerCase() === currentUser.username.toLowerCase()
          )
          if (freshMe && isAccountExpiredOrBanned(freshMe)) {
            forceRevokedLogout('🔒 Account suspended or subscription expired. Please contact your Administrator.')
            return
          }
        }
      } else if (supabase && currentUser?.username) {
        try {
          const { data: myAcc, error: myAccErr } = await supabase.rpc('rpc_rymon_get_account', {
            p_username: currentUser.username,
            p_session_token: currentUser.session_token || getStoredSessionToken()
          })
          if (!myAccErr && (myAcc?.auth_error || myAcc?.found === false || isAccountExpiredOrBanned(myAcc))) {
            forceRevokedLogout('🔒 Session expired, account deleted, or subscription ended. Please sign in again.')
            return
          }
        } catch {}
      }
    }

    // Periodic 3-minute visibility-gated sweep for staff roles (skip for streamers)
    const statusPollTimer = isStreamerRole
      ? null
      : setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
          void syncStaffCollections()
        }, 180000)

    // Debounced resume refresh when returning to a stale tab (> 60s since last sync)
    let visibilitySyncTimer: ReturnType<typeof setTimeout> | null = null
    const handleVisibilitySync = () => {
      if (isStreamerRole || !isMounted) return
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        if (visibilitySyncTimer) {
          clearTimeout(visibilitySyncTimer)
          visibilitySyncTimer = null
        }
        return
      }
      if (Date.now() - lastStaffSyncAt < 60000) return
      if (visibilitySyncTimer) clearTimeout(visibilitySyncTimer)
      visibilitySyncTimer = setTimeout(() => {
        visibilitySyncTimer = null
        if (isMounted && (typeof document === 'undefined' || document.visibilityState === 'visible')) {
          void syncStaffCollections()
        }
      }, 400)
    }
    if (!isStreamerRole && typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilitySync)
    }

    return () => {
      isMounted = false
      if (statusPollTimer) clearInterval(statusPollTimer)
      if (visibilitySyncTimer) clearTimeout(visibilitySyncTimer)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilitySync)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated, currentUser?.username, currentUser?.role])

  useEffect(() => {
    if (!isAuthenticated) return
    const opScope = getCurrentSessionScopeId()
    return subscribeRegistryCrossTabCommits(
      () => {
        crossTabRegistryRevRef.current += 1
        registrySnapshotAppliedSeqRef.current += 1
        const revAtStart = crossTabRegistryRevRef.current
        const commitAtStart = getRegisteredAppsCommitVersion()
        const baselineAtStart = registrySnapshotAppliedSeqRef.current
        fetchRegisteredApps(true)
          .then((apps) => {
            if (crossTabRegistryRevRef.current !== revAtStart) return
            commitRegisteredAppsFromRead(apps, commitAtStart, baselineAtStart, opScope)
          })
          .catch(() => {})
      },
      () => {
        policySnapshotAppliedSeqRef.current += 1
        const revAtStart = ++crossTabPolicyRevRef.current
        const policyCommitAtStart = getSecurityPolicyCommitVersion()
        const policyBaselineAtStart = policySnapshotAppliedSeqRef.current
        syncSecurityPolicyFromSupabase(true)
          .then((syncedPolicy) => {
            if (crossTabPolicyRevRef.current !== revAtStart) return
            commitSecurityPolicyFromRead(
              syncedPolicy,
              policyCommitAtStart,
              policyBaselineAtStart,
              opScope
            )
          })
          .catch(() => {})
      }
    )
  }, [isAuthenticated, currentUser?.username, currentUser?.role])

  // Ensure selected game and connect app fall back gracefully to user's first permitted app
  useEffect(() => {
    if (!isCustomAppMode) {
      const stillPermitted = permittedGenApps.some(
        (a) => (a?.name || '').trim().toLowerCase() === genGame.trim().toLowerCase()
      )
      if (!stillPermitted) {
        const nextFirst = permittedGenApps[0]?.name || ''
        if (genGame !== nextFirst) {
          setGenGame(nextFirst)
          if (nextFirst) {
            localStorage.setItem('rymon_selected_gen_game', nextFirst)
          }
        }
      }
    }
    if (!currentUserLimits.allowTrialKeys && genDuration.toLowerCase().includes('hour')) {
      setGenDuration('1 Day')
    }
    if (genQuantity > currentUserLimits.maxBulk) {
      setGenQuantity(Math.max(1, currentUserLimits.maxBulk))
    }
    if (genDevicesMax > currentUserLimits.maxDevices) {
      setGenDevicesMax(Math.max(1, currentUserLimits.maxDevices))
    }
    if (hasHydratedRegistry && registeredApps.length > 0) {
      if (
        !isCanonicalPrimaryApp(connectSelectedApp) &&
        !findRegisteredAppEntry(registeredApps, connectSelectedApp)
      ) {
        setConnectSelectedApp(PRIMARY_APP_NAME)
        localStorage.setItem('rymon_connect_selected_app', PRIMARY_APP_NAME)
      }
    }
  }, [hasHydratedRegistry, registeredApps, genGame, connectSelectedApp, isCustomAppMode, permittedGenApps, currentUserLimits, genDuration, genQuantity, genDevicesMax])

  // 3. Keep expiry countdown in sync with selected license key (zero secondary table/Realtime sockets)
  useEffect(() => {
    if (!isAuthenticated || !currentKey) return
    const targetLic = keysList.find((k) => k.license_key.toUpperCase() === currentKey.toUpperCase())
    if (targetLic?.expires_at) {
      setExpiryDate(new Date(targetLic.expires_at))
    } else if (targetLic?.status === 'WAITING') {
      setExpiryDate(null)
    }
  }, [isAuthenticated, currentKey, keysList])

  // 4. Dynamic Ping Telemetry & Origin Network Latency Probe (authenticated tabs only)
  useEffect(() => {
    if (!isAuthenticated) return
    let isCancelled = false

    const probeLivePing = async () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
      try {
        const t0 = performance.now()
        await fetch(window.location.origin + '/favicon.svg?t=' + Date.now(), {
          method: 'HEAD',
          cache: 'no-store'
        })
        const measured = Math.max(1, Math.round(performance.now() - t0))
        if (!isCancelled) {
          setPing(measured)
          setIsLiveConnected(true)
        }
      } catch {
        if (!isCancelled) {
          setIsLiveConnected(false)
        }
      }
    }

    probeLivePing()
    const interval = setInterval(probeLivePing, 60000)
    return () => {
      isCancelled = true
      clearInterval(interval)
    }
  }, [isAuthenticated])

  // Fetch real Postgres storage metrics lazily when an owner/admin opens Purge/Delete tab
  useEffect(() => {
    if (!isAuthenticated || activeTab !== 'delete') return
    if (currentUser?.role !== 'owner' && currentUser?.role !== 'admin') return
    let active = true
    fetchDatabaseStorageHealth().then((report) => {
      if (active && report) setDbHealth(report)
    })
    return () => {
      active = false
    }
  }, [isAuthenticated, activeTab, currentUser?.role])

  // 6. REAL AUTHENTICATION HANDLERS
  const beginAuthAttempt = (
    throttleKey: string,
    setLockSeconds: React.Dispatch<React.SetStateAction<number>>,
    lockPrefix: string
  ): boolean => {
    const currentThrottle = getRymonThrottle(throttleKey)
    if (currentThrottle.lockedUntil && currentThrottle.lockedUntil > Date.now()) {
      const rem = Math.ceil((currentThrottle.lockedUntil - Date.now()) / 1000)
      setLockSeconds(rem)
      setAuthError(`🔒 ${lockPrefix} Please wait ${formatLockCountdown(rem)} before trying again.`)
      return false
    }
    const now = Date.now()
    if (now - lastAuthSubmitTime < 2000) {
      setAuthError('⚠️ Please wait a moment before trying again.')
      return false
    }
    setLastAuthSubmitTime(now)
    return true
  }

  const completeAuthSession = (
    throttleKey: string,
    setLockSeconds: React.Dispatch<React.SetStateAction<number>>,
    user: RymonAccount,
    nextTab: TabType
  ) => {
    authSessionInstanceRef.current += 1
    isLoggingOutRef.current = false
    try {
      sessionStorage.removeItem('rymon_explicit_logout')
    } catch {}
    const sessionUser: RymonAccount =
      !user.session_token && !user.local_session_id
        ? {
            ...user,
            local_session_id: `loc_${Date.now().toString(36)}_${authSessionInstanceRef.current}`
          }
        : user
    clearRymonThrottle(throttleKey)
    setLockSeconds(0)
    setCurrentUser(sessionUser)
    setWalletBalance(sessionUser.balance)
    setIsAuthenticated(true)
    localStorage.setItem('rymon_session_user', JSON.stringify(sessionUser))
    setActiveTab(nextTab)
  }

  const handleStaffLogin = async (e: React.FormEvent) => {
    e.preventDefault()
    setAuthError('')

    const cleanUser = staffUsername.trim().toLowerCase()
    if (!cleanUser) {
      setAuthError('Please enter your registered username.')
      return
    }

    const throttleKey = `rymon_auth_lock_${cleanUser}`
    if (!beginAuthAttempt(throttleKey, setStaffLockSeconds, 'Security Lockout: Too many failed login attempts.')) {
      return
    }

    setAuthLoading(true)
    const res = await loginWithCredentials(staffUsername, staffPassword)
    setAuthLoading(false)

    if (res.success && res.user) {
      completeAuthSession(throttleKey, setStaffLockSeconds, res.user, 'overview')
      showToast(`Welcome back, ${res.user.username} (${res.user.role.toUpperCase()})!`)
    } else {
      const failed = recordRymonFailedAttempt(throttleKey, 5, 5 * 60 * 1000)
      if (failed.locked) {
        setStaffLockSeconds(failed.waitSecs)
        setAuthError(`🔒 Account locked for 5 minutes due to 5 consecutive failed login attempts. Please wait ${formatLockCountdown(failed.waitSecs)}.`)
      } else {
        setAuthError(
          `❌ ${res.error || 'Authentication failed. Please verify credentials.'} (${
            failed.remaining === 1 ? '⚠️ 1 attempt' : `${failed.remaining} attempts`
          } remaining before 5-minute security lockout).`
        )
      }
    }
  }

  const handleKeyAuth = async (e: React.FormEvent) => {
    e.preventDefault()
    setAuthError('')

    const throttleKey = 'rymon_keyauth_lock'
    if (!beginAuthAttempt(throttleKey, setKeyLockSeconds, 'Key authentication locked. Too many invalid attempts.')) {
      return
    }

    setAuthLoading(true)
    const res = await verifyLicenseKey(keyInput)
    setAuthLoading(false)

    if (res.valid && res.key) {
      const cleanKey = res.key
      setCurrentKey(cleanKey)
      const exp = res.expiresAt ? new Date(res.expiresAt) : new Date(Date.now() + 30 * 86400000)
      setExpiryDate(exp)
      setKeysList([
        {
          id: cleanKey,
          license_key: cleanKey,
          game: res.game || PRIMARY_APP_NAME,
          plan_duration: res.plan || '30 Days',
          creator_username: 'debajoyti',
          devices_used: res.devicesUsed ?? 0,
          devices_max: res.devicesMax ?? 1,
          device_hwid: res.deviceHwid || '',
          status: (res.status as RymonLicense['status']) || 'ACTIVE',
          is_paused: Boolean(res.isPaused),
          paused_at: res.pausedAt || null,
          expires_at: res.expiresAt || null,
          last_heartbeat: res.lastHeartbeat,
          created_at: res.createdAt
        }
      ])

      const streamerUser: RymonAccount = {
        id: 'usr-streamer',
        username: 'License Holder',
        email: 'portal@greenvest.shop',
        role: 'streamer',
        balance: 0,
        uplink: 'debajoyti',
        status: 'ACTIVE'
      }
      completeAuthSession(throttleKey, setKeyLockSeconds, streamerUser, 'license')
      localStorage.setItem('rymon_remote_key', cleanKey)
      localStorage.setItem('rymon_remote_expiry', exp.toISOString())
      showToast(`Connected license ${cleanKey}!`)
    } else {
      const failed = recordRymonFailedAttempt(throttleKey, 5, 5 * 60 * 1000)
      if (failed.locked) {
        setKeyLockSeconds(failed.waitSecs)
        setAuthError(`🔒 Key authentication locked for 5 minutes due to 5 invalid attempts. Please wait ${formatLockCountdown(failed.waitSecs)}.`)
      } else {
        setAuthError(`❌ ${res.error || 'Invalid license key.'} (${failed.remaining} attempt${failed.remaining === 1 ? '' : 's'} remaining before 5-minute security lockout).`)
      }
    }
  }

  const handleLogout = () => {
    authSessionInstanceRef.current += 1
    isLoggingOutRef.current = true
    licenseSnapshotSeqRef.current += 1
    bootRegistryReqRef.current += 1
    lastCommittedRegistryVersionRef.current = getRegisteredAppsCommitVersion()
    void logoutBackend()
    try {
      localStorage.removeItem('rymon_session_user')
      localStorage.removeItem('rymon_remote_key')
      localStorage.removeItem('rymon_remote_expiry')
      sessionStorage.setItem('rymon_explicit_logout', 'true')
    } catch {}

    // Clean up browser address bar query parameters (?key=..., ?k=..., etc.)
    if (typeof window !== 'undefined' && window.history?.replaceState) {
      try {
        const cleanPath = window.location.pathname || '/'
        window.history.replaceState({}, document.title, cleanPath)
      } catch {}
    }

    setIsAuthenticated(false)
    setCurrentUser(null)
    setCurrentKey('')
    setIsLiveConnected(false)
    setKeysList([])
    setUsersList([])
    setActivities([])
    setReferralList([])
    setDbHealth(null)
    setPing(null)
    setStaffUsername('')
    setStaffPassword('')
    setKeyInput('')
    setAuthError('')
    setTargetExtendKey('')
    setSelectedSnippetAppId(null)
    setRegisteredApps(getLocalRegisteredApps())
    setEditingApp(null)
    setPendingPolicyMirrorRetry(null)
    setUnfinishedGlobalMirrorPending(false)
    setEditAppLoading(false)
    setAppsLoading(false)
    setNewAppName('')
    setNewAppPackage('')
    setNewAppDesc('')
    setNewAppVersion('1.0.0')
    setNewAppVersionMode('strict')
    setConnectCustomAppVersion('1.0.0')
    setConnectCustomAppMode('strict')
    setIsRegisteringConnectApp(false)
    setConnectConflictPending(false)
    setHasHydratedRegistry(!supabase)
    connectRegFormRevRef.current += 1
    setConnectVersionSaving(false)
    testConnectIsAutoRef.current = true
    testConnectAutoDefaultRef.current = '1.0.0'
    setTestConnectVersion('1.0.0')
    connectBaselineRef.current = null
    setAppActionError('')
    setAppActionSuccess('')
    setFlippedAppIds({})
    setRevealedCurlCardKeys({})
    setRevealedDownloadCardKeys({})
    setKeyGameFilter(ALL_GAMES_FILTER)
    setActiveTab('overview')
  }

  // ── Key Inspection Navigation & Rate Limiter (Max 3 different keys per hour for portal users) ──
  const getControlledKeysThisHour = (): string[] => {
    try {
      const username = currentUser?.username || 'portal'
      const raw = localStorage.getItem(`rymon_webctrl_keys_${username}`)
      if (!raw) return []
      const list: Array<{ key: string; timestamp: number }> = JSON.parse(raw)
      const cutoff = Date.now() - 3600000
      const valid = list.filter((item) => item.timestamp > cutoff)
      return Array.from(new Set(valid.map((item) => item.key.toUpperCase())))
    } catch {
      return []
    }
  }

  const handleSelectRemoteKey = (targetKey: string): boolean => {
    if (!targetKey) {
      setCurrentKey('')
      return true
    }
    const clean = targetKey.trim().toUpperCase()

    if (isOwner || currentUser?.role === 'admin' || currentUser?.role === 'reseller') {
      setCurrentKey(clean)
      return true
    }

    const username = currentUser?.username || 'portal'
    const recentKeys = getControlledKeysThisHour()

    if (recentKeys.includes(clean)) {
      setCurrentKey(clean)
      return true
    }

    if (recentKeys.length >= 3) {
      showToast(
        `⛔ HOURLY KEY LIMIT: Portal sessions can inspect up to 3 different keys per hour (${recentKeys.join(', ')}).`
      )
      return false
    }

    // Record new key in current hour window
    try {
      const raw = localStorage.getItem(`rymon_webctrl_keys_${username}`)
      const list: Array<{ key: string; timestamp: number }> = raw ? JSON.parse(raw) : []
      const cutoff = Date.now() - 3600000
      const pruned = list.filter((item) => item.timestamp > cutoff)
      pruned.push({ key: clean, timestamp: Date.now() })
      localStorage.setItem(`rymon_webctrl_keys_${username}`, JSON.stringify(pruned))
    } catch {}

    setCurrentKey(clean)
    return true
  }

  // 7. KEY GENERATION ENGINE WITH DYNAMIC DEFAULT + PER-APP + INDIVIDUAL USER PRICING
  const effectiveUserPrices = useMemo(() => {
    return getEffectivePriceMap(currentUser?.username, currentUser?.role, genGame)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentUser?.username, currentUser?.role, genGame, globalPrices, appPricesMaps, allCustomUserMaps])

  const hasCustomPricingForCurrentUser = useMemo(() => {
    if (!currentUser?.username) return false
    const cleanU = currentUser.username.trim().toLowerCase()
    return Object.keys(allCustomUserMaps).some(
      (k) => k.toLowerCase() === cleanU || k.toLowerCase().startsWith(cleanU + '::')
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentUser?.username, allCustomUserMaps])

  const basePlanPrice = effectiveUserPrices[genDuration] ?? 35
  const unitPlanPrice = basePlanPrice
  const singleKeyPrice = unitPlanPrice * Math.max(1, genDevicesMax)
  const projectedInvoice = singleKeyPrice * Math.max(1, genQuantity)

  const resolveUserOverrideKey = (username: string, appScope: string = '') => {
    const cleanU = username.trim()
    const cleanApp = appScope.trim()
    if (!cleanApp) return cleanU
    const canonicalApp = isCanonicalPrimaryApp(cleanApp) ? PRIMARY_APP_NAME : cleanApp.toLowerCase()
    return `${cleanU}::${canonicalApp}`
  }

  const handleSelectPricingAppTarget = (appName: string) => {
    pricingOpSeqRef.current += 1
    setPricingAppTarget(appName)
    if (!appName) {
      setGlobalPrices(getGlobalPriceMap())
      return
    }
    const existingAppMap = getAppPriceMap(appName)
    setGlobalPrices(existingAppMap ? { ...getGlobalPriceMap(), ...existingAppMap } : getGlobalPriceMap())
  }

  const handleSaveGlobalDefaultPrices = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!isRootOwner) {
      showToast('🔒 Permission Denied: Only Root Owner (@debajoyti) can edit global or per-app base pricing.', 'warning')
      return
    }
    if (pricingBusy) return
    const capturedTarget = pricingAppTarget
    const capturedPrices = { ...globalPrices }
    const capturedSeq = ++pricingOpSeqRef.current
    setPricingBusy(true)
    try {
      if (capturedTarget) {
        const res = await saveAppPriceMapWithSync(capturedTarget, capturedPrices)
        if (!res.success) {
          if (pricingOpSeqRef.current === capturedSeq) {
            setGlobalPrices(res.prices)
          }
          showToast(`❌ ${res.error || `Failed to save rates for "${capturedTarget}".`}`, 'danger')
          return
        }
        setAppPricesMaps(getAllAppPriceMaps())
        if (pricingOpSeqRef.current === capturedSeq) {
          setGlobalPrices(res.prices)
        }
        showToast(`✓ Saved dedicated rates for "${capturedTarget}"!`, 'success')
        return
      }
      const res = await saveGlobalPriceMapWithSync(capturedPrices)
      if (!res.success) {
        if (pricingOpSeqRef.current === capturedSeq) {
          setGlobalPrices(res.prices)
        }
        showToast(`❌ ${res.error || 'Failed to save default prices.'}`, 'danger')
        return
      }
      if (pricingOpSeqRef.current === capturedSeq) {
        setGlobalPrices(res.prices)
      }
      if (!targetPriceUser || !getUserCustomPriceMap(targetPriceUser)) {
        setCustomUserPrices(res.prices)
      }
      showToast('✓ Default key prices updated for all Resellers & Admins!', 'success')
    } finally {
      setPricingBusy(false)
    }
  }

  const handleResetGlobalDefaultPrices = async () => {
    if (!isRootOwner) {
      showToast('🔒 Permission Denied: Only Root Owner (@debajoyti) can reset global pricing.', 'warning')
      return
    }
    if (pricingBusy) return
    const capturedTarget = pricingAppTarget
    const capturedSeq = ++pricingOpSeqRef.current
    setPricingBusy(true)
    try {
      if (capturedTarget) {
        const res = await clearAppPriceMapWithSync(capturedTarget)
        if (!res.success) {
          showToast(`❌ ${res.error || `Failed to clear custom rates for "${capturedTarget}".`}`, 'danger')
          return
        }
        setAppPricesMaps(getAllAppPriceMaps())
        if (pricingOpSeqRef.current === capturedSeq) {
          setGlobalPrices(getGlobalPriceMap())
        }
        showToast(`↺ Cleared custom app rates for "${capturedTarget}" (now uses global default).`, 'success')
        return
      }
      const res = await saveGlobalPriceMapWithSync(DEFAULT_KEY_PRICES)
      if (!res.success) {
        showToast(`❌ ${res.error || 'Failed to restore default key prices.'}`, 'danger')
        return
      }
      if (pricingOpSeqRef.current === capturedSeq) {
        setGlobalPrices(res.prices)
      }
      showToast('↺ Default key prices restored to factory defaults.', 'success')
    } finally {
      setPricingBusy(false)
    }
  }

  const handleSelectTargetPriceUser = (username: string, appScope: string = '') => {
    setTargetPriceUser(username)
    setTargetPriceAppScope(appScope)
    if (!username) {
      setCustomUserPrices({ ...getGlobalPriceMap() })
      return
    }
    const lookupKey = resolveUserOverrideKey(username, appScope)
    const existing = getUserCustomPriceMap(lookupKey)
    const fallbackBase = (appScope ? getAppPriceMap(appScope) : null) || getGlobalPriceMap()
    setCustomUserPrices(existing ? { ...fallbackBase, ...existing } : { ...fallbackBase })
  }

  const handleSaveIndividualUserPrices = (e: React.FormEvent) => {
    e.preventDefault()
    if (!targetPriceUser) {
      alert('Please select a target Admin or Reseller first.')
      return
    }
    const lookupKey = resolveUserOverrideKey(targetPriceUser, targetPriceAppScope)
    saveUserCustomPriceMap(lookupKey, customUserPrices)
    setAllCustomUserMaps(getAllUserCustomPriceMaps())
    showToast(
      `👑 Custom key prices saved for @${targetPriceUser}${targetPriceAppScope ? ` (${targetPriceAppScope})` : ''}!`
    )
  }

  const handleClearIndividualUserPrices = (username: string, appScope: string = '') => {
    const lookupKey = resolveUserOverrideKey(username, appScope)
    clearUserCustomPriceMap(lookupKey)
    setAllCustomUserMaps(getAllUserCustomPriceMaps())
    if (
      (targetPriceUser || '').toLowerCase() === (username || '').toLowerCase() &&
      targetPriceAppScope.toLowerCase() === appScope.toLowerCase()
    ) {
      const fallbackBase = (appScope ? getAppPriceMap(appScope) : null) || getGlobalPriceMap()
      setCustomUserPrices({ ...fallbackBase })
    }
    showToast(`Reverted @${username}${appScope ? ` (${appScope})` : ''} to default rates.`)
  }

  const handleGenerateKey = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!currentUser || authLoading) return
    setGenError('')

    const targetGameName = (isCustomAppMode ? customAppNameInput.trim() : genGame).trim()
    if (isCustomAppMode && !customAppNameInput.trim()) {
      setGenError('Please enter a custom app name')
      return
    }
    if (!currentUserLimits.canGenerateKeys) {
      setGenError('Permission Denied: Key generation is paused/disabled for your account. Contact @debajoyti.')
      return
    }
    if (!targetGameName) {
      setGenError('No permitted application selected. Contact @debajoyti to grant app access.')
      return
    }

    if (isCustomAppMode && !isRootOwner) {
      setGenError('Permission Denied: Only Root Founder (@debajoyti) can register new application names.')
      return
    }
    if (!isCustomAppMode && !isUserAllowedForApp(currentUser, targetGameName, securityPolicy, registeredApps)) {
      setGenError(`Permission Denied: Your account is not authorized for "${targetGameName}". Contact @debajoyti for access.`)
      return
    }

    // Lifetime Key Absolute Ban
    if (genDuration.toLowerCase().includes('lifetime')) {
      setGenError('Policy Violation: Lifetime keys are prohibited on this platform (Max validity cap: 30 Days).')
      return
    }

    // Trial Key (2 Hours) Role & Per-User Policy Limits
    if (genDuration.toLowerCase().includes('hour') && !currentUserLimits.allowTrialKeys) {
      setGenError(`Policy Violation: Trial (2 Hours) key generation is disabled for your ${currentUser.role} account.`)
      return
    }

    // Admin & Reseller Device / Bulk Limits (with Per-User Overrides):
    if (genDevicesMax > currentUserLimits.maxDevices) {
      setGenError(`Policy Restriction: Your account is limited to a maximum of ${currentUserLimits.maxDevices} device(s) per key.`)
      return
    }
    if (genQuantity > currentUserLimits.maxBulk) {
      setGenError(`Policy Restriction: Your account is limited to generating a maximum of ${currentUserLimits.maxBulk} keys per batch.`)
      return
    }

    // If custom name was entered and is not yet in registered apps, save it automatically
    if (isCustomAppMode && customAppNameInput.trim()) {
      const trimmed = customAppNameInput.trim()
      const alreadyExists = registeredApps.some((a) => (a?.name || '').toLowerCase() === trimmed.toLowerCase())
      if (!alreadyExists) {
        const opScope = getCurrentSessionScopeId()
        try {
          const { apps: updated, commitVersion } = await addRegisteredAppWithResult(
            {
              name: trimmed,
              platform: 'Custom Platform',
              icon: '🎮',
              description: 'Custom KeyAuth Application'
            },
            opScope
          )
          commitRegisteredAppsFromWrite(updated, commitVersion, opScope)
          if (!isRegistrySessionActive(opScope)) return
        } catch (err: unknown) {
          if (isRegistrySessionActive(opScope)) {
            setGenError(err instanceof Error ? err.message : 'Failed to register custom application.')
          }
          return
        }
      }
      setGenGame(trimmed)
      try {
        localStorage.setItem('rymon_selected_gen_game', trimmed)
      } catch {}
      setIsCustomAppMode(false)
      setCustomAppNameInput('')
    } else {
      localStorage.setItem('rymon_selected_gen_game', targetGameName)
    }

    setAuthLoading(true)
    let res: Awaited<ReturnType<typeof generateLicenseKeyBackend>>
    try {
      res = await generateLicenseKeyBackend({
        creator: currentUser,
        game: targetGameName,
        duration: genDuration,
        customPrefix: genCustomPrefix,
        devicesMax: genDevicesMax,
        quantity: genQuantity
      })
    } finally {
      setAuthLoading(false)
    }

    if (res.success && res.key) {
      const mintedKeys = res.keys && res.keys.length > 0 ? res.keys : [res.key]
      setGenCreatedKeysList(mintedKeys)
      setGenCreatedGame(targetGameName)
      if (res.remainingBalance !== undefined) {
        setWalletBalance(res.remainingBalance)
        const updatedUser = { ...currentUser, balance: res.remainingBalance }
        setCurrentUser(updatedUser)
        localStorage.setItem('rymon_session_user', JSON.stringify(updatedUser))
      }
      const createdCount = mintedKeys.length
      const resolvedKeys = mintedKeys.filter((k): k is string => typeof k === 'string' && k.length > 0)
      if (canUseIsland && resolvedKeys.length > 0) {
        emitIslandKeyMint({
          keys: resolvedKeys,
          duration: genDuration,
          gameName: targetGameName,
          onCopyKeys: () =>
            resolvedKeys.length > 1
              ? handleCopyMultipleKeys(resolvedKeys, 'generated')
              : handleCopyKey(resolvedKeys[0], true),
          onCopySlip: () =>
            resolvedKeys.length > 1
              ? handleCopyAllDeliverySlips(resolvedKeys, genDuration, targetGameName)
              : handleCopyDeliverySlip(resolvedKeys[0], genDuration, targetGameName),
        })
      } else {
        showToast(
          createdCount > 1
            ? `⚡ Generated ${createdCount} keys (${genDuration})! Wallet updated.`
            : `Key ${res.key} generated! Wallet balance updated.`,
          'success'
        )
      }
      // Refresh list
      refreshLicensesCommitted(currentUser)
      fetchAllAccounts(currentUser).then(setUsersList)
      fetchAllActivities(currentUser).then(setActivities)
    } else if (res.authError) {
      licenseSnapshotSeqRef.current += 1
      try {
        localStorage.removeItem('rymon_session_user')
      } catch {}
      setIsAuthenticated(false)
      setCurrentUser(null)
      setAuthError('🔒 Session expired or missing server token. Please sign in again to generate keys.')
      showToast('Session expired — please sign in again.')
    } else {
      setGenError(res.error || 'Failed to generate key.')
    }
  }

  // Save & Select Custom Target Game / App (Debajoyti Exclusively)
  const handleSaveCustomTargetApp = async () => {
    if ((currentUser?.username || '').toLowerCase() !== 'debajoyti') {
      showToast('🔒 Permission Denied: Only Root Founder (@debajoyti) can create new custom game names.')
      return
    }
    const trimmed = customAppNameInput.trim()
    if (!trimmed) {
      showToast('⚠️ Please type an app or game name first.')
      return
    }
    const opScope = getCurrentSessionScopeId()
    try {
      const { apps: updated, commitVersion } = await addRegisteredAppWithResult(
        {
          name: trimmed,
          platform: 'Custom Platform',
          icon: '🎮',
          description: 'Custom KeyAuth Application'
        },
        opScope
      )
      commitRegisteredAppsFromWrite(updated, commitVersion, opScope)
      if (!isRegistrySessionActive(opScope)) return
      setGenGame(trimmed)
      try {
        localStorage.setItem('rymon_selected_gen_game', trimmed)
      } catch {}
      setIsCustomAppMode(false)
      setCustomAppNameInput('')
      showToast(`✅ Game target "${trimmed}" saved & selected!`)
    } catch (err: unknown) {
      if (isRegistrySessionActive(opScope)) {
        showToast(`❌ Failed to save game: ${err instanceof Error ? err.message : 'Error'}`)
      }
    }
  }

  // 8. TOP UP / TRANSFER USER BALANCE HANDLER
  const handleTopUpSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (topUpLoading) return
    if (!topUpTargetUser) {
      alert('Please select a target user.')
      return
    }
    const isOwnerSetMode = isOwner && topUpMode === 'set'
    if (topUpAmount === '' || (isOwnerSetMode ? Number(topUpAmount) < 0 : Number(topUpAmount) <= 0)) {
      alert(isOwnerSetMode ? 'Please enter a valid balance (₹0 or greater).' : 'Please enter a valid amount greater than ₹0.')
      return
    }

    setTopUpLoading(true)
    let res: Awaited<ReturnType<typeof topUpUserBalanceBackend>>
    try {
      const effectiveMode = isOwner ? topUpMode : 'add'
      res = await topUpUserBalanceBackend(
        topUpTargetUser,
        Number(topUpAmount),
        effectiveMode,
        currentUser?.username || 'debajoyti'
      )
    } finally {
      setTopUpLoading(false)
    }

    if (res.success && res.newBalance !== undefined) {
      if (res.actorRemainingBalance !== undefined && currentUser) {
        setWalletBalance(res.actorRemainingBalance)
        const updatedMe = { ...currentUser, balance: res.actorRemainingBalance }
        setCurrentUser(updatedMe)
        localStorage.setItem('rymon_session_user', JSON.stringify(updatedMe))
      }
      showToast(
        isOwner
          ? (topUpMode === 'set'
              ? `Success! Exact balance for @${topUpTargetUser} set to ₹${res.newBalance.toLocaleString('en-IN')}`
              : `Success! Credited ₹${Number(topUpAmount).toLocaleString('en-IN')} to @${topUpTargetUser} (New Bal: ₹${res.newBalance.toLocaleString('en-IN')})`)
          : `Transferred ₹${Number(topUpAmount).toLocaleString('en-IN')} from your wallet to @${topUpTargetUser}!`
      )
      setTopUpAmount('')
      fetchAllAccounts(currentUser).then((u) => {
        setUsersList(u)
        if (currentUser?.username && currentUser.username.toLowerCase() === (topUpTargetUser || '').toLowerCase()) {
          setWalletBalance(res.newBalance!)
          setCurrentUser({ ...currentUser, balance: res.newBalance! })
        }
      })
      fetchAllActivities(currentUser).then(setActivities)
    } else {
      alert(res.error || 'Failed to update balance.')
    }
  }

  // 9. TELEMETRY MUTATIONS
  const copyWithFeedback = async (
    value: string,
    successMessage?: string,
    onFailure?: () => void,
    onSuccess?: () => void
  ) => {
    const copySession = authSessionInstanceRef.current
    try {
      if (!navigator?.clipboard?.writeText) {
        throw new Error('Clipboard API unavailable')
      }
      await navigator.clipboard.writeText(value)
      if (authSessionInstanceRef.current !== copySession || isLoggingOutRef.current) return
      onSuccess?.()
      if (successMessage) showToast(successMessage, 'success')
    } catch {
      if (authSessionInstanceRef.current !== copySession || isLoggingOutRef.current) return
      onFailure?.()
      showToast('❌ Clipboard access blocked — please copy manually below.', 'danger')
    }
  }

  const handleOpenAppSdkSection = (app: RegisteredApp) => {
    setSelectedSnippetAppId(String(app.id || app.name))
    showToast(`Viewing connect code for "${app.name}"`, 'info')
    requestAnimationFrame(() => {
      sdkSectionHeadingRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      sdkSectionHeadingRef.current?.focus({ preventScroll: true })
    })
  }

  const handleCopyKey = (keyString: string, withToast: boolean = false) => {
    void copyWithFeedback(
      keyString,
      withToast ? `📋 Copied key ${keyString} to clipboard!` : undefined,
      undefined,
      () => {
        setCopiedKey(keyString)
        setTimeout(() => setCopiedKey(null), 2000)
      }
    )
  }

  const formatDeliverySlip = (key: string, duration?: string, gameName?: string) => {
    const cleanDuration = (duration || '30 Days').trim()
    const cleanGame = gameName || PRIMARY_APP_NAME
    const matchedApp = registeredApps.find(
      (a) =>
        String(a?.name || '').trim().toLowerCase() === cleanGame.toLowerCase() ||
        String(a?.id || '').trim().toLowerCase() === cleanGame.toLowerCase()
    )
    const verInfo = resolveEffectiveAppVersionPolicy(matchedApp, committedSecurityPolicyRef.current)
    const dlUrl = String(matchedApp?.download_url || '').trim()

    return [
      '🔑 PAYMENT SUCCESSFUL — KEYAUTH LICENSE DELIVERY',
      '━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
      `📦 APPLICATION : ${cleanGame} (v${verInfo.version})`,
      `⏳ DURATION : ${cleanDuration}`,
      `🔑 LICENSE KEY : ${key}`,
      ...(dlUrl ? [`📥 DOWNLOAD : ${dlUrl}`] : []),
      '📲 ACTIVATION : Enter your license key inside the application (HWID locked on 1st login)',
      `🌐 PORTAL : https://greenvest.shop/connect?key=${encodeURIComponent(key)}`,
      '━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
      '❤️ Thank you for your purchase!'
    ].join('\n')
  }

  const handleCopyDeliverySlip = (key: string, duration?: string, gameName?: string) => {
    const slip = formatDeliverySlip(key, duration, gameName)
    void copyWithFeedback(
      slip,
      '✅ Payment Successful Delivery Slip copied to clipboard!',
      undefined,
      () => {
        setCopiedDeliverySlip(key)
        setTimeout(() => setCopiedDeliverySlip(null), 2500)
      }
    )
  }

  const handleCopyAllDeliverySlips = (keys: string[], duration?: string, gameName?: string) => {
    if (!keys.length) return
    const slips = keys.map((k) => formatDeliverySlip(k, duration, gameName)).join('\n\n------------------------------\n\n')
    void copyWithFeedback(slips, `✅ Copied ${keys.length} Payment & Delivery Slips to clipboard!`)
  }

  const handleCopyMultipleKeys = (keys: string[], label: string) => {
    if (!keys.length) {
      showToast(`No ${label} keys available to copy.`, 'info')
      return
    }
    void copyWithFeedback(
      keys.join('\n'),
      `📋 Copied ${keys.length} ${label} key${keys.length > 1 ? 's' : ''} to clipboard!`
    )
  }

  const handleDownloadKeysTxt = (keys: string[], label: string) => {
    if (!keys.length) {
      showToast(`No ${label} keys available to download.`)
      return
    }
    const nowStr = new Date().toLocaleString('en-IN')
    const header = [
      '======================================================',
      '        ⚡ RYMON GHOST CONNECT LICENSE KEYS           ',
      '======================================================',
      `Batch Type   : ${label.toUpperCase()} (${keys.length} Key${keys.length > 1 ? 's' : ''})`,
      `Issued By    : @${currentUser?.username || 'debajoyti'}`,
      `Generated At : ${nowStr}`,
      `Portal URL   : https://greenvest.shop/`,
      '======================================================',
      ''
    ].join('\r\n')
    const content = header + keys.join('\r\n') + '\r\n'
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `RYMON_${label.replace(/\s+/g, '_').toUpperCase()}_KEYS_${keys.length}.txt`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
    showToast(`📥 Downloaded ${keys.length} ${label} key${keys.length > 1 ? 's' : ''} as .TXT!`)
  }

  const handleShareKeysWhatsApp = (keys: string[], label: string) => {
    if (!keys.length) {
      showToast(`No ${label} keys available to share.`)
      return
    }
    const msg = [
      `⚡ *RYMON LICENSE KEYS (${label.toUpperCase()})*`,
      `👤 Seller: *@${currentUser?.username || 'debajoyti'}*`,
      `📦 Total Keys: *${keys.length}*`,
      `⏳ Status: *Starts on 1st APK Login*`,
      '',
      ...keys.map((k, idx) => `${idx + 1}. \`${k}\``),
      '',
      `🌐 License Portal: https://greenvest.shop/`
    ].join('\n')
    window.open(`https://wa.me/?text=${encodeURIComponent(msg)}`, '_blank', 'noopener,noreferrer')
  }

  const formatRemainingTime = (
    expiresAt?: string | null,
    status?: string,
    isPaused?: boolean,
    planDuration?: string,
    pausedAt?: string | null
  ) => {
    if (status === 'BANNED') return '🚫 BANNED'
    if (status === 'WAITING' || !expiresAt) return `🟡 ${planDuration || 'Fresh'} (1st Login)`
    const pausedFlag = isLicenseEffectivelyPaused({ status, is_paused: isPaused })
    const diff = pausedFlag
      ? getEffectiveRemainingMs({ expires_at: expiresAt, status, is_paused: true, paused_at: pausedAt }) ?? 0
      : new Date(expiresAt).getTime() - Date.now()
    if (!pausedFlag && (diff <= 0 || status === 'EXPIRED')) return '🔴 EXPIRED'
    if (pausedFlag && diff <= 0) return '⏸️ PAUSED'
    const days = Math.floor(diff / (1000 * 60 * 60 * 24))
    const hours = Math.floor((diff / (1000 * 60 * 60)) % 24)
    const mins = Math.floor((diff / (1000 * 60)) % 60)
    if (days > 0) return `${pausedFlag ? '⏸️ ' : '⏳ '}${days}d ${hours}h ${pausedFlag ? 'frozen' : 'left'}`
    if (hours > 0) return `${pausedFlag ? '⏸️ ' : '⏳ '}${hours}h ${mins}m ${pausedFlag ? 'frozen' : 'left'}`
    return `${pausedFlag ? '⏸️ ' : '⏳ '}${mins}m ${pausedFlag ? 'frozen' : 'left'}`
  }

  const formatLastSeen = (lastHeartbeat?: string | null, status?: string) => {
    if (status === 'WAITING' || !lastHeartbeat) return 'Never used'
    const ts = new Date(lastHeartbeat).getTime()
    if (!Number.isFinite(ts)) return 'Never used'
    const diff = Date.now() - ts
    if (diff < 60000) return 'Active now'
    const mins = Math.floor(diff / 60000)
    if (mins < 60) return `${mins}m ago`
    const hours = Math.floor(mins / 60)
    if (hours < 24) return `${hours}h ago`
    const days = Math.floor(hours / 24)
    if (days < 30) return `${days}d ago`
    return new Date(ts).toLocaleDateString()
  }

  const formatLastLogin = (lastLoginAt?: string | null) => {
    if (!lastLoginAt) return '—'
    const ts = new Date(lastLoginAt).getTime()
    if (!Number.isFinite(ts)) return '—'
    const diff = Date.now() - ts
    if (diff < 60000) return 'Just now'
    const mins = Math.floor(diff / 60000)
    if (mins < 60) return `${mins}m ago`
    const hours = Math.floor(mins / 60)
    if (hours < 24) return `${hours}h ago`
    const days = Math.floor(hours / 24)
    if (days < 30) return `${days}d ago`
    return new Date(ts).toLocaleDateString()
  }

  const getResellerSubscriptionStatus = (user: RymonAccount | null) => {
    if (!user) return null
    const isOwnerUser = user.role === 'owner' || user.username?.toLowerCase() === 'debajoyti'
    if (isOwnerUser) {
      return {
        isLifetime: true,
        label: '👑 FOUNDER PASS',
        sublabel: 'Lifetime Access (Never Expires)',
        timeString: 'Lifetime',
        daysLeft: 9999,
        isExpired: false,
        color: '#fde047',
        bg: 'rgba(250, 204, 21, 0.12)',
        border: 'rgba(250, 204, 21, 0.35)'
      }
    }

    if (!user.expires_at) {
      return {
        isLifetime: false,
        label: '⏳ ACTIVE PASS',
        sublabel: 'Standard Reseller Plan',
        timeString: '30 Days Remaining',
        daysLeft: 30,
        isExpired: false,
        color: '#38bdf8',
        bg: 'rgba(56, 189, 248, 0.12)',
        border: 'rgba(56, 189, 248, 0.35)'
      }
    }

    const expMs = new Date(user.expires_at).getTime()
    const diffMs = expMs - Date.now()
    const isExpired = diffMs <= 0
    const totalSecs = Math.max(0, Math.floor(diffMs / 1000))
    const days = Math.floor(totalSecs / 86400)
    const hours = Math.floor((totalSecs % 86400) / 3600)
    const mins = Math.floor((totalSecs % 3600) / 60)

    let color = '#38bdf8'
    let bg = 'rgba(56, 189, 248, 0.12)'
    let border = 'rgba(56, 189, 248, 0.35)'

    if (isExpired) {
      color = '#ef4444'
      bg = 'rgba(239, 68, 68, 0.15)'
      border = 'rgba(239, 68, 68, 0.45)'
    } else if (days <= 3) {
      color = '#f59e0b'
      bg = 'rgba(245, 158, 11, 0.15)'
      border = 'rgba(245, 158, 11, 0.45)'
    }

    const timeString = isExpired
      ? 'EXPIRED'
      : days > 0
      ? `${days}d ${hours}h left`
      : `${hours}h ${mins}m left`

    return {
      isLifetime: false,
      label: isExpired ? '🔴 PASS EXPIRED' : `⏳ ${timeString}`,
      sublabel: `Ends: ${new Date(expMs).toLocaleDateString()}`,
      timeString,
      daysLeft: days,
      isExpired,
      color,
      bg,
      border
    }
  }

  const handleResetHWID = async (keyString: string) => {
    if (hwidLoadingKeys.has(keyString)) return
    setHwidLoadingKeys((prev) => new Set(prev).add(keyString))
    try {
      const res = await resetHwidBackend(
        keyString,
        currentUser?.username || 'debajoyti',
        currentUser?.role
      )
      if (!res.success) {
        alert(res.message)
        return
      }
      showToast(`🔄 ${res.message}`)
      refreshLicensesCommitted(currentUser)
      fetchAllActivities(currentUser).then(setActivities)
    } finally {
      setHwidLoadingKeys((prev) => {
        const next = new Set(prev)
        next.delete(keyString)
        return next
      })
    }
  }

  const handleDeleteKey = async (keyString: string, keyStatus?: string, isExpiredFlag?: boolean) => {
    if (deleteLoadingKeys.has(keyString)) return
    const canDeleteThisKey =
      isOwner || keyStatus === 'EXPIRED' || keyStatus === 'WAITING' || Boolean(isExpiredFlag)
    if (!canDeleteThisKey) {
      alert(
        'Power restriction: Only the Root Owner can delete an ACTIVE in-use key. You can delete Expired or Unused (Waiting) keys.'
      )
      return
    }
    if (confirm(`Permanently delete license key ${keyString}?`)) {
      setDeleteLoadingKeys((prev) => new Set(prev).add(keyString))
      try {
        const res = await deleteLicenseWithResult(keyString, currentUser?.username || 'debajoyti')
        if (res.success) {
          showToast(`🗑️ Key ${keyString} deleted.`, 'success')
          refreshLicensesCommitted(currentUser)
          fetchAllActivities(currentUser).then(setActivities)
        } else {
          const errMsg = res.error || 'Permission Denied: You cannot delete keys outside your downline.'
          showToast(`❌ ${errMsg}`, 'danger')
          alert(errMsg)
        }
      } finally {
        setDeleteLoadingKeys((prev) => {
          const next = new Set(prev)
          next.delete(keyString)
          return next
        })
      }
    }
  }

  const handleToggleBanKey = async (keyString: string, currentStatus: string) => {
    if (banLoadingKeys.has(keyString)) return
    if (!isOwner && !isAdmin) {
      alert('Power restriction: Resellers cannot ban keys (use Pause instead).')
      return
    }
    setBanLoadingKeys((prev) => new Set(prev).add(keyString))
    try {
      const shouldBan = currentStatus !== 'BANNED'
      const res = await toggleBanStatusBackend(
        keyString,
        'key',
        shouldBan,
        currentUser?.username || 'debajoyti'
      )
      if (res.success) {
        showToast(res.message, 'success')
        refreshLicensesCommitted(currentUser)
        fetchAllActivities(currentUser).then(setActivities)
      } else {
        showToast(`❌ ${res.message}`, 'danger')
        alert(res.message)
      }
    } finally {
      setBanLoadingKeys((prev) => {
        const next = new Set(prev)
        next.delete(keyString)
        return next
      })
    }
  }

  const getEffectiveBulkCreatorFilter = (explicitOverride?: unknown): string | undefined => {
    if (currentUser?.role === 'reseller') return currentUser.username
    const trimmed = typeof explicitOverride === 'string' ? explicitOverride.trim() : ''
    if (trimmed) {
      return trimmed === '__ALL__' ? undefined : trimmed
    }
    if (activeTab === 'keys' && keyCreatorFilter && keyCreatorFilter !== 'ALL') return keyCreatorFilter
    return undefined
  }

  const handleQuickBulkDelete = async (
    keyType: 'expired' | 'unused' | 'all',
    targetCreatorOverride?: string | null
  ) => {
    if (bulkDeletingRef.current) return
    if (keyType === 'all' && !isRootOwner) {
      alert('Power restriction: Only the Root Founder (debajoyti) can wipe ALL active keys.')
      return
    }
    const scopedCreator = getEffectiveBulkCreatorFilter(targetCreatorOverride)
    const scopeKeys = scopedCreator
      ? keysList.filter((k) => (k.creator_username || '').toLowerCase() === scopedCreator.toLowerCase())
      : keysList
    const targetCount =
      keyType === 'expired'
        ? scopeKeys.filter((k) => isLicenseEffectivelyExpired(k)).length
        : keyType === 'unused'
        ? scopeKeys.filter((k) => k.status === 'WAITING' && Number(k.devices_used || 0) === 0).length
        : scopeKeys.length
    if (targetCount === 0) {
      showToast(`No ${keyType.toUpperCase()} keys found${scopedCreator ? ` for @${scopedCreator}` : ''} to delete.`, 'info')
      return
    }
    const scopeText = scopedCreator ? ` (@${scopedCreator})` : ''
    const label =
      keyType === 'expired'
        ? `${targetCount} EXPIRED key(s)${scopeText}`
        : keyType === 'unused'
        ? `${targetCount} UNUSED (WAITING) key(s)${scopeText}`
        : `ALL ${targetCount} KEY(S) (INCLUDING ACTIVE)${scopeText}`
    if (!confirm(`⚠️ Are you sure you want to permanently delete ${label}?`)) {
      return
    }
    bulkDeletingRef.current = true
    try {
      const res = await bulkDeleteKeysWithResult(
        scopedCreator || '__ALL__',
        keyType,
        currentUser?.username || 'debajoyti'
      )
      if (!res.success) {
        const errMsg = res.error || `Failed to purge ${keyType.toUpperCase()} keys${scopeText}.`
        showToast(`❌ ${errMsg}`, 'danger')
        alert(errMsg)
        return
      }
      if (res.count === 0) {
        showToast(`No ${keyType.toUpperCase()} keys needed purging${scopeText}.`, 'info')
      } else {
        showToast(
          `🧹 Purged ${res.count} ${keyType.toUpperCase()} key${res.count === 1 ? '' : 's'}${scopeText}!`,
          'success'
        )
      }
      refreshLicensesCommitted(currentUser)
      fetchAllActivities(currentUser).then(setActivities)
      fetchDatabaseStorageHealth(true).then((report) => {
        if (report) setDbHealth(report)
      })
    } finally {
      bulkDeletingRef.current = false
    }
  }

  const handleToggleUserBan = async (targetUser: string, currentlyBanned: boolean) => {
    if ((targetUser || '').toLowerCase() === 'debajoyti') {
      alert('Action forbidden: Root Owner account cannot be banned.')
      return
    }
    const confirmMsg = currentlyBanned
      ? `Restore and unban account "@${targetUser}"? Any keys paused by account ban will be restored cleanly.`
      : `Revoke access and BAN account "@${targetUser}"?\n\nThis will immediately log them out AND freeze/block all active keys created by @${targetUser}.`
    if (!window.confirm(confirmMsg)) return

    const res = await toggleBanStatusBackend(
      targetUser,
      'user',
      !currentlyBanned,
      currentUser?.username || 'debajoyti'
    )
    if (res.success) {
      showToast(res.message, 'success')
      fetchAllAccounts(currentUser, true).then(setUsersList)
      refreshLicensesCommitted(currentUser)
      fetchAllActivities(currentUser).then(setActivities)
    } else {
      showToast(`❌ ${res.message}`, 'danger')
      alert(res.message)
    }
  }

  const handleDeleteUser = (targetUser: string, targetRole: string, targetUplink: string) => {
    if (!currentUser) return
    const cleanTarget = (targetUser || '').trim()

    if (cleanTarget.toLowerCase() === 'debajoyti') {
      alert('Action forbidden: Root Owner account cannot be deleted.')
      return
    }

    if (cleanTarget.toLowerCase() === 'ryzen' && !isRootOwner) {
      alert('Action forbidden: Owner account @RYZEN cannot be deleted.')
      return
    }

    if (currentUser?.username && cleanTarget.toLowerCase() === currentUser.username.toLowerCase()) {
      alert('Action forbidden: You cannot delete your own active account.')
      return
    }

    if (isOwner) {
      if (!isRootOwner && targetRole === 'owner') {
        alert('Permission Denied: Only the Root Founder can delete Owner accounts.')
        return
      }
    } else if (isAdmin) {
      if (targetRole !== 'reseller' || !currentUser?.username || (targetUplink || '').toLowerCase() !== currentUser.username.toLowerCase()) {
        alert('Permission Denied: Admins can only delete Resellers registered under their own downline.')
        return
      }
    } else {
      alert('Permission Denied: You do not have permission to delete accounts.')
      return
    }

    setDeleteUserCascadeDownlines(false)
    setDeleteUserModalTarget({
      username: cleanTarget,
      role: targetRole,
      uplink: targetUplink
    })
  }

  const handleConfirmDeleteUser = async () => {
    if (!currentUser || !deleteUserModalTarget || deleteUserBusy) return
    const cleanTarget = deleteUserModalTarget.username
    setDeleteUserBusy(true)
    try {
      const res = await deleteAccountBackend(cleanTarget, currentUser, {
        cascadeDownlines: deleteUserCascadeDownlines
      })
      if (res.success) {
        const deletedKeys = res.deletedKeysCount ?? 0
        setDeleteUserModalTarget(null)
        if (userKeyControlTarget && userKeyControlTarget.username.toLowerCase() === cleanTarget.toLowerCase()) {
          setUserKeyControlTarget(null)
        }
        if (keyCreatorFilter.toLowerCase() === cleanTarget.toLowerCase()) {
          setKeyCreatorFilter('ALL')
        }
        showToast(
          `🗑️ Deleted @${cleanTarget} & purged ${deletedKeys} license key${deletedKeys === 1 ? '' : 's'}.`,
          'success'
        )
        fetchAllAccounts(currentUser, true).then(setUsersList)
        refreshLicensesCommitted(currentUser)
        fetchAllActivities(currentUser).then(setActivities)
        fetchDatabaseStorageHealth(true).then((report) => {
          if (report) setDbHealth(report)
        })
      } else {
        alert(`Failed to delete user: ${res.error || 'Unknown error'}`)
      }
    } finally {
      setDeleteUserBusy(false)
    }
  }

  const handleApplyDeleteUserKeys = async () => {
    if (bulkDeletingRef.current) return
    if (!targetDeleteUser) {
      alert('Please select a target scope or user.')
      return
    }
    if (!isRootOwner && deleteKeyType === 'all') {
      alert('Power restriction: Only the Root Owner can delete ALL active keys. You can clean Expired or Unused keys.')
      return
    }
    const isScopedUser = targetDeleteUser !== '__ALL__' && targetDeleteUser.trim() !== ''
    const scopeLabel =
      !isScopedUser
        ? isOwner
          ? 'Entire Platform'
          : isAdmin
          ? 'Your Admin Team'
          : `@${currentUser?.username}`
        : `@${targetDeleteUser}`
    const scopedKeys = isScopedUser
      ? keysList.filter((k) => (k.creator_username || '').toLowerCase() === targetDeleteUser.toLowerCase())
      : keysList
    const scopedCount =
      deleteKeyType === 'expired'
        ? scopedKeys.filter((k) => isLicenseEffectivelyExpired(k)).length
        : deleteKeyType === 'unused'
        ? scopedKeys.filter((k) => k.status === 'WAITING' && Number(k.devices_used || 0) === 0).length
        : scopedKeys.length

    if (scopedCount === 0) {
      showToast(`No ${deleteKeyType} keys found for ${scopeLabel}.`, 'info')
      return
    }
    if (!confirm(`⚠️ Permanently delete ${scopedCount} ${deleteKeyType.toUpperCase()} key(s) belonging strictly to ${scopeLabel}?`)) {
      return
    }
    bulkDeletingRef.current = true
    try {
      const res = await bulkDeleteKeysWithResult(
        targetDeleteUser,
        deleteKeyType,
        currentUser?.username || 'debajoyti'
      )
      if (!res.success) {
        const errMsg = res.error || `Failed to purge ${deleteKeyType} keys (${scopeLabel}).`
        showToast(`❌ ${errMsg}`, 'danger')
        alert(errMsg)
        return
      }
      if (res.count === 0) {
        showToast(`No ${deleteKeyType} keys found for ${scopeLabel}.`, 'info')
      } else {
        showToast(
          `🧹 Purged ${res.count} ${deleteKeyType} key${res.count === 1 ? '' : 's'} (${scopeLabel}).`,
          'success'
        )
      }
      refreshLicensesCommitted(currentUser)
      fetchAllActivities(currentUser).then(setActivities)
      fetchDatabaseStorageHealth(true).then((report) => {
        if (report) setDbHealth(report)
      })
    } finally {
      bulkDeletingRef.current = false
    }
  }

  const handleApplyExtendKey = async () => {
    if (extendLoading || bulkExtendBusy || bulkExtendingRef.current) return
    if (!targetExtendKey) {
      alert('Please select a target key.')
      return
    }
    if (extendAmount < 1) {
      alert('Please select a valid extension duration (minimum 1 day).')
      return
    }
    if (targetExtendKey === '__ALL__') {
      await handleBulkExtendAllKeys(extendAmount, false, undefined, '__ALL__')
      return
    }
    if (targetExtendKey.startsWith('__USER__:')) {
      const targetCreator = targetExtendKey.slice('__USER__:'.length).trim()
      await handleBulkExtendAllKeys(extendAmount, false, undefined, targetCreator)
      return
    }
    const selectedKey = keysList.find((k) => k.license_key === targetExtendKey)
    const cost = isOwner
      ? 0
      : calculateExtensionCost(
          extendAmount,
          currentUser?.username,
          selectedKey?.devices_max || 1,
          currentUser?.role,
          selectedKey?.plan_duration,
          selectedKey?.game
        )
    const currentBal = walletBalance ?? currentUser?.balance ?? 0
    if (!isOwner && currentBal < cost) {
      alert(`Insufficient wallet balance! Extending this key by +${extendAmount} days costs ₹${cost}, but your balance is ₹${currentBal}.`)
      return
    }
    setExtendLoading(true)
    try {
      const res = await extendLicenseBackend(
        targetExtendKey,
        extendAmount,
        currentUser?.username || 'debajoyti'
      )
      if (res.success) {
        if (res.remainingBalance !== undefined && currentUser) {
          setWalletBalance(res.remainingBalance)
          const updatedMe = { ...currentUser, balance: res.remainingBalance }
          setCurrentUser(updatedMe)
          localStorage.setItem('rymon_session_user', JSON.stringify(updatedMe))
        }
        showToast(
          `License ${targetExtendKey} extended by +${extendAmount} days!${
            !isOwner && res.cost ? ` (₹${res.cost} deducted from wallet)` : ''
          }`
        )
        setTargetExtendKey('')
        licenseSnapshotSeqRef.current += 1
        refreshLicensesCommitted(currentUser)
      } else {
        alert(res.error || 'Failed to extend license.')
      }
    } finally {
      setExtendLoading(false)
    }
  }

  const handleCustomerSelfResetHwid = async (targetKey: string) => {
    const clean = (targetKey || '').trim().toUpperCase()
    const clientLimit = securityPolicy.client_hwid_limit_per_day ?? 1
    if (!clean) {
      setSelfResetMsg(`ℹ️ Enter your License Key above first, then click Reset Key HWID (${clientLimit > 0 ? `${clientLimit}/Day` : 'Disabled'}).`)
      showToast('ℹ️ Please enter your License Key first!')
      return
    }
    setSelfResetBusy(true)
    setSelfResetMsg('')
    const isOwnerOverride = Boolean(isOwner)
    const res = await selfServiceResetKeyHwidBackend(
      clean,
      isOwnerOverride,
      currentUser?.username || 'WebUser'
    )
    setSelfResetBusy(false)
    setSelfResetMsg(res.message)
    showToast(res.message)
    if (res.success) {
      setKeysList((prev) =>
        prev.map((k) =>
          k.license_key.toUpperCase() === clean
            ? { ...k, device_hwid: '', devices_used: 0, last_heartbeat: undefined }
            : k
        )
      )
    }
  }

  // 12. REFERRAL ONBOARDING & CONNECT API HANDLERS
  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault()
    setRegLoading(true)
    setRegError('')

    const res = await registerWithReferral(regUsername, regPassword, regEmail, regInviteCode)
    setRegLoading(false)

    if (res.success && res.user) {
      isLoggingOutRef.current = false
      try {
        sessionStorage.removeItem('rymon_explicit_logout')
      } catch {}
      setCurrentUser(res.user)
      setWalletBalance(res.user.balance)
      setIsAuthenticated(true)
      localStorage.setItem('rymon_session_user', JSON.stringify(res.user))
      showToast(`Welcome! You are registered as ${res.user.role.toUpperCase()} (Starting Balance: ₹${res.user.balance.toLocaleString('en-IN')})`)
      setActiveTab('overview')
    } else {
      setRegError(res.message || 'Registration failed. Check referral code.')
    }
  }

  const handleCreateReferral = async (e: React.FormEvent) => {
    e.preventDefault()
    if (refCreating) return
    if (!isOwner && refTargetRole !== 'reseller') {
      alert('Power restriction: Only Owners (debajoyti & ryzen) can issue Administrator invite codes. Admins can only invite downline Resellers.')
      return
    }
    const actorPrimaryAllowed = isRootOwner || isUserAllowedForApp(currentUser, PRIMARY_APP_NAME, securityPolicy, registeredApps)
    const actorWildcardAllowed = isRootOwner || Boolean(currentUser?.permissions?.allow_custom_apps)
    const effectiveAllowPrimary = Boolean(refAllowPrimaryApp && actorPrimaryAllowed)
    const effectiveAllowedCustomApps = refSelectedApps.filter(
      (appName) => isRootOwner || isUserAllowedForApp(currentUser, appName, securityPolicy, registeredApps)
    )
    const invitePerms: RymonPermissionsMathShape | null = isOwner
      ? {
          dashboard: true,
          generate_key: Boolean(refCanGenerate && currentUserLimits.canGenerateKeys),
          license_keys: true,
          telegram_bot: false,
          account_settings: true,
          app_access_explicit: true,
          allow_primary_app: effectiveAllowPrimary,
          allow_custom_apps: Boolean(refAllowAllCustom && actorWildcardAllowed),
          allowed_apps: [
            ...(effectiveAllowPrimary ? [PRIMARY_APP_NAME] : []),
            ...effectiveAllowedCustomApps
          ],
          allow_trial_keys: !currentUserLimits.allowTrialKeys
            ? false
            : refTrialMode === 'inherit'
            ? null
            : refTrialMode === 'allow'
        }
      : null

    setRefCreating(true)
    const bal = typeof refInitialBal === 'number' ? refInitialBal : 0
    let res: Awaited<ReturnType<typeof createReferralCode>>
    try {
      res = await createReferralCode(
        currentUser?.username || 'debajoyti',
        isOwner ? refTargetRole : 'reseller',
        bal,
        refCustomCode,
        refMaxUses,
        refSubDays,
        invitePerms
      )
    } finally {
      setRefCreating(false)
    }
    if (res.success) {
      if (res.remainingBalance !== undefined && currentUser) {
        setWalletBalance(res.remainingBalance)
        const updatedMe = { ...currentUser, balance: res.remainingBalance }
        setCurrentUser(updatedMe)
        localStorage.setItem('rymon_session_user', JSON.stringify(updatedMe))
      }
      showToast(`Created ${refSubDays}D subscription invite code: ${res.code}`, 'success')
      setRefCustomCode('')
      setRefInitialBal('')
      const updatedList = await fetchReferralCodes(currentUser)
      setReferralList(updatedList)
    } else {
      alert(res.message || 'Failed to create referral code')
    }
  }

  const handleDeleteReferral = async (id: number, code?: string) => {
    if (!confirm('Are you sure you want to permanently delete this invite code from the database?')) return
    const success = await deleteReferralCode(id, code, currentUser?.username || 'debajoyti')
    if (success) {
      setReferralList((prev) => prev.filter((r) => r.id !== id && (!code || r.code !== code)))
      showToast('Invite code permanently deleted from database', 'success')
    } else {
      showToast('❌ Failed to delete invite code. Check permissions or retry.', 'danger')
    }
  }

  const handleCopyReferral = (code: string) => {
    void copyWithFeedback(
      code,
      `Copied ${code} to clipboard`,
      undefined,
      () => {
        setCopiedRefCode(code)
        setTimeout(() => setCopiedRefCode(null), 2500)
      }
    )
  }

  const openRenewConfirmModal = (targetUsername: string, days: 30 | 60) => {
    setRenewConfirmTarget(targetUsername)
    setRenewConfirmDays(days)
  }

  const handleRenewUserSubscription = async () => {
    if (!renewConfirmTarget || renewConfirmLoading) return
    setRenewConfirmLoading(true)
    let res: Awaited<ReturnType<typeof renewUserSubscriptionBackend>>
    try {
      res = await renewUserSubscriptionBackend(
        renewConfirmTarget,
        renewConfirmDays,
        currentUser?.username || 'debajoyti'
      )
    } finally {
      setRenewConfirmLoading(false)
    }
    setRenewConfirmTarget(null)
    if (res.success) {
      if (res.remainingBalance !== undefined && currentUser) {
        setWalletBalance(res.remainingBalance)
        const updatedMe = { ...currentUser, balance: res.remainingBalance }
        setCurrentUser(updatedMe)
        localStorage.setItem('rymon_session_user', JSON.stringify(updatedMe))
      }
      showToast(`✅ ${res.message}`, 'success')
      fetchAllAccounts(currentUser).then(setUsersList)
      refreshLicensesCommitted(currentUser)
      fetchAllActivities(currentUser).then(setActivities)
    } else {
      alert(`Error: ${res.message}`)
    }
  }

  const handleResetUserPassword = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!pwdModalUser || pwdLoading) return
    if (!pwdNewValue.trim() || pwdNewValue.trim().length < 4) {
      alert('Password must be at least 4 characters.')
      return
    }
    setPwdLoading(true)
    let res: Awaited<ReturnType<typeof resetUserPasswordBackend>>
    try {
      res = await resetUserPasswordBackend(
        pwdModalUser,
        pwdNewValue.trim(),
        currentUser?.username || 'debajoyti'
      )
    } finally {
      setPwdLoading(false)
    }
    if (res.success) {
      showToast(`🔑 ${res.message}`, 'success')
      fetchAllAccounts(currentUser).then(setUsersList)
      fetchAllActivities(currentUser).then(setActivities)
      setPwdModalUser(null)
      setPwdNewValue('')
    } else {
      alert(res.message)
    }
  }

  const handleSaveSecurityPolicy = async (
    patch: Partial<SovereignSecurityPolicy>,
    syncAppVersionMirror: boolean = false
  ) => {
    if (!isRootOwner) {
      showToast('🔒 Permission Denied: Only Root Owner (@debajoyti) can modify global security policies.')
      return
    }
    const hasLatest = 'apk_latest_version' in patch
    const hasMin = 'apk_min_version' in patch
    const cleanLatest = hasLatest ? String(patch.apk_latest_version || '').trim() : ''
    const cleanMin = hasMin ? (String(patch.apk_min_version || '').trim() || cleanLatest) : ''
    if (hasLatest && cleanLatest && !isComparableSemVer(cleanLatest)) {
      showToast('❌ Invalid Latest Version format (use e.g. 1.0.0 or 1.1.1)')
      return
    }
    if (hasMin && cleanMin && !isComparableSemVer(cleanMin)) {
      showToast('❌ Invalid Min Version format (use e.g. 1.0.0 or 1.1.1)')
      return
    }
    const normalizedPatch: Partial<SovereignSecurityPolicy> = {
      ...patch,
      ...(hasLatest ? { apk_latest_version: cleanLatest || patch.apk_latest_version } : {}),
      ...(hasMin ? { apk_min_version: cleanMin || cleanLatest } : {})
    }
    setSecurityPolicy((prev) => ({ ...prev, ...normalizedPatch }))
    const policyOpScope = getCurrentSessionScopeId()
    const res = await saveSovereignSecurityPolicy(normalizedPatch, {
      skipAppsSync: !syncAppVersionMirror,
      forceAppsSync: syncAppVersionMirror
    })
    if (!isRegistrySessionActive(policyOpScope)) return
    if (res.success || res.partialSyncError) {
      commitSecurityPolicyFromWrite(res.policy, normalizedPatch)
    } else {
      applyCommittedSecurityPolicy(res.policy)
    }
    if (res.registeredApps && typeof res.commitVersion === 'number') {
      commitRegisteredAppsFromWrite(res.registeredApps, res.commitVersion, policyOpScope)
    }
    if (!res.success) {
      if (res.partialSyncError) {
        setUnfinishedGlobalMirrorPending(true)
        showToast(`⚠️ Global policy saved, but external kernal sync failed: ${res.error || 'Retry sync.'}`)
        const refreshStartVersion = getRegisteredAppsCommitVersion()
        const refreshSnapshotBaseline = registrySnapshotAppliedSeqRef.current
        fetchRegisteredApps(true)
          .then((apps) => {
            commitRegisteredAppsFromRead(
              apps,
              refreshStartVersion,
              refreshSnapshotBaseline,
              policyOpScope
            )
          })
          .catch(() => {})
      } else {
        showToast(`❌ Failed to save policy: ${res.error || 'Please sign in again.'}`)
      }
      return
    }
    if (syncAppVersionMirror) {
      setUnfinishedGlobalMirrorPending(false)
    }
    if (canUseIsland && res.policy.apk_force_update) {
      emitIslandPolicyAlert({
        title: `Version Enforcement v${res.policy.apk_latest_version}`,
        subtitle: `Min v${res.policy.apk_min_version} active for default KeyAuth handshakes.${res.policy.apk_release_notes ? ` ${res.policy.apk_release_notes}` : ''}`,
        forceUpdate: true,
        maintenance: false,
      })
      return
    }
    showToast('🛡️ RYMON Enterprise Security Policy saved!')
  }

  const handleTogglePauseKey = async (keyString: string) => {
    // Prevent double-tap: if already in-flight for this key, ignore
    if (pauseLoadingKeys.has(keyString)) return

    const existingKey = keysList.find((k) => k.license_key === keyString)
    const wasPaused = isLicenseEffectivelyPaused(existingKey)
    const nextPaused = !wasPaused
    const nextStatus = nextPaused ? 'PAUSED' : existingKey?.expires_at ? 'ACTIVE' : 'WAITING'
    const optimisticPausedAt = nextPaused ? new Date().toISOString() : null

    licenseSnapshotSeqRef.current += 1
    // 1. Optimistic UI update: 0ms visual feedback
    setKeysList((prev) =>
      prev.map((k) =>
        k.license_key === keyString
          ? {
              ...k,
              is_paused: nextPaused,
              paused_at: optimisticPausedAt,
              status: nextStatus as 'ACTIVE' | 'WAITING' | 'EXPIRED' | 'BANNED' | 'PAUSED'
            }
          : k
      )
    )

    setPauseLoadingKeys((prev) => new Set(prev).add(keyString))

    const revertPauseOptimistic = () => {
      licenseSnapshotSeqRef.current += 1
      setKeysList((prev) =>
        prev.map((k) =>
          k.license_key === keyString
            ? {
                ...k,
                is_paused: wasPaused,
                paused_at: existingKey?.paused_at ?? null,
                status: (existingKey?.status || 'ACTIVE') as 'ACTIVE' | 'WAITING' | 'EXPIRED' | 'BANNED' | 'PAUSED'
              }
            : k
        )
      )
    }

    try {
      const res = await togglePauseLicenseBackend(keyString, currentUser?.username || 'debajoyti')
      if (res.success) {
        licenseSnapshotSeqRef.current += 1
        showToast(res.message)
        setKeysList((prev) =>
          prev.map((k) =>
            k.license_key === keyString
              ? {
                  ...k,
                  is_paused: res.is_paused,
                  paused_at: res.is_paused ? (res.pausedAt ?? k.paused_at ?? optimisticPausedAt) : null,
                  status: res.status as 'ACTIVE' | 'WAITING' | 'EXPIRED' | 'BANNED' | 'PAUSED',
                  expires_at: res.newExpiresAt !== undefined ? res.newExpiresAt : k.expires_at
                }
              : k
          )
        )
        if (currentKey === keyString && res.newExpiresAt) {
          setExpiryDate(new Date(res.newExpiresAt))
        }
      } else {
        revertPauseOptimistic()
        alert(`Error: ${res.message}`)
      }
    } catch (err: any) {
      revertPauseOptimistic()
      alert(`Error toggling key pause: ${err?.message || err}`)
    } finally {
      // Always unblock the button, success or failure
      setPauseLoadingKeys((prev) => {
        const next = new Set(prev)
        next.delete(keyString)
        return next
      })
    }
  }

  const handleBulkPauseAllKeys = async (pauseState: boolean, targetCreatorOverride?: string | null) => {
    if (isBulkPausing) return
    const creatorFilter = getEffectiveBulkCreatorFilter(targetCreatorOverride)
    if (pauseState && creatorFilter) {
      const targetCount = keysListRef.current.filter(
        (k) =>
          (k.creator_username || '').toLowerCase() === creatorFilter.toLowerCase() &&
          isBulkPauseEligible(k, true, Date.now())
      ).length
      if (targetCount === 0) {
        showToast(`No active keys found for @${creatorFilter} to pause.`, 'info')
        return
      }
    }
    setIsBulkPausing(true)
    const nowMs = Date.now()
    const nowIso = new Date(nowMs).toISOString()
    const max365DaysMs = nowMs + 365 * 86400000
    const bulkSeq = ++licenseSnapshotSeqRef.current
    const prevPauseByKey = new Map(
      keysListRef.current.map((k) => [
        k.license_key,
        { is_paused: k.is_paused, paused_at: k.paused_at, status: k.status, expires_at: k.expires_at }
      ])
    )

    const restoreOptimisticPause = () => {
      if (licenseSnapshotSeqRef.current !== bulkSeq) return
      setKeysList((prev) =>
        prev.map((k) => {
          const prevSnap = prevPauseByKey.get(k.license_key)
          return prevSnap ? { ...k, ...prevSnap } : k
        })
      )
    }

    // 1. Optimistic bulk UI update (strictly scoped to creatorFilter when filtering a user)
    setKeysList((prev) =>
      prev.map((k) => {
        if (creatorFilter && (k.creator_username || '').toLowerCase() !== creatorFilter.toLowerCase()) return k
        if (!isBulkPauseEligible(k, pauseState, nowMs)) return k
        if (pauseState) {
          return {
            ...k,
            is_paused: true,
            paused_at: k.paused_at || nowIso,
            status: 'PAUSED'
          }
        }
        const remMs = getEffectiveRemainingMs(k, nowMs)
        const restoredExp =
          remMs !== null
            ? new Date(Math.min(nowMs + remMs, max365DaysMs)).toISOString()
            : k.expires_at
        return {
          ...k,
          is_paused: false,
          paused_at: null,
          expires_at: restoredExp,
          status: restoredExp ? (remMs === 0 ? 'EXPIRED' : 'ACTIVE') : 'WAITING'
        }
      })
    )

    const progressToken = canUseIsland
      ? startIslandProgress(
          pauseState
            ? `Pausing${creatorFilter ? ` @${creatorFilter}` : ' Active'} Keys`
            : `Resuming${creatorFilter ? ` @${creatorFilter}` : ' Paused'} Keys`,
          {
            detail: 'Syncing license database…',
            tone: pauseState ? 'warning' : 'info',
          }
        )
      : undefined

    try {
      const res = await bulkTogglePauseAllKeysBackend(
        pauseState,
        currentUser?.username || 'debajoyti',
        creatorFilter
      )
      if (res.success) {
        licenseSnapshotSeqRef.current += 1
        showToast(`⚡ ${res.message}`)
        refreshLicensesCommitted(currentUser)
      } else {
        restoreOptimisticPause()
        licenseSnapshotSeqRef.current += 1
        alert(`Bulk action failed: ${res.message}`)
        refreshLicensesCommitted(currentUser)
      }
    } catch (err: any) {
      restoreOptimisticPause()
      licenseSnapshotSeqRef.current += 1
      alert(`Bulk action error: ${err?.message || err}`)
      refreshLicensesCommitted(currentUser)
    } finally {
      endIslandProgress(progressToken)
      setIsBulkPausing(false)
    }
  }

  const handleBulkResetAllHwid = async (targetCreatorOverride?: string | null) => {
    const creatorFilter = getEffectiveBulkCreatorFilter(targetCreatorOverride)
    if (
      !window.confirm(
        `Reset HWID device bindings for all active keys${creatorFilter ? ` belonging to @${creatorFilter}` : ' across your scope'}?`
      )
    ) {
      return
    }
    const progressToken = canUseIsland
      ? startIslandProgress(`Resetting HWID Locks${creatorFilter ? ` (@${creatorFilter})` : ''}`, {
          detail: 'Clearing device bindings across licenses…',
          tone: 'info',
        })
      : undefined
    try {
      const res = await bulkResetAllHwidBackend(currentUser?.username || 'debajoyti', creatorFilter)
      if (res.success) {
        licenseSnapshotSeqRef.current += 1
        showToast(`🔄 ${res.message}`)
        refreshLicensesCommitted(currentUser)
      } else {
        const errMsg = res.message || 'Permission Denied: Failed to reset HWID bindings.'
        showToast(`❌ ${errMsg}`, 'danger')
        alert(errMsg)
      }
    } finally {
      endIslandProgress(progressToken)
    }
  }

  const handleBulkBanAllKeys = async (banState: boolean, targetCreatorOverride?: string | null) => {
    if (!isOwner && !isAdmin) {
      alert('Permission Denied: Only Owners or Admins can bulk ban or unban keys.')
      return
    }
    const creatorFilter = getEffectiveBulkCreatorFilter(targetCreatorOverride)
    const scopeLabel = creatorFilter ? `@${creatorFilter}` : isRootOwner ? 'ENTIRE PLATFORM' : 'your downline'
    if (
      !window.confirm(
        banState
          ? `🚫 Permanently BAN all unbanned license keys under ${scopeLabel}? Buyers will immediately lose access.`
          : `✅ Unban and restore banned keys under ${scopeLabel}?`
      )
    ) {
      return
    }
    setUserKeyControlBusy(true)
    const progressToken = canUseIsland
      ? startIslandProgress(`${banState ? 'Banning' : 'Unbanning'} Keys (${scopeLabel})`, {
          detail: 'Updating license statuses in database…',
          tone: banState ? 'danger' : 'info',
        })
      : undefined
    try {
      const res = await bulkBanKeysWithResult(
        banState,
        creatorFilter || '__ALL__',
        currentUser?.username || 'debajoyti'
      )
      if (res.success) {
        licenseSnapshotSeqRef.current += 1
        showToast(`${banState ? '🚫' : '✅'} ${res.message}`, 'success')
        refreshLicensesCommitted(currentUser)
        fetchAllActivities(currentUser).then(setActivities)
      } else {
        showToast(`❌ ${res.message}`, 'danger')
        alert(res.message)
      }
    } finally {
      endIslandProgress(progressToken)
      setUserKeyControlBusy(false)
    }
  }

  const handleBulkExtendAllKeys = async (
    days: number,
    skipConfirm: boolean = false,
    preQuoted?: { targetKeys: string[]; maxCost: number },
    targetCreatorOverride?: string | null
  ) => {
    if (bulkExtendingRef.current || bulkExtendBusy) return
    if (days < 1) {
      alert('Please select a valid extension duration (minimum 1 day).')
      return
    }
    const creatorFilter = getEffectiveBulkCreatorFilter(targetCreatorOverride ?? bulkExtendCreatorOverride)
    let targetKeys = preQuoted?.targetKeys
    let quotedCost = preQuoted?.maxCost
    if (!targetKeys || quotedCost === undefined) {
      const activeTargets = keysList.filter((k) => {
        if (!canBulkExtendKeyByDays(k, days)) return false
        if (creatorFilter && (k.creator_username || '').toLowerCase() !== creatorFilter.toLowerCase()) return false
        return true
      })
      if (activeTargets.length === 0) {
        showToast(`⚠️ No eligible active/paused keys (>3d)${creatorFilter ? ` for @${creatorFilter}` : ''} found to extend.`, 'info')
        return
      }
      targetKeys = activeTargets.map((k) => k.license_key)
      quotedCost = isOwner
        ? 0
        : activeTargets.reduce(
            (sum, k) =>
              sum +
              calculateExtensionCost(
                days,
                currentUser?.username,
                k.devices_max || 1,
                currentUser?.role,
                k.plan_duration,
                k.game
              ),
            0
          )
    } else if (targetKeys.length === 0) {
      showToast('⚠️ No eligible active/paused keys with plans longer than 3 days within the 365-day cap found to extend.', 'info')
      return
    }
    const currentBal = walletBalance ?? currentUser?.balance ?? 0
    if (!isOwner && currentBal < quotedCost) {
      alert(`Insufficient wallet balance! Bulk extending ${targetKeys.length} key(s) by +${days} days costs ₹${quotedCost.toLocaleString('en-IN')}, but your balance is ₹${currentBal.toLocaleString('en-IN')}.`)
      return
    }
    const costNotice = isOwner ? 'FREE (Owner)' : `₹${quotedCost.toLocaleString('en-IN')} (Bal: ₹${currentBal.toLocaleString('en-IN')})`
    bulkExtendingRef.current = true
    let progressToken: ReturnType<typeof startIslandProgress> | undefined
    let res: Awaited<ReturnType<typeof bulkExtendAllKeysBackend>> | undefined
    try {
      if (!skipConfirm && !confirm(`Confirm bulk extending ${targetKeys.length} key(s)${creatorFilter ? ` (@${creatorFilter})` : ''} by +${days} Days?\nWallet Deduction: ${costNotice}`)) {
        return
      }
      setBulkExtendBusy(true)
      progressToken = canUseIsland
        ? startIslandProgress(`Extending ${targetKeys.length} Keys`, {
            detail: `Adding +${days} ${days === 1 ? 'day' : 'days'}${creatorFilter ? ` for @${creatorFilter}` : ''}…`,
            tone: 'info',
          })
        : undefined
      res = await bulkExtendAllKeysBackend(days, currentUser?.username || 'debajoyti', creatorFilter, {
        targetKeys,
        maxCost: quotedCost
      })
    } finally {
      endIslandProgress(progressToken)
      setBulkExtendBusy(false)
      bulkExtendingRef.current = false
    }
    if (!res) return
    if (res.success) {
      if (res.remainingBalance !== undefined && currentUser) {
        setWalletBalance(res.remainingBalance)
        const updatedMe = { ...currentUser, balance: res.remainingBalance }
        setCurrentUser(updatedMe)
        localStorage.setItem('rymon_session_user', JSON.stringify(updatedMe))
      }
      setShowBulkExtendModal(false)
      setBulkExtendCreatorOverride(null)
      showToast(`➕ ${res.message}`)
      licenseSnapshotSeqRef.current += 1
      refreshLicensesCommitted(currentUser)
      fetchAllActivities(currentUser).then(setActivities)
    } else {
      alert(res.message)
    }
  }

  const handleConfirmGrantBonus = async () => {
    if (!bonusModalKey || bonusHoursInput <= 0) return
    setBonusLoading(true)

    try {
      if (bonusModalKey === 'ALL') {
        const creatorFilter = getEffectiveBulkCreatorFilter(bonusCreatorOverride)
        const eligibleBonusTargets = keysList.filter((k) => {
          if (!isBulkBonusEligible(k)) return false
          if (creatorFilter && (k.creator_username || '').toLowerCase() !== creatorFilter.toLowerCase()) return false
          return true
        })
        if (eligibleBonusTargets.length === 0) {
          showToast(`⚠️ No eligible active/paused keys (>3d)${creatorFilter ? ` for @${creatorFilter}` : ''} found.`, 'info')
          setBonusModalKey(null)
          setBonusCreatorOverride(null)
          return
        }
        const res = await bulkGrantBonusTimeBackend(
          bonusHoursInput,
          currentUser?.username || 'debajoyti',
          creatorFilter
        )
        if (res.success) {
          showToast(`⚡ ${res.message}`)
          licenseSnapshotSeqRef.current += 1
          refreshLicensesCommitted(currentUser)
          fetchAllActivities(currentUser).then(setActivities)
          setBonusModalKey(null)
          setBonusCreatorOverride(null)
        } else {
          alert(`Bulk Bonus Failed: ${res.message}`)
        }
      } else {
        const targetKey = bonusModalKey
        const res = await grantBonusTimeToKeyBackend(
          targetKey,
          bonusHoursInput,
          currentUser?.username || 'debajoyti'
        )
        if (res.success) {
          showToast(`🎁 ${res.message}`)
          licenseSnapshotSeqRef.current += 1
          if (res.newExpiresAt) {
            const nextExp = res.newExpiresAt
            const nextStat = (res.status || 'ACTIVE') as any
            const updatedPausedAt = nextStat === 'PAUSED' ? new Date().toISOString() : null
            setKeysList((prev) =>
              prev.map((k) =>
                k.license_key === targetKey
                  ? {
                      ...k,
                      expires_at: nextExp,
                      status: nextStat,
                      paused_at: nextStat === 'PAUSED' ? updatedPausedAt : k.paused_at
                    }
                  : k
              )
            )
            if (currentKey === targetKey) {
              setExpiryDate(new Date(nextExp))
            }
          } else {
            refreshLicensesCommitted(currentUser)
          }
          fetchAllActivities(currentUser).then(setActivities)
          setBonusModalKey(null)
        } else {
          alert(`Bonus Failed: ${res.message}`)
        }
      }
    } catch (err: any) {
      alert(`Error granting bonus: ${err?.message || err}`)
    } finally {
      setBonusLoading(false)
    }
  }

  const handleTestConnectApi = async (edgeVersionOnly: boolean = false) => {
    if (isRegisteringConnectApp) {
      showToast('Click 💾 Save & Activate first to test this application.')
      return
    }
    const isVersionOnly = edgeVersionOnly === true
    setTestConnectLoading(true)
    setTestConnectResult('')
    const selectedRec = findRegisteredAppEntry(registeredApps, connectSelectedApp)
    const targetApp = isRegisteringConnectApp
      ? (connectCustomAppName.trim() || 'Tool X')
      : (selectedRec?.name || connectSelectedApp || PRIMARY_APP_NAME)
    const targetSecret = getAppSecret(targetApp, registeredApps)
    const matchedRecord = findRegisteredAppEntry(registeredApps, targetApp)
    const clientVer = testConnectVersion.trim()

    try {
      // 1. Primary: Edge Gateway (zero Supabase calls for version-only or rejected outdated builds)
      const requestBody: Record<string, string> = isVersionOnly
        ? {
            mode: 'version',
            app: targetApp,
            secret: targetSecret,
            ...(clientVer ? { version: clientVer } : {})
          }
        : {
            user_key: testConnectKey.trim(),
            serial: testConnectHwid.trim(),
            app: targetApp,
            secret: targetSecret,
            ...(clientVer ? { version: clientVer } : {})
          }

      const res = await fetch('https://greenvest.shop/connect', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(requestBody)
      })
      const rawText = await res.text()
      let json: Record<string, unknown> | null = null
      try {
        const parsed = rawText ? JSON.parse(rawText) : null
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          json = parsed as Record<string, unknown>
        }
      } catch {}
      const isStructuredVerdict =
        json !== null &&
        ('status' in json || 'success' in json || 'valid' in json || 'reason' in json || 'maintenance' in json)
      if (!isStructuredVerdict) {
        if (res.status >= 500 || !res.ok || !json) {
          throw new Error(rawText || `Gateway HTTP ${res.status}`)
        }
      }
      const verdictJson = json || { status: false, success: false, reason: rawText || `Gateway HTTP ${res.status}` }
      setTestConnectResult(JSON.stringify(verdictJson, null, 2))
      const dataObj =
        verdictJson.data && typeof verdictJson.data === 'object'
          ? (verdictJson.data as Record<string, unknown>)
          : null
      const forceUpd = Boolean(verdictJson.force_update || dataObj?.force_update)
      const isOk = res.ok && Boolean(verdictJson.status || verdictJson.success || verdictJson.valid) && !forceUpd
      if (isOk) {
        showToast(isVersionOnly
          ? `✅ [${targetApp}] Edge version check passed (0 DB RPCs)!`
          : `✅ [${targetApp}] Key authenticated!`)
      } else {
        showToast(`❌ [${targetApp}] ${String(verdictJson.reason || verdictJson.message || 'Verification rejected')}`)
      }
    } catch (gatewayErr: unknown) {
      if (isVersionOnly) {
        const errMsg = gatewayErr instanceof Error ? gatewayErr.message : 'Edge gateway unreachable'
        setTestConnectResult(JSON.stringify({ error: errMsg }, null, 2))
        showToast(`❌ [${targetApp}] Edge gateway check failed`)
        return
      }
      // 2. Direct RYMON RPC Fallback (full license check only)
      try {
        const rpcHeaders = {
          'apikey': SOVEREIGN_CONNECT_CONFIG.anon_key,
          'Authorization': `Bearer ${SOVEREIGN_CONNECT_CONFIG.anon_key}`,
          'Content-Type': 'application/json'
        }
        const baseRpcBody = {
          p_license_key: testConnectKey.trim(),
          p_hwid: testConnectHwid.trim(),
          p_game: targetApp,
          p_secret: targetSecret
        }
        let resRpc = await fetch(SOVEREIGN_CONNECT_CONFIG.endpoint_url, {
          method: 'POST',
          headers: rpcHeaders,
          body: JSON.stringify({
            ...baseRpcBody,
            p_version: clientVer || ''
          })
        })
        const parseRpcJson = async (resp: Response): Promise<Record<string, unknown> | null> => {
          const raw = await resp.text()
          if (!raw) return null
          try {
            const parsed = JSON.parse(raw)
            return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
          } catch {
            return { raw_response: raw, status_code: resp.status }
          }
        }
        let jsonRpc = await parseRpcJson(resRpc)
        if (
          resRpc.status === 404 ||
          jsonRpc?.code === 'PGRST202' ||
          String(jsonRpc?.message || '').includes('Could not find the function')
        ) {
          const gate = await preflightLegacyRpcVersionGate(
            targetApp,
            clientVer,
            matchedRecord,
            committedSecurityPolicyRef.current,
            true
          )
          if (!gate.ok) {
            const rejectedPayload = {
              valid: false,
              status: false,
              update_required: gate.updateRequired,
              force_update: gate.forceUpdate,
              current_version: gate.currentVersion,
              min_version: gate.minVersion,
              download_url: gate.downloadUrl,
              error: gate.error
            }
            setTestConnectResult(JSON.stringify(rejectedPayload, null, 2))
            showToast(`❌ [${targetApp}] ${gate.error}`)
            return
          }
          resRpc = await fetch(SOVEREIGN_CONNECT_CONFIG.endpoint_url, {
            method: 'POST',
            headers: rpcHeaders,
            body: JSON.stringify(baseRpcBody)
          })
          jsonRpc = await parseRpcJson(resRpc)
        }
        setTestConnectResult(JSON.stringify(jsonRpc ?? { status: resRpc.status }, null, 2))
        if (jsonRpc?.valid) {
          showToast(`✅ [${targetApp}] Verified via direct RPC fallback`)
        } else {
          showToast(`❌ [${targetApp}] ${String(jsonRpc?.error || jsonRpc?.message || `Direct RPC rejected (HTTP ${resRpc.status})`)}`)
        }
      } catch (fallbackErr: unknown) {
        const errMsg = fallbackErr instanceof Error ? fallbackErr.message : 'Network connection error'
        setTestConnectResult(JSON.stringify({ error: errMsg }, null, 2))
      }
    } finally {
      setTestConnectLoading(false)
    }
  }

  const handleRetryGlobalPolicyMirror = async (closeModalOnSuccess: boolean = false) => {
    if (!pendingPolicyMirrorRetry || editAppOpRef.current) return
    editAppOpRef.current = true
    setEditAppLoading(true)
    const opScope = getCurrentSessionScopeId()
    try {
      const retryRes = await retryPrimaryAppPolicyMirror(
        {
          version: pendingPolicyMirrorRetry.version,
          min_version: pendingPolicyMirrorRetry.min_version,
          version_mode: pendingPolicyMirrorRetry.version_mode,
          force_update: pendingPolicyMirrorRetry.force_update
        },
        pendingPolicyMirrorRetry.failedGlobalBaseline,
        opScope
      )
      commitRegisteredAppsFromWrite(retryRes.apps, retryRes.commitVersion, opScope)
      if (!isRegistrySessionActive(opScope)) return
      if (retryRes.committedPolicy) {
        commitSecurityPolicyFromWrite(retryRes.committedPolicy)
      }
      if (!retryRes.success) {
        if (retryRes.staleAppChanged) {
          const refreshedRow = retryRes.apps.find(isCanonicalPrimaryAppRow)
          const effectivePolicy = retryRes.committedPolicy || committedSecurityPolicyRef.current
          if (refreshedRow && editingApp) {
            applyEditorStateFromRow(refreshedRow, effectivePolicy)
          }
          setUnfinishedGlobalMirrorPending(false)
          setPendingPolicyMirrorRetry(null)
          showToast(`⚠️ ${retryRes.error}`)
        } else if (retryRes.stalePolicyChanged && retryRes.refreshedGlobalBaseline) {
          setPendingPolicyMirrorRetry((prev) =>
            prev
              ? {
                  ...prev,
                  failedGlobalBaseline: retryRes.refreshedGlobalBaseline,
                  error: retryRes.error || prev.error
                }
              : prev
          )
          showToast(`⚠️ ${retryRes.error}`)
        } else {
          setPendingPolicyMirrorRetry((prev) =>
            prev ? { ...prev, error: retryRes.error || 'Mirror failed.' } : prev
          )
          showToast(`❌ ${retryRes.error || 'Failed to mirror Global Security Policy.'}`)
        }
        return
      }
      setUnfinishedGlobalMirrorPending(false)
      setPendingPolicyMirrorRetry(null)
      if (closeModalOnSuccess && editingApp) {
        setEditingApp(null)
      }
      showToast('✅ Synced Global Security Policy mirror cleanly!')
    } catch (err: unknown) {
      if (isRegistrySessionActive(opScope)) {
        const msg = err instanceof Error ? err.message : 'Failed to mirror policy'
        showToast(`❌ ${msg}`)
      }
    } finally {
      editAppOpRef.current = false
      setEditAppLoading(false)
    }
  }

  const handleSaveConnectAppVersion = async () => {
    if (connectVersionOpRef.current) return
    if (isRegisteringConnectApp) {
      showToast('Enter your custom app name and click Save & Activate first.')
      return
    }
    const targetApp = findRegisteredAppEntry(registeredApps, connectSelectedApp)
    if (!targetApp) {
      showToast(`Application "${connectSelectedApp}" is not registered yet. Save it first.`)
      return
    }
    const cleanVer = connectDraftVersion.trim() || '1.0.0'
    const cleanMin =
      connectDraftMode === 'strict' ? cleanVer : (connectDraftMinVersion.trim() || cleanVer)
    const baselinePolicy = committedSecurityPolicyRef.current
    const currentEff = resolveEffectiveAppVersionPolicy(targetApp, baselinePolicy)
    const hasExplicit = Boolean(targetApp.version_mode) || typeof targetApp.force_update === 'boolean'
    const liveSnapshotMode: KeyAuthVersionMode | 'inherit' =
      isCanonicalPrimaryAppRow(targetApp) && !hasExplicit ? 'inherit' : currentEff.versionMode
    const baseline =
      connectBaselineRef.current &&
      connectBaselineRef.current.app.toLowerCase() === targetApp.name.toLowerCase()
        ? connectBaselineRef.current
        : {
            app: targetApp.name,
            version: currentEff.version,
            minVersion: currentEff.minVersion,
            versionMode: currentEff.versionMode,
            snapshotMode: liveSnapshotMode,
            downloadUrl: String(targetApp.download_url || '').trim()
          }
    const cleanDl = connectDraftDownloadUrl.trim()
    const versionRuleEdited =
      connectDraftMode !== baseline.versionMode ||
      cleanVer !== baseline.version ||
      (connectDraftMode === 'minimum' && cleanMin !== baseline.minVersion)
    const downloadUrlEdited = cleanDl !== baseline.downloadUrl
    if (downloadUrlEdited && !isValidHttpDownloadUrl(cleanDl)) {
      showToast('❌ Invalid Download URL (must start with http:// or https://)')
      return
    }
    if (versionRuleEdited) {
      if (!isComparableSemVer(cleanVer)) {
        showToast('❌ Invalid version format (use e.g. 1.0.0 or 1.1.1)')
        return
      }
      if (!isComparableSemVer(cleanMin)) {
        showToast('❌ Invalid Min Allowed Version format (use e.g. 1.0.0 or 1.1.1)')
        return
      }
      if (connectDraftMode === 'minimum' && compareSemVer(cleanMin, cleanVer) > 0) {
        showToast('❌ Min Allowed Version cannot be higher than Latest Version')
        return
      }
    }
    if (!versionRuleEdited && !downloadUrlEdited) {
      showToast('No changes to publish.')
      return
    }
    const isTargetPrimaryApp = isCanonicalPrimaryAppRow(targetApp)
    const saveTargetIdLower = String(targetApp.id || '').trim().toLowerCase()
    const saveTargetAppLower = targetApp.name.toLowerCase()
    const draftAtSaveStart = { ...connectDraftRef.current }
    const expectedSnapshot: ExpectedAppVersionSnapshot = versionRuleEdited
      ? {
          version: baseline.version,
          min_version: baseline.minVersion,
          version_mode: baseline.snapshotMode,
          ...(downloadUrlEdited ? { download_url: baseline.downloadUrl } : {})
        }
      : { download_url: baseline.downloadUrl }
    connectVersionOpRef.current = true
    setConnectVersionSaving(true)
    const opScope = getCurrentSessionScopeId()
    try {
      const { apps: updated, commitVersion, policySyncError, committedPolicy, failedGlobalBaseline, versionConflict } =
        await updateRegisteredAppWithResult(
          targetApp.id || targetApp.name,
          {
            ...(versionRuleEdited
              ? {
                  version: cleanVer,
                  min_version: cleanMin,
                  version_mode: connectDraftMode,
                  force_update: connectDraftMode !== 'optional'
                }
              : {}),
            ...(downloadUrlEdited ? { download_url: cleanDl } : {})
          },
          !versionRuleEdited,
          opScope,
          expectedSnapshot
        )
      commitRegisteredAppsFromWrite(updated, commitVersion, opScope)
      if (!isRegistrySessionActive(opScope)) return
      const effectivePolicy = committedPolicy || committedSecurityPolicyRef.current
      if (committedPolicy) {
        commitSecurityPolicyFromWrite(effectivePolicy)
      } else {
        applyCommittedSecurityPolicy(effectivePolicy)
      }
      const activeSelectionKey = String(connectSelectedAppRef.current || '').trim().toLowerCase()
      const stillSelectedApp =
        !isRegisteringConnectAppRef.current &&
        (activeSelectionKey === saveTargetAppLower ||
          (Boolean(saveTargetIdLower) && activeSelectionKey === saveTargetIdLower))
      const currentDraftNow = connectDraftRef.current
      if (versionConflict) {
        const refreshedRow = findRegisteredAppEntry(updated, targetApp.id || targetApp.name)
        if (isTargetPrimaryApp && versionRuleEdited) {
          clearObsoletePendingRetry(refreshedRow, effectivePolicy)
        }
        const refreshedEff = resolveEffectiveAppVersionPolicy(refreshedRow || targetApp, effectivePolicy)
        const refreshedHasExplicit =
          Boolean(refreshedRow?.version_mode) || typeof refreshedRow?.force_update === 'boolean'
        const refreshedDl = String(refreshedRow?.download_url ?? targetApp.download_url ?? '').trim()
        if (stillSelectedApp) {
          connectBaselineRef.current = {
            app: targetApp.name,
            version: refreshedEff.version,
            minVersion: refreshedEff.minVersion,
            versionMode: refreshedEff.versionMode,
            snapshotMode:
              isCanonicalPrimaryAppRow(refreshedRow || targetApp) && !refreshedHasExplicit
                ? 'inherit'
                : refreshedEff.versionMode,
            downloadUrl: refreshedDl
          }
          setConnectDraftVersion(
            pickConflictDraftField(currentDraftNow.version, draftAtSaveStart.version, baseline.version, refreshedEff.version)
          )
          setConnectDraftMinVersion(
            pickConflictDraftField(currentDraftNow.minVersion, draftAtSaveStart.minVersion, baseline.minVersion, refreshedEff.minVersion)
          )
          setConnectDraftMode(
            pickConflictDraftField(currentDraftNow.mode, draftAtSaveStart.mode, baseline.versionMode, refreshedEff.versionMode)
          )
          setConnectDraftDownloadUrl(
            pickConflictDraftField(currentDraftNow.downloadUrl, draftAtSaveStart.downloadUrl, baseline.downloadUrl, refreshedDl)
          )
          setConnectConflictPending(true)
        }
        showToast(
          `⚠️ ${targetApp.name} updated in another session (live: v${refreshedEff.version} ${refreshedEff.versionMode.toUpperCase()}${refreshedDl ? `, URL set` : ''}). Kept your draft—click Update to overwrite or Discard Draft below.`
        )
        return
      }
      setConnectConflictPending(false)
      if (stillSelectedApp) {
        connectBaselineRef.current = {
          app: targetApp.name,
          version: versionRuleEdited ? cleanVer : currentEff.version,
          minVersion: versionRuleEdited ? cleanMin : currentEff.minVersion,
          versionMode: versionRuleEdited ? connectDraftMode : currentEff.versionMode,
          snapshotMode: versionRuleEdited ? connectDraftMode : liveSnapshotMode,
          downloadUrl: downloadUrlEdited ? cleanDl : String(targetApp.download_url || '').trim()
        }
        if (versionRuleEdited && (connectDraftRef.current.mode !== 'minimum' || connectDraftRef.current.minVersion === draftAtSaveStart.minVersion)) {
          setConnectDraftMinVersion(cleanMin)
        }
      }
      if (policySyncError) {
        setUnfinishedGlobalMirrorPending(false)
        setPendingPolicyMirrorRetry({
          version: cleanVer,
          min_version: cleanMin,
          version_mode: connectDraftMode,
          force_update: connectDraftMode !== 'optional',
          error: policySyncError,
          failedGlobalBaseline
        })
        showToast(
          `⚠️ Saved ${targetApp.name} v${cleanVer}, but global policy mirror needs confirmation below.`
        )
        return
      }
      if (isTargetPrimaryApp && versionRuleEdited) {
        setUnfinishedGlobalMirrorPending(false)
        setPendingPolicyMirrorRetry(null)
      }
      showToast(
        versionRuleEdited
          ? connectDraftMode === 'strict'
            ? `🔒 ${targetApp.name} updated to v${cleanVer}+ — older builds blocked!`
            : `✅ ${targetApp.name} updated to v${cleanVer} (${connectDraftMode.toUpperCase()})`
          : `✅ Updated download URL for ${targetApp.name}${isTargetPrimaryApp && liveSnapshotMode === 'inherit' ? ' (kept Global Policy inheritance)' : ''}!`
      )
    } catch (err: unknown) {
      if (isRegistrySessionActive(opScope)) {
        const msg = err instanceof Error ? err.message : 'Failed to update app version'
        showToast(`❌ ${msg}`)
      }
    } finally {
      connectVersionOpRef.current = false
      setConnectVersionSaving(false)
    }
  }

  const handleAddNewApp = async (e: React.FormEvent) => {
    e.preventDefault()
    if (addAppOpRef.current) return
    const cleanName = newAppName.trim()
    if (!cleanName) {
      setAppActionError('Application / Game name cannot be empty')
      return
    }
    const cleanVer = newAppVersion.trim() || '1.0.0'
    if (!isComparableSemVer(cleanVer)) {
      setAppActionError('Invalid Version format (use numeric SemVer e.g. 1.0.0 or 1.1.1)')
      return
    }
    addAppOpRef.current = true
    setAppsLoading(true)
    setAppActionError('')
    setAppActionSuccess('')
    const opScope = getCurrentSessionScopeId()
    try {
      const { apps: updated, commitVersion, app: storedApp, alreadyExists } = await addRegisteredAppWithResult(
        {
          name: cleanName,
          package_name: newAppPackage.trim(),
          platform: newAppPlatform,
          icon: newAppIcon || '🎮',
          version: cleanVer,
          min_version: cleanVer,
          version_mode: newAppVersionMode,
          force_update: newAppVersionMode !== 'optional',
          description: newAppDesc.trim()
        },
        opScope
      )
      commitRegisteredAppsFromWrite(updated, commitVersion, opScope)
      if (!isRegistrySessionActive(opScope)) return
      const storedPolicy = resolveEffectiveAppVersionPolicy(storedApp, committedSecurityPolicyRef.current)
      if (alreadyExists) {
        setAppActionSuccess(
          `"${storedApp.name}" is already registered (v${storedPolicy.version} • ${storedPolicy.versionMode.toUpperCase()}). Update its version via Edit Config or Connect API.`
        )
        showToast(
          `ℹ️ "${storedApp.name}" already exists (v${storedPolicy.version} • ${storedPolicy.versionMode.toUpperCase()})`
        )
        return
      }
      setNewAppName('')
      setNewAppPackage('')
      setNewAppDesc('')
      setNewAppVersion('1.0.0')
      setNewAppVersionMode('strict')
      setAppActionSuccess(
        `Successfully registered "${storedApp.name}" (v${storedPolicy.version} • ${storedPolicy.versionMode.toUpperCase()})!`
      )
      showToast(`Registered app "${storedApp.name}" (v${storedPolicy.version})`)
    } catch (err: unknown) {
      if (isRegistrySessionActive(opScope)) {
        const errMsg = err instanceof Error ? err.message : 'Failed to register application'
        setAppActionError(errMsg)
      }
    } finally {
      addAppOpRef.current = false
      setAppsLoading(false)
    }
  }

  const handleDeleteApp = async (app: RegisteredApp) => {
    const opKey = String(app.id || app.name || '').trim().toLowerCase()
    if (!opKey || deleteAppOpRef.current.has(opKey)) return
    if (!window.confirm(`Are you sure you want to remove "${app.name}" from registered applications?\n\nExisting keys for "${app.name}" in database will remain intact, but new keys will no longer target this app unless re-added.`)) {
      return
    }
    deleteAppOpRef.current.add(opKey)
    setAppsLoading(true)
    const opScope = getCurrentSessionScopeId()
    try {
      const { apps: updated, commitVersion } = await deleteRegisteredAppWithResult(app.id || app.name, opScope)
      commitRegisteredAppsFromWrite(updated, commitVersion, opScope)
      if (!isRegistrySessionActive(opScope)) return
      const cardKey = String(app.id || app.name)
      const deletedNameLower = String(app.name || '').trim().toLowerCase()
      if (genGameRef.current.trim().toLowerCase() === deletedNameLower) {
        const nextAllowed = getPermittedAppsForUser(currentUserRef.current, updated, securityPolicy)[0]?.name || ''
        setGenGame((prev) => (prev.trim().toLowerCase() === deletedNameLower ? nextAllowed : prev))
        try {
          if (nextAllowed) {
            localStorage.setItem('rymon_selected_gen_game', nextAllowed)
          } else {
            localStorage.removeItem('rymon_selected_gen_game')
          }
        } catch {}
      }
      const deletedIdLower = String(app.id || '').trim().toLowerCase()
      const curConnectLower = connectSelectedAppRef.current.trim().toLowerCase()
      if (curConnectLower === deletedNameLower || (deletedIdLower && curConnectLower === deletedIdLower)) {
        setConnectSelectedApp((prev) => {
          const prevLower = prev.trim().toLowerCase()
          return prevLower === deletedNameLower || (deletedIdLower && prevLower === deletedIdLower) ? PRIMARY_APP_NAME : prev
        })
        try {
          localStorage.setItem('rymon_connect_selected_app', PRIMARY_APP_NAME)
        } catch {}
      }
      setSelectedSnippetAppId((prev) =>
        prev &&
        (prev.toLowerCase() === String(app.id || '').toLowerCase() ||
          prev.toLowerCase() === String(app.name || '').toLowerCase())
          ? null
          : prev
      )
      setFlippedAppIds((prev) => {
        if (!(cardKey in prev)) return prev
        const next = { ...prev }
        delete next[cardKey]
        return next
      })
      setRevealedCurlCardKeys((prev) => {
        if (!(cardKey in prev)) return prev
        const next = { ...prev }
        delete next[cardKey]
        return next
      })
      setRevealedDownloadCardKeys((prev) => {
        if (!(cardKey in prev)) return prev
        const next = { ...prev }
        delete next[cardKey]
        return next
      })
      showToast(`Removed app "${app.name}"`)
    } catch (err: unknown) {
      if (isRegistrySessionActive(opScope)) {
        const errMsg = err instanceof Error ? err.message : 'Failed to remove application'
        alert(errMsg)
      }
    } finally {
      deleteAppOpRef.current.delete(opKey)
      setAppsLoading(false)
    }
  }

  void [
    appsLoading, setAppsLoading, newAppName, setNewAppName, newAppPackage, setNewAppPackage,
    newAppPlatform, setNewAppPlatform, newAppDesc, setNewAppDesc, newAppIcon, setNewAppIcon,
    appActionError, setAppActionError, appActionSuccess, setAppActionSuccess,
    selectedSnippetApp, setSelectedSnippetAppId, snippetLanguage, setSnippetLanguage,
    handleAddNewApp, handleDeleteApp
  ]

  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    if (!isAuthenticated) {
      clearAllIslandActivities()
      setIslandFailed(false)
    }
    return () => {
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current)
        toastTimerRef.current = null
      }
    }
  }, [isAuthenticated])

  const showToast = (msg: string, tone?: IslandTone) => {
    if (canUseIsland) {
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current)
        toastTimerRef.current = null
      }
      setActionSuccessMsg('')
      emitIslandToast(msg, tone ? { tone } : undefined)
      return
    }
    setActionSuccessMsg(msg)
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null
      setActionSuccessMsg('')
    }, 3500)
  }
  showToastRef.current = showToast

  useEffect(() => {
    if (!isAuthenticated || isStreamer) {
      setAiAssistantOpen(false)
      setAiAssistantLoaded(false)
      return
    }
    const handleAiShortcut = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setAiAssistantLoaded(true)
        setAiAssistantOpen((prev) => !prev)
      }
    }
    window.addEventListener('keydown', handleAiShortcut)
    return () => window.removeEventListener('keydown', handleAiShortcut)
  }, [isAuthenticated, isStreamer])

  const handleExecuteAiProposal = async (
    proposal: AiActionProposal
  ): Promise<{ success: boolean; message: string }> => {
    if (!currentUser || isStreamer) {
      return { success: false, message: 'Unauthorized session.' }
    }
    if (proposal.deniedReason) {
      return { success: false, message: proposal.deniedReason }
    }

    const actor = currentUser.username || 'debajoyti'
    const p = proposal.params || {}

    const syncWalletBalance = (nextBal: number | undefined) => {
      if (nextBal === undefined) return
      setWalletBalance(nextBal)
      const updatedMe = { ...currentUser, balance: nextBal }
      setCurrentUser(updatedMe)
      localStorage.setItem('rymon_session_user', JSON.stringify(updatedMe))
    }

    switch (proposal.action) {
      case 'navigate_tab': {
        const targetTab = String(p.tab || 'overview') as TabType
        handleSelectTab(targetTab)
        return { success: true, message: `Opened ${targetTab}` }
      }

      case 'mint_keys': {
        const game = String(p.game || genGame || PRIMARY_APP_NAME)
        const duration = String(p.duration || '1 Day')
        const quantity = Math.min(50, Math.max(1, Number(p.quantity) || 1))
        const devicesMax = Math.min(100, Math.max(1, Number(p.devicesMax) || 1))
        const prefix = p.prefix ? String(p.prefix) : undefined
        const res = await generateLicenseKeyBackend({
          creator: currentUser,
          game,
          duration,
          customPrefix: prefix,
          devicesMax,
          quantity,
        })
        if (!res.success) {
          const msg = res.error || 'Failed to generate keys.'
          showToast(`❌ ${msg}`, 'danger')
          return { success: false, message: msg }
        }
        syncWalletBalance(res.remainingBalance)
        const mintedKeys = res.keys || (res.key ? [res.key] : [])
        const msg = `Generated ${mintedKeys.length}× ${duration} key(s) for ${game}: ${mintedKeys.slice(0, 3).join(', ')}${mintedKeys.length > 3 ? '...' : ''}`
        if (mintedKeys.length > 0) {
          emitIslandKeyMint({
            keys: mintedKeys,
            duration,
            gameName: game,
            onCopyKeys: () =>
              mintedKeys.length > 1
                ? handleCopyMultipleKeys(mintedKeys, 'generated')
                : handleCopyKey(mintedKeys[0], true),
          })
        } else {
          showToast(msg, 'success')
        }
        refreshLicensesCommitted(currentUser)
        fetchAllActivities(currentUser).then(setActivities)
        if (!isOwner) fetchAllAccounts(currentUser).then(setUsersList)
        return { success: true, message: msg }
      }

      case 'extend_key': {
        const keyStr = String(p.licenseKey || '').trim().toUpperCase()
        const days = Math.min(30, Math.max(1, Number(p.days) || 1))
        const res = await extendLicenseBackend(keyStr, days, actor)
        if (!res.success) {
          const msg = res.error || 'Failed to extend key.'
          showToast(`❌ ${msg}`, 'danger')
          return { success: false, message: msg }
        }
        syncWalletBalance(res.remainingBalance)
        const msg = `Extended ${keyStr} by +${days} day(s).`
        showToast(`⏳ ${msg}`, 'success')
        refreshLicensesCommitted(currentUser)
        fetchAllActivities(currentUser).then(setActivities)
        return { success: true, message: msg }
      }

      case 'extend_bulk': {
        const days = Math.min(30, Math.max(1, Number(p.days) || 1))
        const creator = p.creatorUsername ? String(p.creatorUsername) : undefined
        const res = await bulkExtendAllKeysBackend(days, actor, creator)
        if (!res.success) {
          showToast(`❌ ${res.message}`, 'danger')
          return { success: false, message: res.message }
        }
        syncWalletBalance(res.remainingBalance)
        showToast(`⏳ ${res.message}`, 'success')
        refreshLicensesCommitted(currentUser)
        fetchAllActivities(currentUser).then(setActivities)
        return { success: true, message: res.message }
      }

      case 'bonus_key': {
        const keyStr = String(p.licenseKey || '').trim().toUpperCase()
        const hours = Math.min(2160, Math.max(0.5, Number(p.hours) || 1))
        const res = await grantBonusTimeToKeyBackend(keyStr, hours, actor)
        if (!res.success) {
          showToast(`❌ ${res.message}`, 'danger')
          return { success: false, message: res.message }
        }
        showToast(`🎁 ${res.message}`, 'success')
        refreshLicensesCommitted(currentUser)
        fetchAllActivities(currentUser).then(setActivities)
        return { success: true, message: res.message }
      }

      case 'bonus_bulk': {
        const hours = Math.min(2160, Math.max(0.5, Number(p.hours) || 1))
        const creator = p.creatorUsername ? String(p.creatorUsername) : undefined
        const res = await bulkGrantBonusTimeBackend(hours, actor, creator)
        if (!res.success) {
          showToast(`❌ ${res.message}`, 'danger')
          return { success: false, message: res.message }
        }
        showToast(`🎁 ${res.message}`, 'success')
        refreshLicensesCommitted(currentUser)
        fetchAllActivities(currentUser).then(setActivities)
        return { success: true, message: res.message }
      }

      case 'pause_toggle_key': {
        const keyStr = String(p.licenseKey || '').trim().toUpperCase()
        const desiredPause = p.targetState !== 'resume'
        const existing = keysList.find((k) => k.license_key === keyStr)
        if (existing && isLicenseEffectivelyPaused(existing) === desiredPause) {
          return {
            success: true,
            message: `${keyStr} is already ${desiredPause ? 'PAUSED' : 'ACTIVE'}.`,
          }
        }
        const res = await togglePauseLicenseBackend(keyStr, actor)
        if (!res.success) {
          showToast(`❌ ${res.message}`, 'danger')
          return { success: false, message: res.message }
        }
        showToast(res.message, 'success')
        refreshLicensesCommitted(currentUser)
        fetchAllActivities(currentUser).then(setActivities)
        return { success: true, message: res.message }
      }

      case 'pause_toggle_bulk': {
        const pauseState = p.targetState !== 'resume'
        const creator = p.creatorUsername ? String(p.creatorUsername) : undefined
        const res = await bulkTogglePauseAllKeysBackend(pauseState, actor, creator)
        if (!res.success) {
          showToast(`❌ ${res.message}`, 'danger')
          return { success: false, message: res.message }
        }
        showToast(res.message, 'success')
        refreshLicensesCommitted(currentUser)
        fetchAllActivities(currentUser).then(setActivities)
        return { success: true, message: res.message }
      }

      case 'reset_hwid_key': {
        const keyStr = String(p.licenseKey || '').trim().toUpperCase()
        const res = await resetHwidBackend(keyStr, actor, currentUser.role)
        if (!res.success) {
          showToast(`❌ ${res.message}`, 'danger')
          return { success: false, message: res.message }
        }
        showToast(`🔄 ${res.message}`, 'success')
        refreshLicensesCommitted(currentUser)
        fetchAllActivities(currentUser).then(setActivities)
        return { success: true, message: res.message }
      }

      case 'reset_hwid_bulk': {
        const creator = p.creatorUsername ? String(p.creatorUsername) : undefined
        const res = await bulkResetAllHwidBackend(actor, creator)
        if (!res.success) {
          showToast(`❌ ${res.message}`, 'danger')
          return { success: false, message: res.message }
        }
        showToast(`🔄 ${res.message}`, 'success')
        refreshLicensesCommitted(currentUser)
        fetchAllActivities(currentUser).then(setActivities)
        return { success: true, message: res.message }
      }

      case 'ban_toggle_key': {
        const keyStr = String(p.licenseKey || '').trim().toUpperCase()
        const ban = p.ban !== false
        const res = await toggleBanStatusBackend(keyStr, 'key', ban, actor)
        if (!res.success) {
          showToast(`❌ ${res.message}`, 'danger')
          return { success: false, message: res.message }
        }
        showToast(res.message, 'success')
        refreshLicensesCommitted(currentUser)
        fetchAllActivities(currentUser).then(setActivities)
        return { success: true, message: res.message }
      }

      case 'ban_toggle_user': {
        const target = String(p.targetUsername || '').trim()
        const ban = p.ban !== false
        const res = await toggleBanStatusBackend(target, 'user', ban, actor)
        if (!res.success) {
          showToast(`❌ ${res.message}`, 'danger')
          return { success: false, message: res.message }
        }
        showToast(res.message, 'success')
        fetchAllAccounts(currentUser, true).then(setUsersList)
        refreshLicensesCommitted(currentUser)
        return { success: true, message: res.message }
      }

      case 'purge_keys': {
        const rawMode = String(p.purgeMode || 'EXPIRED').toLowerCase()
        const purgeMode: 'expired' | 'unused' | 'all' =
          rawMode === 'unused' || rawMode === 'all' ? rawMode : 'expired'
        const creator = p.creatorUsername ? String(p.creatorUsername) : '__ALL__'
        const res = await bulkDeleteKeysWithResult(creator, purgeMode, actor)
        if (!res.success) {
          const msg = res.error || 'Failed to purge keys.'
          showToast(`❌ ${msg}`, 'danger')
          return { success: false, message: msg }
        }
        const msg = `Purged ${res.count} ${purgeMode.toUpperCase()} key(s).`
        showToast(`🗑️ ${msg}`, 'success')
        refreshLicensesCommitted(currentUser)
        fetchAllActivities(currentUser).then(setActivities)
        return { success: true, message: msg }
      }

      case 'topup_balance': {
        const target = String(p.targetUsername || '').trim()
        const amount = Math.max(1, Math.round(Number(p.amount) || 0))
        const mode = p.balanceMode === 'set' ? 'set' : 'add'
        const res = await topUpUserBalanceBackend(target, amount, mode, actor)
        if (!res.success) {
          const msg = res.error || 'Failed to update balance.'
          showToast(`❌ ${msg}`, 'danger')
          return { success: false, message: msg }
        }
        syncWalletBalance(res.actorRemainingBalance)
        const msg = `Updated @${target} balance (${mode === 'set' ? `₹${amount}` : `+₹${amount}`}). New balance: ₹${res.newBalance ?? amount}`
        showToast(`💳 ${msg}`, 'success')
        fetchAllAccounts(currentUser, true).then(setUsersList)
        fetchAllActivities(currentUser).then(setActivities)
        return { success: true, message: msg }
      }

      case 'update_app_version': {
        const appName = String(p.appName || PRIMARY_APP_NAME)
        const version = String(p.version || '').trim()
        const versionMode = (String(p.versionMode || 'strict') as 'strict' | 'minimum' | 'optional')
        const minVersion = p.minVersion ? String(p.minVersion).trim() : ''
        const matched = findRegisteredAppEntry(registeredApps, appName)
        const opScope = getCurrentSessionScopeId()
        const { apps: updated, commitVersion, policySyncError, committedPolicy } =
          await updateRegisteredAppWithResult(
            matched?.id || appName,
            {
              version,
              min_version: minVersion,
              version_mode: versionMode,
              force_update: versionMode !== 'optional',
            },
            false,
            opScope
          )
        commitRegisteredAppsFromWrite(updated, commitVersion, opScope)
        if (committedPolicy) setSecurityPolicy(committedPolicy)
        if (policySyncError) {
          showToast(`⚠️ ${policySyncError}`, 'danger')
          return { success: false, message: policySyncError }
        }
        const msg = `${matched?.name || appName} updated to v${version} (${versionMode.toUpperCase()}).`
        showToast(`🚀 ${msg}`, 'success')
        fetchAllActivities(currentUser).then(setActivities)
        return { success: true, message: msg }
      }

      case 'update_app_status': {
        const appName = String(p.appName || PRIMARY_APP_NAME)
        const appStatus = p.appStatus === 'MAINTENANCE' ? 'MAINTENANCE' : 'ACTIVE'
        const matched = findRegisteredAppEntry(registeredApps, appName)
        const opScope = getCurrentSessionScopeId()
        const { apps: updated, commitVersion } = await updateRegisteredAppWithResult(
          matched?.id || appName,
          { status: appStatus },
          false,
          opScope
        )
        commitRegisteredAppsFromWrite(updated, commitVersion, opScope)
        const msg = `${matched?.name || appName} set to ${appStatus}.`
        showToast(appStatus === 'MAINTENANCE' ? `🛠️ ${msg}` : `🟢 ${msg}`, 'success')
        fetchAllActivities(currentUser).then(setActivities)
        return { success: true, message: msg }
      }

      default:
        return { success: true, message: 'No execution needed.' }
    }
  }

  const [heartbeatExpiryTick, setHeartbeatExpiryTick] = useState(0)
  useEffect(() => {
    if (!isAuthenticated) return
    let timerId: ReturnType<typeof setTimeout> | undefined
    const scheduleNextExpiry = () => {
      let minRemainingMs = Infinity
      const now = Date.now()
      for (const lic of keysList) {
        if (
          !lic ||
          String(lic.status || '').toUpperCase() !== 'ACTIVE' ||
          isLicenseEffectivelyPaused(lic) ||
          isLicenseEffectivelyExpired(lic, now) ||
          !String(lic.device_hwid || '').trim() ||
          !lic.last_heartbeat
        ) {
          continue
        }
        const hbMs = new Date(lic.last_heartbeat).getTime()
        if (Number.isNaN(hbMs)) continue
        const remaining = hbMs + KEY_HEARTBEAT_TIMEOUT_MS - now
        if (remaining >= 0 && remaining < minRemainingMs) {
          minRemainingMs = remaining
        }
      }
      if (Number.isFinite(minRemainingMs)) {
        timerId = setTimeout(() => {
          setHeartbeatExpiryTick((t) => t + 1)
        }, Math.max(100, minRemainingMs + 100))
      }
    }
    scheduleNextExpiry()
    const handleVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        setHeartbeatExpiryTick((t) => t + 1)
      }
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility)
    }
    return () => {
      if (timerId !== undefined) clearTimeout(timerId)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility)
      }
    }
  }, [isAuthenticated, keysList, heartbeatExpiryTick])

  const accountsByLowerUsername = useMemo(() => {
    const map = new Map<string, CreatorAccountStatusShape>()
    for (const u of usersList) {
      const uname = String(u?.username || '').trim().toLowerCase()
      if (uname) map.set(uname, u)
    }
    if (currentUser?.username) {
      const meLower = currentUser.username.trim().toLowerCase()
      if (!map.has(meLower)) map.set(meLower, currentUser)
    }
    return map
  }, [usersList, currentUser])

  const creatorBlockCheckOpts = useMemo(
    () => ({
      checkDeleted: Boolean((isOwner || isAdmin) && usersList.length > 0),
      autoPauseOnExpiry: securityPolicy.auto_pause_keys_on_reseller_expiry !== false
    }),
    [isOwner, isAdmin, usersList.length, securityPolicy.auto_pause_keys_on_reseller_expiry]
  )

  // Live Online / Playing Now Set (computed directly from rymon_licenses.last_heartbeat within KEY_HEARTBEAT_TIMEOUT_MS)
  const onlineKeySet = useMemo(() => {
    void localTimeTicker
    void heartbeatExpiryTick
    const now = Date.now()
    const set = new Set<string>()
    for (const k of keysList) {
      if (isLicenseKeyActivelyPlaying(k, now, accountsByLowerUsername, creatorBlockCheckOpts)) {
        set.add(String(k.license_key || '').trim().toUpperCase())
      }
    }
    return set
  }, [keysList, localTimeTicker, heartbeatExpiryTick, accountsByLowerUsername, creatorBlockCheckOpts])

  const aiContext = useMemo(() => {
    void localTimeTicker
    void heartbeatExpiryTick
    return buildCompactAiContext({
      actorUsername: currentUser?.username || 'staff',
      actorRole: normalizeRole(currentUser?.role),
      walletBalance,
      autoPauseOnExpiry: securityPolicy.auto_pause_keys_on_reseller_expiry !== false,
      keys: keysList,
      accounts: usersList,
      apps: registeredApps,
      prices: getEffectivePriceMap(currentUser?.username, currentUser?.role, genGame),
    })
  }, [currentUser, walletBalance, securityPolicy.auto_pause_keys_on_reseller_expiry, keysList, usersList, registeredApps, genGame, localTimeTicker, heartbeatExpiryTick])

  const debouncedSearchKeyQuery = useDebouncedValue(searchKeyQuery, 180)
  const debouncedSearchUserQuery = useDebouncedValue(searchUserQuery, 180)
  const deferredSearchKeyQuery = useDeferredValue(debouncedSearchKeyQuery)
  const deferredSearchUserQuery = useDeferredValue(debouncedSearchUserQuery)
  const effectiveSearchKeyQuery = searchKeyQuery.trim() === '' ? '' : deferredSearchKeyQuery
  const effectiveSearchUserQuery = searchUserQuery.trim() === '' ? '' : deferredSearchUserQuery
  const [visibleKeysLimit, setVisibleKeysLimit] = useState(80)

  useEffect(() => {
    setVisibleKeysLimit(80)
  }, [keyStatusFilter, keyCreatorFilter, keyGameFilter, effectiveSearchKeyQuery])

  // Filtered queries
  const filteredKeys = useMemo(
    () =>
      filterLicenseRows(
        keysList,
        effectiveSearchKeyQuery,
        keyStatusFilter,
        keyCreatorFilter,
        keyGameFilter,
        onlineKeySet,
        accountsByLowerUsername,
        creatorBlockCheckOpts
      ),
    [
      keysList,
      effectiveSearchKeyQuery,
      keyStatusFilter,
      keyCreatorFilter,
      keyGameFilter,
      onlineKeySet,
      accountsByLowerUsername,
      creatorBlockCheckOpts
    ]
  )

  const uniqueKeyCreators = useMemo(() => {
    const seen = new Set<string>()
    for (const k of keysList) {
      if (k?.creator_username) seen.add(k.creator_username)
    }
    return Array.from(seen)
  }, [keysList])

  const displayedKeys = useMemo(
    () => filteredKeys.slice(0, visibleKeysLimit),
    [filteredKeys, visibleKeysLimit]
  )

  const filteredUsers = useMemo(() => {
    if (!effectiveSearchUserQuery.trim()) return usersList
    const q = effectiveSearchUserQuery.toLowerCase()
    return usersList.filter(
      (u) =>
        Boolean(u) &&
        (String(u.username || '').toLowerCase().includes(q) ||
          String(u.email || '').toLowerCase().includes(q) ||
          String(u.role || '').toLowerCase().includes(q) ||
          String(u.uplink || '').toLowerCase().includes(q))
    )
  }, [usersList, effectiveSearchUserQuery])

  // Shared license telemetry summarizer used across Overview, filtered Keys toolbar, and Manage Users
  const summarizeLicenseList = (list: RymonLicense[]) => {
    let total = 0
    let active = 0
    let rawActive = 0
    let paused = 0
    let unused = 0
    let expired = 0
    let banned = 0
    let reset = 0
    let playingNow = 0
    let activeOrPaused = 0
    let hwidBound = 0
    let sellerLocked = 0
    const nowMs = Date.now()

    for (const k of list) {
      if (!k) continue
      total++
      const creatorBlock = getCreatorAccountBlockReason(k.creator_username, accountsByLowerUsername, {
        ...creatorBlockCheckOpts,
        nowMs
      })
      const isPaused = isLicenseEffectivelyPaused(k) || Boolean(creatorBlock && k.status !== 'BANNED' && k.status !== 'WAITING')
      const isExpired = isLicenseEffectivelyExpired(k, nowMs)
      if (creatorBlock && k.status !== 'BANNED') sellerLocked++
      if (k.status === 'ACTIVE') {
        rawActive++
        if (!isPaused && !isExpired) active++
        if (k.devices_used === 0) reset++
      }
      if (isPaused && !isExpired && k.status !== 'BANNED') paused++
      if ((k.status === 'ACTIVE' || k.status === 'PAUSED' || isPaused) && !isExpired && k.status !== 'BANNED') {
        activeOrPaused++
      }
      if (k.status === 'WAITING') unused++
      if (isExpired) expired++
      if (k.status === 'BANNED') banned++
      if (k.device_hwid && k.device_hwid.trim() !== '') hwidBound++
      if (isLicenseActivelyPlaying(k, onlineKeySet)) {
        playingNow++
      }
    }

    const notPlaying = Math.max(0, total - playingNow)
    return {
      total,
      active,
      rawActive,
      paused,
      unused,
      expired,
      banned,
      reset,
      playingNow,
      notPlaying,
      activeOrPaused,
      hwidBound,
      sellerLocked
    }
  }

  // Single-pass Overview Counts
  const stats = useMemo(() => {
    void localTimeTicker
    return summarizeLicenseList(keysList)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keysList, onlineKeySet, localTimeTicker, accountsByLowerUsername, creatorBlockCheckOpts])

  // Scoped stats for Keys tab when filtering a specific creator
  const keyToolbarStats = useMemo(() => {
    void localTimeTicker
    if (keyCreatorFilter === 'ALL') return stats
    const targetLower = keyCreatorFilter.toLowerCase()
    return summarizeLicenseList(
      keysList.filter((k) => (k.creator_username || '').toLowerCase() === targetLower)
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keysList, keyCreatorFilter, stats, onlineKeySet, localTimeTicker, accountsByLowerUsername, creatorBlockCheckOpts])

  // Single-pass per-user key summary for Manage Users rows
  const keyCountsByCreator = useMemo(() => {
    const map = new Map<string, { total: number; active: number; paused: number; unused: number; banned: number; expired: number; playing: number }>()
    const nowMs = Date.now()
    for (const k of keysList) {
      const uname = String(k?.creator_username || '').trim().toLowerCase()
      if (!uname) continue
      let entry = map.get(uname)
      if (!entry) {
        entry = { total: 0, active: 0, paused: 0, unused: 0, banned: 0, expired: 0, playing: 0 }
        map.set(uname, entry)
      }
      entry.total++
      const creatorBlock = getCreatorAccountBlockReason(k.creator_username, accountsByLowerUsername, {
        ...creatorBlockCheckOpts,
        nowMs
      })
      const isPaused = isLicenseEffectivelyPaused(k) || Boolean(creatorBlock && k.status !== 'BANNED' && k.status !== 'WAITING')
      const isExp = isLicenseEffectivelyExpired(k, nowMs)
      if (k.status === 'BANNED') entry.banned++
      else if (isExp) entry.expired++
      else if (isPaused) entry.paused++
      else if (k.status === 'WAITING') entry.unused++
      else if (k.status === 'ACTIVE') entry.active++
      if (isLicenseActivelyPlaying(k, onlineKeySet)) entry.playing++
    }
    return map
  }, [keysList, onlineKeySet, accountsByLowerUsername, creatorBlockCheckOpts])

  // Cross-App & Custom App Permission Engine (Debajoyti Authorization Engine)
  const openAppPermModal = (user: RymonAccount) => {
    setAppPermModalUser(user)
    const perms = user.permissions || {}
    setAppPermWildcard(Boolean(perms.allow_custom_apps))
    setAppPermAllowPrimaryApp(isUserAllowedForApp(user, PRIMARY_APP_NAME, securityPolicy, registeredApps))
    const allowed = Array.isArray(perms.allowed_apps)
      ? perms.allowed_apps.filter((n) => n && !isCanonicalPrimaryApp(n))
      : []
    setAppPermSelectedApps(allowed)
    setAppPermCanGenerate(perms.generate_key !== false)
    setAppPermTrialMode(
      typeof perms.allow_trial_keys === 'boolean'
        ? (perms.allow_trial_keys ? 'allow' : 'deny')
        : 'inherit'
    )
    const devOvr = Number(perms.max_devices_override)
    if (Number.isFinite(devOvr) && devOvr >= 1) {
      setAppPermDevicesMode('custom')
      setAppPermDevicesMax(Math.min(50, Math.floor(devOvr)))
    } else if (perms.allow_multi_device === false) {
      setAppPermDevicesMode('custom')
      setAppPermDevicesMax(1)
    } else {
      setAppPermDevicesMode('inherit')
      setAppPermDevicesMax(2)
    }
    const bulkOvr = Number(perms.max_bulk_override)
    if (Number.isFinite(bulkOvr) && bulkOvr >= 1) {
      setAppPermBulkMode('custom')
      setAppPermBulkMax(Math.min(50, Math.floor(bulkOvr)))
    } else {
      setAppPermBulkMode('inherit')
      setAppPermBulkMax(10)
    }
  }

  const handleSaveAppPermissions = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!appPermModalUser) return
    setAppPermLoading(true)
    const targetUsername = appPermModalUser.username
    const nextPermissions: RymonAccount['permissions'] = {
      ...(appPermModalUser.permissions || {}),
      app_access_explicit: true,
      allow_primary_app: appPermAllowPrimaryApp,
      allow_custom_apps: appPermWildcard,
      allowed_apps: [
        ...(appPermAllowPrimaryApp ? [PRIMARY_APP_NAME] : []),
        ...appPermSelectedApps
      ],
      generate_key: appPermCanGenerate,
      allow_trial_keys: appPermTrialMode === 'inherit' ? null : appPermTrialMode === 'allow',
      allow_multi_device: appPermDevicesMode === 'inherit' ? null : appPermDevicesMax > 1,
      max_devices_override: appPermDevicesMode === 'inherit' ? null : appPermDevicesMax,
      max_bulk_override: appPermBulkMode === 'inherit' ? null : appPermBulkMax
    }
    try {
      const saveRes = await updateUserPermissionsBackend(
        targetUsername,
        nextPermissions,
        currentUser?.username || 'debajoyti'
      )
      if (!saveRes.success) {
        showToast(`❌ ${saveRes.message || 'Failed to update permissions'}`)
        return
      }
      const updated = usersList.map((u) =>
        (u.username || '').toLowerCase() === targetUsername.toLowerCase()
          ? { ...u, permissions: nextPermissions }
          : u
      )
      setUsersList(updated)
      saveStoredAccounts(updated)
      showToast(`✅ Updated access & limits for @${targetUsername}`)
      setAppPermModalUser(null)
    } catch {
      showToast('❌ Failed to update app permissions')
    } finally {
      setAppPermLoading(false)
    }
  }

  // Sovereign RBAC tab isolation guard
  useEffect(() => {
    const streamerAllowed = ['license']
    if (isStreamer && !streamerAllowed.includes(activeTab)) {
      setActiveTab('license')
    } else if (
      isReseller &&
      !['license', 'overview', 'generate', 'keys', 'extend', 'advance'].includes(activeTab)
    ) {
      setActiveTab('overview')
    } else if (
      isAdmin &&
      ![
        'overview',
        'generate',
        'keys',
        'extend',
        'users',
        'add-balance',
        'referrals',
        'delete',
        'advance'
      ].includes(activeTab)
    ) {
      setActiveTab('overview')
    } else if (!isRootOwner && (activeTab === 'connect-api' || activeTab === 'apps')) {
      setActiveTab('overview')
    }
  }, [isStreamer, isReseller, isAdmin, isOwner, isRootOwner, activeTab])

  // Keyboard Escape dismisses whichever modal or mobile drawer is topmost
  useEffect(() => {
    const hasOpenOverlay = Boolean(
      showBulkExtendModal ||
        editingApp ||
        bonusModalKey ||
        renewConfirmTarget ||
        pwdModalUser ||
        appPermModalUser ||
        userKeyControlTarget ||
        deleteUserModalTarget ||
        mobileMenuOpen
    )
    if (!hasOpenOverlay) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || themeDialogOpen) return
      if (deleteUserModalTarget && !deleteUserBusy) {
        setDeleteUserModalTarget(null)
      } else if (userKeyControlTarget && !userKeyControlBusy) {
        setUserKeyControlTarget(null)
      } else if (appPermModalUser && !appPermLoading) {
        setAppPermModalUser(null)
      } else if (pwdModalUser && !pwdLoading) {
        setPwdModalUser(null)
      } else if (renewConfirmTarget && !renewConfirmLoading) {
        setRenewConfirmTarget(null)
      } else if (bonusModalKey && !bonusLoading) {
        setBonusModalKey(null)
        setBonusCreatorOverride(null)
      } else if (editingApp && !editAppLoading) {
        setEditingApp(null)
      } else if (showBulkExtendModal && !bulkExtendBusy) {
        setShowBulkExtendModal(false)
        setBulkExtendCreatorOverride(null)
      } else if (mobileMenuOpen) {
        setMobileMenuOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    themeDialogOpen,
    showBulkExtendModal,
    bulkExtendBusy,
    editingApp,
    editAppLoading,
    bonusModalKey,
    bonusLoading,
    renewConfirmTarget,
    renewConfirmLoading,
    pwdModalUser,
    pwdLoading,
    appPermModalUser,
    appPermLoading,
    userKeyControlTarget,
    userKeyControlBusy,
    deleteUserModalTarget,
    deleteUserBusy,
    mobileMenuOpen
  ])

  return (
    <div className="sg-app-shell" style={styles.appShell}>

      {/* ── GPU COMPOSITOR SPATIAL TRACKER & MUTED HARDWARE GEOMETRY ─── */}
      <SpotlightTracker />
      <CyberCoreCanvas isDashboard={isAuthenticated} />

      {/* Background Subtle Architectural Grid */}
      <div
        style={{
          ...styles.ambientGrid,
          backgroundColor: isAuthenticated ? 'rgba(5, 3, 11, 0.56)' : 'transparent',
          opacity: isAuthenticated ? 0.85 : 0.25,
          transition: 'background-color 0.5s ease, opacity 0.5s ease'
        }}
      />

      {/* ── TOP NAV HEADER ─────────────────────────────────────────────────── */}
      <header className="sg-top-header" style={styles.topHeader}>
        <div className="sg-header-left" style={styles.headerLeft}>
          <button
            onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
            className="sg-mobile-menu-toggle"
            style={styles.mobileMenuToggle}
            aria-label="Toggle menu"
          >
            <IconMenu />
          </button>
          <div
            className="sg-brand-cluster"
            style={styles.brandCluster}
          >
            <RymonAnimatedLogo size="sm" showText={false} />
            <div className="sg-brand-text-block" style={{ minWidth: 0, overflow: 'hidden' }}>
              <div className="sg-brand-title" style={styles.brandTitleText}>
                RYMON
              </div>
            </div>
          </div>
        </div>

        <div className="sg-header-right" style={styles.headerRight}>
          {/* Reseller Subscription Validity Timer */}
          {isAuthenticated && currentUser?.role !== 'streamer' && (() => {
            const sub = getResellerSubscriptionStatus(currentUser)
            if (!sub) return null
            return (
              <div
                className="sg-sub-pill"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '6px 12px',
                  borderRadius: '8px',
                  background: sub.bg,
                  border: `1px solid ${sub.border}`,
                  fontSize: '11px',
                  fontWeight: 800,
                  color: sub.color,
                  letterSpacing: '0.2px',
                  cursor: (isOwner || isAdmin) ? 'pointer' : 'default',
                  userSelect: 'none'
                }}
                onClick={() => (isOwner || isAdmin) && handleSelectTab('users')}
                title={`Reseller Pass: ${sub.sublabel}`}
              >
                <span>{sub.label}</span>
              </div>
            )
          })()}

          {/* Wallet Balance Pill */}
          {isAuthenticated && currentUser?.role !== 'streamer' && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <div
                className="sg-balance-pill"
                style={styles.balancePill}
                onClick={() => (isOwner || isAdmin) && handleSelectTab('add-balance')}
                title={isOwner || isAdmin ? 'Manage balances' : 'Wallet balance'}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', color: 'var(--accent-core)' }}>
                  <IconWallet />
                </span>
                <span style={styles.balanceAmount}>
                  {isOwner ? 'FREE' : `₹${walletBalance.toLocaleString('en-IN')}`}
                </span>
              </div>
              {/* ➕ Add Funds button for non-owner users */}
              {!isOwner && (
                <button
                  type="button"
                  onClick={() => handleSelectTab('add-balance')}
                  title="Add funds to your wallet via UPI / Razorpay"
                  className="sg-add-funds-btn"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                    padding: '5px 11px',
                    minHeight: '34px',
                    borderRadius: '9px',
                    border: '1px solid var(--accent-rim)',
                    background: 'var(--accent-soft)',
                    color: 'var(--accent-bright)',
                    boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.16)',
                    fontSize: '11px',
                    fontWeight: 700,
                    cursor: 'pointer',
                    whiteSpace: 'nowrap',
                    transition: 'transform 0.16s ease, filter 0.16s ease, border-color 0.16s ease'
                  }}
                >
                  <span className="sg-add-funds-label-long">➕ Add Funds</span>
                  <span className="sg-add-funds-label-short">+ Funds</span>
                </button>
              )}
            </div>
          )}

          {/* Database & WebSocket Link Status */}
          <div className="sg-telemetry-pill" style={styles.telemetryPill}>
            <span
              className={isLiveConnected ? 'sg-live-beacon' : undefined}
              style={{
                ...styles.pulseDot,
                background: isLiveConnected ? '#10b981' : '#64748b'
              }}
            />
            <span className="sg-telemetry-text" style={styles.telemetryText}>
              {isLiveConnected ? 'LIVE' : 'STANDBY'}
            </span>
            <AudioWaveformBars
              color={isLiveConnected ? 'var(--accent-core)' : '#64748b'}
              bars={4}
              height={12}
            />
            <span className="sg-ping-text" style={styles.pingText}>
              {ping === null ? '--ms' : ping > 1200 ? 'CONNECTING' : `${ping}ms`}
            </span>
          </div>

          {!isStreamer && (
            <button
              type="button"
              className="sg-ai-trigger"
              onClick={() => {
                setAiAssistantLoaded(true)
                setAiAssistantOpen(true)
              }}
              title="Open RYMON AI"
              aria-label="Open RYMON AI"
            >
              <span className="sg-ai-trigger-spark" aria-hidden="true">⚡</span>
              <span className="sg-ai-trigger-label">AI</span>
            </button>
          )}

          <ThemePopupSwitcher onOpenChange={setThemeDialogOpen} />

          {/* User Profile Pill */}
          {isAuthenticated ? (
            <div className="sg-user-profile-pill" style={styles.userProfilePill}>
              <div style={styles.userAvatarSquare}>
                {currentUser?.username ? currentUser.username.charAt(0).toUpperCase() : 'U'}
              </div>
              <div className="sg-user-name-block" style={styles.userNameBlock}>
                <span style={styles.userNameText}>
                  {currentUser?.username || 'Streamer'}
                </span>
                <span style={styles.userRoleTag}>
                  {currentUser?.role === 'owner'
                    ? (currentUser.username?.toLowerCase() === 'debajoyti' ? 'ROOT OWNER' : 'OWNER')
                    : (currentUser?.role ? currentUser.role.toUpperCase() : 'PORTAL')}
                </span>
              </div>
              <button
                onClick={handleLogout}
                style={styles.headerLogoutBtn}
                className="sg-header-logout-btn"
                title="Logout"
                aria-label="Logout"
              >
                <IconLogout />
              </button>
            </div>
          ) : (
            <button
              onClick={() => {
                setStaffUsername('')
                setStaffPassword('')
                setAuthMode('staff')
              }}
              style={styles.quickLoginBtn}
            >
              Sign In
            </button>
          )}
        </div>
      </header>

      {/* ── DYNAMIC ISLAND (AUTHENTICATED) + LOGIN/ERROR BANNER FALLBACK ───── */}
      {canUseIsland && (
        <IslandErrorBoundary
          onError={() => {
            clearAllIslandActivities()
            setIslandFailed(true)
          }}
        >
          <Suspense fallback={null}>
            <RymonDynamicIsland />
          </Suspense>
        </IslandErrorBoundary>
      )}
      {!canUseIsland && actionSuccessMsg && (
        <div style={styles.toastBanner}>
          <span>✓ {actionSuccessMsg}</span>
        </div>
      )}

      {/* ── CONDITIONAL VIEW: AUTH GATEWAY VS MAIN WORKSPACE ────────────────── */}
      {!isAuthenticated ? (
        <div className="sg-gateway-stage">
          <div
            className="sg-auth-gate-box sg-beam-card sg-3d-card sg-spotlight-card"
            data-tilt-max="2.0"
            style={{
              ...styles.authGateBox,
              margin: '0 auto',
              width: '100%'
            }}
          >
            {/* Brand Header Layer (Lifted cleanly along Z) */}
            <div className="sg-3d-lift" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', marginBottom: '20px', flexWrap: 'wrap' }}>
              <button
                type="button"
                aria-label="Replay RYMON Corporation intro"
                style={{
                  background: 'transparent',
                  border: 'none',
                  padding: 0,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  textAlign: 'left'
                }}
                onClick={() => window.dispatchEvent(new CustomEvent('replay_rymon_intro'))}
                title="Replay RYMON CORPORATION Intro"
              >
                <RymonAnimatedLogo size="md" showText={true} />
              </button>
              <div style={styles.authBadge}>
                ACCESS CONSOLE
              </div>
            </div>

            {/* Tri-Gateway Tabs: Staff Portal vs Streamer Key vs Dedicated Key Reset */}
            <div className="sg-auth-tab-selector" style={styles.authTabSelector}>
              <button
                onClick={() => {
                  setAuthMode('staff')
                  setAuthError('')
                  if (typeof window !== 'undefined') window.history.pushState({}, '', '/')
                }}
                className="sg-auth-tab-btn"
                style={{
                  ...styles.authTabBtn,
                  ...(authMode === 'staff' ? styles.authTabBtnActive : {})
                }}
              >
                Staff Portal
              </button>
              <button
                onClick={() => {
                  setAuthMode('key')
                  setAuthError('')
                  if (typeof window !== 'undefined') window.history.pushState({}, '', '/')
                }}
                className="sg-auth-tab-btn"
                style={{
                  ...styles.authTabBtn,
                  ...(authMode === 'key' ? styles.authTabBtnActive : {})
                }}
              >
                Streamer Key
              </button>
              <button
                onClick={() => {
                  setAuthMode('keyreset')
                  setAuthError('')
                  setSelfResetMsg('')
                  if (typeof window !== 'undefined') window.history.pushState({}, '', '/keyreset')
                }}
                className="sg-auth-tab-btn"
                style={{
                  ...styles.authTabBtn,
                  ...(authMode === 'keyreset'
                    ? {
                        ...styles.authTabBtnActive,
                        background: 'rgba(16, 185, 129, 0.14)',
                        borderColor: 'rgba(16, 185, 129, 0.45)',
                        color: '#34d399'
                      }
                    : {})
                }}
              >
                Reset HWID
              </button>
            </div>

          {authMode === 'staff' ? (
            <div>
              {/* Clean Segmented Switcher: Sign In vs Register */}
              <div
                style={{
                  display: 'flex',
                  gap: '4px',
                  padding: '4px',
                  backgroundColor: '#06080c',
                  borderRadius: '10px',
                  border: '1px solid rgba(255, 255, 255, 0.08)',
                  marginBottom: '18px'
                }}
              >
                <button
                  type="button"
                  onClick={() => {
                    setIsRegisterMode(false)
                    setAuthError('')
                    setRegError('')
                  }}
                  style={{
                    flex: 1,
                    padding: '8px 12px',
                    borderRadius: '7px',
                    border: !isRegisterMode ? '1px solid rgba(255, 255, 255, 0.16)' : '1px solid transparent',
                    background: !isRegisterMode ? 'rgba(255, 255, 255, 0.08)' : 'transparent',
                    color: !isRegisterMode ? '#f8fafc' : '#94a3b8',
                    fontSize: '12px',
                    fontWeight: 600,
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '6px',
                    transition: 'background-color 0.15s ease, color 0.15s ease'
                  }}
                >
                  Sign In
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setIsRegisterMode(true)
                    setAuthError('')
                    setRegError('')
                  }}
                  style={{
                    flex: 1,
                    padding: '8px 12px',
                    borderRadius: '7px',
                    border: isRegisterMode ? '1px solid rgba(255, 255, 255, 0.16)' : '1px solid transparent',
                    background: isRegisterMode ? 'rgba(255, 255, 255, 0.08)' : 'transparent',
                    color: isRegisterMode ? '#f8fafc' : '#94a3b8',
                    fontSize: '12px',
                    fontWeight: 600,
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '6px',
                    transition: 'background-color 0.15s ease, color 0.15s ease'
                  }}
                >
                  Register with Invite
                </button>
              </div>

              {!isRegisterMode ? (
                <div>
                  <div style={{ marginBottom: '14px', textAlign: 'left' }}>
                    <span className="sg-serif-kicker" style={{ display: 'block', marginBottom: '2px' }}>
                      Encrypted Operator Access
                    </span>
                    <h2 className="sg-gradient-title" style={{ ...styles.authHead, margin: 0, fontSize: '20px', letterSpacing: '-0.025em' }}>
                      Staff Portal Sign In
                    </h2>
                    <p style={{ margin: '4px 0 0 0', fontSize: '11.5px', color: '#94a3b8' }}>
                      Access your Reseller, Admin, or Founder control dashboard.
                    </p>
                  </div>

                  <form onSubmit={handleStaffLogin} style={styles.authForm}>
                    <div style={styles.formGroup}>
                      <label style={styles.formLabel}>USERNAME</label>
                      <input
                        type="text"
                        value={staffUsername}
                        onChange={(e) => setStaffUsername(e.target.value)}
                        placeholder="Enter registered username"
                        style={styles.keyInput}
                        required
                        autoComplete="username"
                      />
                    </div>

                    <div style={styles.formGroup}>
                      <label style={styles.formLabel}>PASSWORD</label>
                      <input
                        type="password"
                        value={staffPassword}
                        onChange={(e) => setStaffPassword(e.target.value)}
                        placeholder="Enter account password"
                        style={styles.keyInput}
                        required
                        autoComplete="current-password"
                      />
                    </div>

                    <button
                      type="submit"
                      disabled={authLoading || staffLockSeconds > 0}
                      className={staffLockSeconds > 0 ? undefined : 'sg-cta-glow'}
                      style={{
                        ...styles.submitBtn,
                        ...(staffLockSeconds > 0
                          ? {
                              background: 'rgba(239, 68, 68, 0.2)',
                              border: '1px solid #ef4444',
                              color: '#f87171',
                              cursor: 'not-allowed'
                            }
                          : {})
                      }}
                    >
                      {authLoading
                        ? 'AUTHENTICATING...'
                        : staffLockSeconds > 0
                          ? `🔒 LOCKED (${formatLockCountdown(staffLockSeconds)})`
                          : 'SIGN IN TO DASHBOARD'}
                    </button>

                    {staffLockSeconds > 0 && (
                      <div
                        style={{
                          marginTop: '10px',
                          padding: '10px 14px',
                          borderRadius: '8px',
                          background: 'rgba(239, 68, 68, 0.12)',
                          border: '1px solid rgba(239, 68, 68, 0.4)',
                          color: '#f87171',
                          fontSize: '12.5px',
                          fontWeight: 600,
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between'
                        }}
                      >
                        <span>🔒 5-Minute Security Lockout Active</span>
                        <span style={{ fontFamily: 'var(--mono-font)', fontVariantNumeric: 'tabular-nums', fontWeight: 800, fontSize: '14px', color: '#ef4444' }}>
                          {formatLockCountdown(staffLockSeconds)}
                        </span>
                      </div>
                    )}

                    {authError && <div style={styles.errorBox}>{authError}</div>}
                  </form>
                </div>
              ) : (
                <div>
                  <div style={{ marginBottom: '14px', textAlign: 'left' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '4px' }}>
                      <h2 style={{ ...styles.authHead, margin: 0, fontSize: '18px', letterSpacing: '-0.3px' }}>
                        Staff Onboarding
                      </h2>
                      <span
                        style={{
                          fontSize: '9.5px',
                          fontWeight: 800,
                          letterSpacing: '0.6px',
                          textTransform: 'uppercase',
                          padding: '2px 7px',
                          borderRadius: '5px',
                          background: 'var(--accent-soft)',
                          color: 'var(--accent-bright)',
                          border: '1px solid var(--accent-rim)'
                        }}
                      >
                        Invite Only
                      </span>
                    </div>
                    <p style={{ margin: 0, fontSize: '11.5px', color: '#94a3b8', lineHeight: 1.4 }}>
                      Create your account using an authorized invite code.
                    </p>
                  </div>

                  <form onSubmit={handleRegister} style={styles.authForm}>
                    <div style={styles.formGroup}>
                      <label style={{ ...styles.formLabel, display: 'flex', justifyContent: 'space-between' }}>
                        <span>DESIRED USERNAME</span>
                        <span style={{ fontSize: '10.5px', color: '#64748b' }}>min 3 characters</span>
                      </label>
                      <input
                        type="text"
                        value={regUsername}
                        onChange={(e) => setRegUsername(e.target.value)}
                        placeholder="e.g. ShadowReseller"
                        style={styles.keyInput}
                        required
                        autoComplete="username"
                      />
                    </div>

                    <div style={styles.formGroup}>
                      <label style={{ ...styles.formLabel, display: 'flex', justifyContent: 'space-between' }}>
                        <span>ACCOUNT PASSWORD</span>
                        <span style={{ fontSize: '10.5px', color: '#64748b' }}>min 4 characters</span>
                      </label>
                      <input
                        type="password"
                        value={regPassword}
                        onChange={(e) => setRegPassword(e.target.value)}
                        placeholder="Create strong account password"
                        style={styles.keyInput}
                        required
                        autoComplete="new-password"
                      />
                    </div>

                    <div style={styles.formGroup}>
                      <label style={{ ...styles.formLabel, display: 'flex', justifyContent: 'space-between' }}>
                        <span>EMAIL ADDRESS</span>
                        <span style={{ fontSize: '10.5px', color: '#64748b' }}>optional · for receipts</span>
                      </label>
                      <input
                        type="email"
                        value={regEmail}
                        onChange={(e) => setRegEmail(e.target.value)}
                        placeholder="e.g. partner@example.com"
                        style={styles.keyInput}
                        autoComplete="email"
                      />
                    </div>

                    <div style={styles.formGroup}>
                      <label style={{ ...styles.formLabel, display: 'flex', justifyContent: 'space-between', color: 'var(--accent-bright)' }}>
                        <span>INVITE CODE</span>
                        <span style={{ fontSize: '10px', color: 'var(--accent-core)', fontWeight: 800 }}>REQUIRED</span>
                      </label>
                      <input
                        type="text"
                        value={regInviteCode}
                        onChange={(e) => setRegInviteCode(e.target.value.toUpperCase())}
                        placeholder="e.g. RYMON-RES-XXXXX"
                        style={{
                          ...styles.keyInput,
                          textTransform: 'uppercase',
                          fontFamily: 'var(--mono-font)',
                          fontVariantNumeric: 'tabular-nums',
                          letterSpacing: '1px',
                          borderColor: regInviteCode ? 'var(--accent-rim)' : 'rgba(255, 255, 255, 0.15)',
                          background: regInviteCode ? 'var(--accent-soft)' : undefined
                        }}
                        required
                      />
                      <div style={{ marginTop: '5px', fontSize: '11px', color: '#64748b', display: 'flex', alignItems: 'center', gap: '5px' }}>
                        <span>🎫</span>
                        <span>Unlocks instant 30D / 60D staff pass & starting wallet balance.</span>
                      </div>
                    </div>

                    <button
                      type="submit"
                      disabled={regLoading}
                      className="sg-cta-glow"
                      style={{
                        ...styles.submitBtn,
                        marginTop: '4px'
                      }}
                    >
                      {regLoading ? 'Creating Account...' : 'Create Account & Continue'}
                    </button>

                    {regError && <div style={{ ...styles.errorBox, marginTop: '12px' }}>{regError}</div>}
                  </form>
                </div>
              )}
            </div>
          ) : authMode === 'key' ? (
            <div>
              <h2 style={styles.authHead}>Streamer Key</h2>

              <form onSubmit={handleKeyAuth} style={styles.authForm}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px', fontWeight: 600, color: '#94a3b8' }}>
                  <span>LICENSE KEY</span>
                </div>
                <input
                  type="text"
                  value={keyInput}
                  onChange={(e) => setKeyInput(e.target.value)}
                  placeholder="Enter your Rymon license key (e.g. RYMON-FF-XXXX-XXXX)"
                  style={styles.keyInput}
                  required
                />

                <button
                  type="submit"
                  disabled={authLoading || keyLockSeconds > 0}
                  className={keyLockSeconds > 0 ? undefined : 'sg-cta-glow'}
                  style={{
                    ...styles.submitBtn,
                    ...(keyLockSeconds > 0
                      ? {
                          background: 'rgba(239, 68, 68, 0.2)',
                          border: '1px solid #ef4444',
                          color: '#f87171',
                          cursor: 'not-allowed'
                        }
                      : {})
                  }}
                >
                  {authLoading
                    ? 'VERIFYING KEYAUTH...'
                    : keyLockSeconds > 0
                      ? `🔒 LOCKED (${formatLockCountdown(keyLockSeconds)})`
                      : 'CONNECT GHOST REMOTE'}
                </button>

                {keyLockSeconds > 0 && (
                  <div
                    style={{
                      padding: '10px 14px',
                      borderRadius: '8px',
                      background: 'rgba(239, 68, 68, 0.12)',
                      border: '1px solid rgba(239, 68, 68, 0.4)',
                      color: '#f87171',
                      fontSize: '12.5px',
                      fontWeight: 600,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between'
                    }}
                  >
                    <span>🔒 5-Minute KeyAuth Lockout Active</span>
                    <span style={{ fontFamily: 'var(--mono-font)', fontVariantNumeric: 'tabular-nums', fontWeight: 800, fontSize: '14px', color: '#ef4444' }}>
                      {formatLockCountdown(keyLockSeconds)}
                    </span>
                  </div>
                )}


                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    disabled={selfResetBusy}
                    onClick={() => handleCustomerSelfResetHwid(keyInput)}
                    style={{
                      width: '100%',
                      padding: '10px 12px',
                      borderRadius: '10px',
                      backgroundColor: 'rgba(5, 223, 114, 0.12)',
                      border: '1px solid rgba(5, 223, 114, 0.4)',
                      color: '#05df72',
                      fontWeight: 800,
                      fontSize: '11px',
                      cursor: 'pointer',
                      whiteSpace: 'nowrap'
                    }}
                  >
                    {selfResetBusy
                      ? 'RESETTING HWID...'
                      : (securityPolicy.client_hwid_limit_per_day ?? 1) > 0
                      ? `🔄 RESET KEY HWID (${securityPolicy.client_hwid_limit_per_day ?? 1}/DAY)`
                      : '🔒 RESET HWID (DISABLED)'}
                  </button>
                </div>

                {selfResetMsg && (
                  <div
                    style={{
                      padding: '10px 12px',
                      borderRadius: '8px',
                      background: 'rgba(5, 223, 114, 0.1)',
                      border: '1px solid rgba(5, 223, 114, 0.35)',
                      color: '#e2e8f0',
                      fontSize: '12px'
                    }}
                  >
                    {selfResetMsg}
                  </div>
                )}

                {authError && <div style={styles.errorBox}>{authError}</div>}
              </form>
            </div>
          ) : (
            <div className="sg-keyreset-portal" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
              <div style={{ textAlign: 'center' }}>
                <div
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    padding: '5px 12px',
                    borderRadius: '20px',
                    backgroundColor: 'rgba(5, 223, 114, 0.12)',
                    border: '1px solid rgba(5, 223, 114, 0.35)',
                    color: '#05df72',
                    fontSize: '11px',
                    fontWeight: 800,
                    letterSpacing: '0.08em',
                    marginBottom: '10px'
                  }}
                >
                  <span>🔄</span> SELF-SERVICE HWID RESET PORTAL
                </div>
                <h2 style={{ margin: '0 0 6px', fontSize: '20px', fontWeight: 900, color: '#f8fafc', letterSpacing: '-0.02em' }}>
                  Reset License Key HWID
                </h2>
                <p style={{ margin: 0, fontSize: '12px', color: '#94a3b8', lineHeight: '1.5' }}>
                  Unbind your license key from your old phone or emulator to activate on a new device.
                </p>
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  handleCustomerSelfResetHwid(keyInput)
                }}
                style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}
              >
                <div style={styles.formGroup}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                    <label style={styles.formLabel}>ENTER LICENSE KEY</label>
                    <span style={{ color: (securityPolicy.client_hwid_limit_per_day ?? 1) > 0 ? '#05df72' : '#f87171', fontSize: '11px', fontWeight: 700 }}>
                      {(securityPolicy.client_hwid_limit_per_day ?? 1) > 0
                        ? `${securityPolicy.client_hwid_limit_per_day ?? 1} ${(securityPolicy.client_hwid_limit_per_day ?? 1) === 1 ? 'RESET' : 'RESETS'} / DAY`
                        : 'DISABLED (CONTACT SELLER)'}
                    </span>
                  </div>
                  <input
                    type="text"
                    value={keyInput}
                    onChange={(e) => {
                      setKeyInput(e.target.value.toUpperCase())
                      setSelfResetMsg('')
                    }}
                    placeholder="RYMON-XXXX-XXXX-XXXX"
                    style={{
                      ...styles.keyInput,
                      textAlign: 'center',
                      fontFamily: 'var(--mono-font)',
                      fontVariantNumeric: 'tabular-nums',
                      fontWeight: 700,
                      letterSpacing: '1px',
                      fontSize: '14px',
                      textTransform: 'uppercase',
                      borderColor: 'rgba(5, 223, 114, 0.4)'
                    }}
                    autoFocus
                    required
                  />
                </div>

                <button
                  type="submit"
                  disabled={selfResetBusy}
                  style={{
                    ...styles.submitBtn,
                    background: 'linear-gradient(135deg, #05df72 0%, #00b853 100%)',
                    color: '#000',
                    fontWeight: 900,
                    fontSize: '13px',
                    letterSpacing: '0.05em',
                    boxShadow: '0 0 25px rgba(5, 223, 114, 0.3)',
                    cursor: selfResetBusy ? 'not-allowed' : 'pointer'
                  }}
                >
                  {selfResetBusy ? 'RESETTING ON RYMON CORE...' : '🔄 RESET DEVICE HWID NOW'}
                </button>
              </form>

              {selfResetMsg && (
                <div
                  style={{
                    padding: '12px 14px',
                    borderRadius: '10px',
                    background:
                      selfResetMsg.toLowerCase().includes('fail') ||
                      selfResetMsg.toLowerCase().includes('exceeded') ||
                      selfResetMsg.toLowerCase().includes('not found') ||
                      selfResetMsg.toLowerCase().includes('error')
                        ? 'rgba(239, 68, 68, 0.12)'
                        : 'rgba(5, 223, 114, 0.12)',
                    border:
                      selfResetMsg.toLowerCase().includes('fail') ||
                      selfResetMsg.toLowerCase().includes('exceeded') ||
                      selfResetMsg.toLowerCase().includes('not found') ||
                      selfResetMsg.toLowerCase().includes('error')
                        ? '1px solid rgba(239, 68, 68, 0.4)'
                        : '1px solid rgba(5, 223, 114, 0.4)',
                    color: '#f8fafc',
                    fontSize: '12.5px',
                    lineHeight: '1.5',
                    textAlign: 'center'
                  }}
                >
                  {selfResetMsg}
                </div>
              )}

              {/* Information Note */}
              <div style={{ textAlign: 'center', fontSize: '12px', color: '#64748b', marginTop: '6px' }}>
                Once reset, launch your application on the new device to pair hardware automatically.
              </div>

              {/* Bottom Quick Links */}
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'center',
                  alignItems: 'center',
                  marginTop: '4px',
                  paddingTop: '12px',
                  borderTop: '1px solid rgba(255, 255, 255, 0.08)'
                }}
              >
                <button
                  type="button"
                  onClick={() => {
                    setAuthMode('key')
                    if (typeof window !== 'undefined') window.history.pushState({}, '', '/')
                  }}
                  style={{
                    background: 'none',
                    border: 'none',
                    color: 'var(--accent-bright)',
                    fontSize: '12px',
                    fontWeight: 700,
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                    padding: '4px 8px'
                  }}
                >
                  <span>🔑</span> Go to License Portal
                </button>
              </div>
            </div>
          )}

            {/* Holographic Gateway Telemetry Footer */}
            <div
              style={{
                marginTop: '20px',
                paddingTop: '14px',
                borderTop: '1px solid rgba(255, 255, 255, 0.08)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '10px',
                flexWrap: 'wrap'
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <AudioWaveformBars color={isLiveConnected ? 'var(--accent-core)' : '#f59e0b'} bars={5} height={14} />
                <span className="sg-mono-num" style={{ fontSize: '10.5px', fontWeight: 700, color: '#94a3b8', letterSpacing: '0.06em' }}>
                  {isLiveConnected ? (ping !== null ? `MESH ONLINE · ${ping}ms` : 'MESH ONLINE') : 'CORE STANDBY'}
                </span>
              </div>
              <button
                type="button"
                onClick={() => window.dispatchEvent(new CustomEvent('replay_rymon_intro'))}
                style={{
                  background: 'var(--accent-soft)',
                  border: '1px solid var(--accent-rim)',
                  color: 'var(--accent-bright)',
                  fontSize: '10px',
                  fontWeight: 800,
                  letterSpacing: '0.06em',
                  padding: '5px 10px',
                  borderRadius: '999px',
                  cursor: 'pointer'
                }}
              >
                ▶ REPLAY 3D INTRO
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="sg-main-layout" style={styles.mainLayout}>
          {/* Mobile Backdrop Overlay */}
          {mobileMenuOpen && (
            <div
              className="sg-mobile-backdrop"
              onClick={() => setMobileMenuOpen(false)}
            />
          )}

          {/* LEFT SIDEBAR NAVIGATION */}
          <aside
            className={`sg-sidebar ${mobileMenuOpen ? 'open' : ''}`}
            style={{
              ...styles.sidebar,
              ...(mobileMenuOpen ? styles.sidebarMobileOpen : {})
            }}
          >
            {/* Mobile Drawer Header */}
            <div className="sg-mobile-drawer-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span style={{ fontWeight: 700, fontSize: '13px', color: '#f8fafc', letterSpacing: '0.04em' }}>
                  MENU
                </span>
              </div>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="sg-mobile-close-btn"
                aria-label="Close navigation"
              >
                <IconClose />
              </button>
            </div>

            {/* User mini status */}
            <div style={styles.sidebarUserCard}>
              <div style={styles.sidebarUserRow}>
                <div style={styles.sidebarUserAvatar}>
                  {currentUser?.username ? currentUser.username.charAt(0).toUpperCase() : 'U'}
                </div>
                <div>
                  <div style={styles.sidebarUserName}>
                    {currentUser?.username || 'Streamer'}
                  </div>
                  <div style={styles.sidebarUserSub}>
                    <span style={styles.activeDot} />{' '}
                    {currentUser?.role === 'owner'
                      ? (currentUser.username?.toLowerCase() === 'debajoyti' ? 'ROOT OWNER' : 'OWNER')
                      : (currentUser?.role ? currentUser.role.toUpperCase() : 'PORTAL')}
                  </div>
                </div>
              </div>

              {/* Reseller Subscription Countdown Pass */}
              {currentUser && currentUser.role !== 'streamer' && (() => {
                const sub = getResellerSubscriptionStatus(currentUser)
                if (!sub) return null
                return (
                  <div
                    style={{
                      marginTop: '10px',
                      padding: '8px 10px',
                      borderRadius: '8px',
                      background: sub.bg,
                      border: `1px solid ${sub.border}`,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '3px'
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span style={{ fontSize: '10.5px', fontWeight: 800, color: sub.color, letterSpacing: '0.2px' }}>
                        {sub.label}
                      </span>
                      {sub.isExpired && (
                        <span style={{ fontSize: '8.5px', fontWeight: 800, color: '#f87171', background: 'rgba(239,68,68,0.25)', padding: '1px 5px', borderRadius: '4px' }}>
                          LOCKED
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: '9.5px', color: '#94a3b8' }}>
                      {sub.sublabel}
                    </div>
                  </div>
                )
              })()}
            </div>

            {/* Nav Categories */}
            <nav style={styles.navStack}>
              {/* Telemetry Remote */}
              {isStreamer && (
                <>
                  <div style={styles.navCategoryHeader}>MY LICENSE</div>
                  <button
                    className="sg-nav-item"
                    onClick={() => handleSelectTab('license')}
                    style={{
                      ...styles.navItem,
                      ...(activeTab === 'license' ? styles.navItemActive : {})
                    }}
                  >
                    <span style={styles.navIcon}><IconKey /></span>
                    <span>License Status</span>
                    <span style={styles.cyanMiniBadge}>ACTIVE</span>
                  </button>
                </>
              )}

              {/* Streamer-Specific Utilities */}
              {isStreamer && (
                <>
                  <div style={styles.navCategoryHeader}>STREAMER</div>
                  <button
                    className="sg-nav-item"
                    onClick={() => {
                      setMobileMenuOpen(false)
                      window.dispatchEvent(new CustomEvent('replay_rymon_intro'))
                    }}
                    style={styles.navItem}
                  >
                    <span style={styles.navIcon}><IconPlay /></span>
                    <span>Replay Intro</span>
                  </button>
                </>
              )}

              {/* Staff-Only Navigation Sections (Hidden from key-login Streamers) */}
              {!isStreamer && (
                <>
                  <div style={styles.navCategoryHeader}>CORE</div>
                  <button
                    className="sg-nav-item"
                    onClick={() => handleSelectTab('overview')}
                    style={{
                      ...styles.navItem,
                      ...(activeTab === 'overview' ? styles.navItemActive : {})
                    }}
                  >
                    <span style={styles.navIcon}><IconOverview /></span>
                    <span>Overview</span>
                  </button>

                  <div style={styles.navCategoryHeader}>LICENSES</div>
                  <button
                    className="sg-nav-item"
                    onClick={() => handleSelectTab('generate')}
                    style={{
                      ...styles.navItem,
                      ...(activeTab === 'generate' ? styles.navItemActive : {})
                    }}
                  >
                    <span style={styles.navIcon}><IconPlus /></span>
                    <span>Generate Key</span>
                  </button>
                  <button
                    className="sg-nav-item"
                    onClick={() => handleSelectTab('keys')}
                    style={{
                      ...styles.navItem,
                      ...(activeTab === 'keys' ? styles.navItemActive : {})
                    }}
                  >
                    <span style={styles.navIcon}><IconKey /></span>
                    <span>License Keys</span>
                  </button>

                  {isReseller && (
                    <>
                      <div style={styles.navCategoryHeader}>PRICING</div>
                      <button
                        className="sg-nav-item"
                        onClick={() => handleSelectTab('advance')}
                        style={{
                          ...styles.navItem,
                          ...(activeTab === 'advance' ? styles.navItemActive : {})
                        }}
                      >
                        <span style={styles.navIcon}><IconPricing /></span>
                        <span>Reseller Pricing</span>
                      </button>
                    </>
                  )}

                  {/* Owner & Admin — Full management view */}
                  {(isOwner || isAdmin) && (
                    <>
                      {isRootOwner && (
                        <button
                          className="sg-nav-item"
                          onClick={() => handleSelectTab('connect-api')}
                          style={{
                            ...styles.navItem,
                            ...(activeTab === 'connect-api' ? styles.navItemActive : {})
                          }}
                        >
                          <span style={styles.navIcon}><IconApi /></span>
                          <span>Connect & API</span>
                          <span style={{ ...styles.cyanMiniBadge, background: 'rgba(16, 185, 129, 0.15)', color: '#10b981', border: '1px solid rgba(16, 185, 129, 0.3)' }}>ROOT</span>
                        </button>
                      )}

                      <div style={styles.navCategoryHeader}>MANAGEMENT</div>
                      <button
                        className="sg-nav-item"
                        onClick={() => handleSelectTab('referrals')}
                        style={{
                          ...styles.navItem,
                          ...(activeTab === 'referrals' ? styles.navItemActive : {})
                        }}
                      >
                        <span style={styles.navIcon}><IconInvite /></span>
                        <span>Invite Codes</span>
                        <span style={styles.cyanMiniBadge}>{isOwner ? 'OWNER' : 'ADMIN'}</span>
                      </button>
                      <button
                        className="sg-nav-item"
                        onClick={() => handleSelectTab('users')}
                        style={{
                          ...styles.navItem,
                          ...(activeTab === 'users' ? styles.navItemActive : {})
                        }}
                      >
                        <span style={styles.navIcon}><IconUsers /></span>
                        <span>{isRootOwner ? 'Users (All)' : isOwner ? 'My Team' : 'My Resellers'}</span>
                      </button>
                      <button
                        className="sg-nav-item"
                        onClick={() => handleSelectTab('add-balance')}
                        style={{
                          ...styles.navItem,
                          ...(activeTab === 'add-balance' ? styles.navItemActive : {})
                        }}
                      >
                        <span style={styles.navIcon}><IconWallet /></span>
                        <span>{isOwner ? 'Add Balance' : 'Transfer Balance'}</span>
                        <span style={styles.cyanMiniBadge}>{isOwner ? 'FREE' : 'WALLET'}</span>
                      </button>

                      <button
                        className="sg-nav-item"
                        onClick={() => handleSelectTab('advance')}
                        style={{
                          ...styles.navItem,
                          ...(activeTab === 'advance' ? styles.navItemActive : {})
                        }}
                      >
                        <span style={styles.navIcon}><IconPricing /></span>
                        <span>{isRootOwner ? 'Pricing & Policies' : isOwner ? 'Downline Pricing' : 'Reseller Pricing'}</span>
                      </button>

                      <div style={styles.navCategoryHeader}>SYSTEM</div>
                      {isRootOwner && (
                        <button
                          className="sg-nav-item"
                          onClick={() => handleSelectTab('apps')}
                          style={{
                            ...styles.navItem,
                            ...(activeTab === 'apps' ? styles.navItemActive : {})
                          }}
                        >
                          <span style={styles.navIcon}><IconApps /></span>
                          <span>App Manager</span>
                          <span style={styles.cyanMiniBadge}>FOUNDER</span>
                        </button>
                      )}
                      <button
                        className="sg-nav-item"
                        onClick={() => handleSelectTab('delete')}
                        style={{
                          ...styles.navItem,
                          ...(activeTab === 'delete' ? styles.navItemActive : {})
                        }}
                      >
                        <span style={styles.navIcon}><IconTrash /></span>
                        <span>Clean & Purge</span>
                      </button>
                    </>
                  )}
                </>
              )}

              {/* Bottom Drawer Actions */}
              <div style={{ marginTop: '16px', paddingTop: '14px', borderTop: '1px solid rgba(255, 255, 255, 0.08)' }}>
                {!isStreamer && (
                  <button
                    type="button"
                    className="sg-ai-drawer-trigger"
                    onClick={() => {
                      setMobileMenuOpen(false)
                      setAiAssistantLoaded(true)
                      setAiAssistantOpen(true)
                    }}
                  >
                    <span>⚡</span>
                    <span>RYMON AI</span>
                  </button>
                )}
                <ThemePopupSwitcher variant="drawer" onOpenChange={setThemeDialogOpen} />
                <button
                  type="button"
                  onClick={() => {
                    setMobileMenuOpen(false)
                    handleLogout()
                  }}
                  style={{
                    ...styles.navItem,
                    background: 'rgba(239, 68, 68, 0.1)',
                    border: '1px solid rgba(239, 68, 68, 0.3)',
                    boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.08)',
                    borderRadius: '10px',
                    color: '#f87171',
                    fontWeight: 700,
                    justifyContent: 'center'
                  }}
                >
                  <span style={styles.navIcon}><IconLogout /></span>
                  <span>Log Out</span>
                </button>
              </div>
            </nav>
          </aside>

          {/* MAIN CONTENT AREA */}
          <main className="sg-content-pane" style={styles.contentPane}>
            {/* 1. OVERVIEW DASHBOARD */}
            {activeTab === 'overview' && (
              <div key="overview" className="sg-view-container" style={styles.viewContainer}>
                <div className="sg-banner-row" style={styles.bannerRow}>
                  <div>
                    <h2 style={styles.pageTitle}>Overview</h2>
                  </div>
                  <div style={styles.badgeCluster}>
                    <span className="sg-live-beacon" style={styles.greenPulseBadge}>● LIVE CORE</span>
                  </div>
                </div>

                {/* Executive Hardware Operations Strip */}
                <div className="sg-hud-hero-card sg-beam-card sg-3d-card sg-spotlight-card" data-tilt-max="1.8">
                  <div className="sg-3d-lift" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '16px' }}>
                    <div style={{ minWidth: 0, flex: '1 1 280px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '4px', flexWrap: 'wrap' }}>
                        <span className="sg-serif-kicker">
                          {currentUser?.role === 'owner' ? 'Executive Command' : 'Reseller Operations'}
                        </span>
                        <span style={{ color: '#334155' }}>·</span>
                        <span className="sg-mono-num" style={{ fontSize: '11px', fontWeight: 600, color: '#94a3b8' }}>
                          @{currentUser?.username || 'operator'}
                        </span>
                      </div>
                      <h3 className="sg-gradient-title" style={{ margin: '0 0 6px', fontSize: '22px', fontWeight: 800, letterSpacing: '-0.025em' }}>
                        License Fleet Overview
                      </h3>
                      <div style={{ fontSize: '12px', color: '#94a3b8', display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap', fontVariantNumeric: 'tabular-nums' }}>
                        <span><strong style={{ color: '#10b981' }}>{stats.playingNow}</strong> Playing</span>
                        <span style={{ color: '#334155' }}>•</span>
                        <span><strong style={{ color: '#e2e8f0' }}>{stats.active}</strong> Active</span>
                        <span style={{ color: '#334155' }}>•</span>
                        <span><strong style={{ color: '#e2e8f0' }}>{stats.unused}</strong> Unused Stock</span>
                      </div>
                      {/* Crisp Capacity Meter */}
                      {(() => {
                        const fleetActivePercent =
                          stats.total > 0 ? Math.min(100, Math.round((stats.active / stats.total) * 100)) : 0
                        return (
                          <div style={{ marginTop: '12px', maxWidth: '360px' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '10.5px', fontWeight: 600, color: '#64748b', marginBottom: '5px', fontVariantNumeric: 'tabular-nums' }}>
                              <span>FLEET UTILIZATION</span>
                              <span style={{ color: '#cbd5e1' }}>
                                {fleetActivePercent}% ACTIVE
                              </span>
                            </div>
                            <div style={{ height: '4px', width: '100%', borderRadius: '999px', background: 'rgba(255, 255, 255, 0.07)', overflow: 'hidden' }}>
                              <div
                                style={{
                                  height: '100%',
                                  width: `${fleetActivePercent}%`,
                                  background: 'linear-gradient(90deg, var(--accent-secondary) 0%, var(--accent-core) 60%, var(--accent-bright) 100%)',
                                  boxShadow: '0 0 12px var(--accent-glow)',
                                  borderRadius: '999px',
                                  transition: 'width 0.55s cubic-bezier(0.22, 1, 0.36, 1)'
                                }}
                              />
                            </div>
                          </div>
                        )
                      })()}
                    </div>

                    <div className="sg-hero-cta-row sg-3d-lift-deep" style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                      <button
                        type="button"
                        onClick={() => handleSelectTab('generate')}
                        className="sg-cta-glow"
                        style={{
                          padding: '10px 18px',
                          minHeight: '42px',
                          borderRadius: '9px',
                          background: 'linear-gradient(135deg, var(--accent-bright) 0%, var(--accent-core) 100%)',
                          color: 'var(--btn-ink)',
                          fontWeight: 800,
                          fontSize: '12px',
                          border: '1px solid var(--accent-rim)',
                          cursor: 'pointer',
                          boxShadow: '0 8px 24px -6px var(--accent-glow)'
                        }}
                      >
                        + Mint New Key
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setKeyStatusFilter('ALL')
                          setKeyCreatorFilter('ALL')
                          setKeyGameFilter(ALL_GAMES_FILTER)
                          setSearchKeyQuery('')
                          handleSelectTab('keys')
                        }}
                        style={{
                          padding: '10px 16px',
                          minHeight: '42px',
                          borderRadius: '9px',
                          background: 'rgba(255, 255, 255, 0.05)',
                          border: '1px solid rgba(255, 255, 255, 0.12)',
                          color: '#e2e8f0',
                          fontWeight: 600,
                          fontSize: '12px',
                          cursor: 'pointer'
                        }}
                      >
                        View Keys ({stats.total})
                      </button>
                    </div>
                  </div>
                </div>

                {/* Metric Counters (Clickable to filter License Keys) */}
                <div className="sg-stat-grid" style={styles.statGrid}>
                  <div
                    className="sg-stat-card sg-3d-card sg-spotlight-card"
                    data-tilt-max="3.2"
                    onClick={() => {
                      setKeyStatusFilter('PLAYING')
                      handleSelectTab('keys')
                    }}
                    style={{
                      ...styles.statCard,
                      cursor: 'pointer',
                      borderColor: 'rgba(16, 185, 129, 0.25)'
                    }}
                    title="View keys currently playing in-game"
                  >
                    <div className="sg-3d-lift" style={{ ...styles.statIconFrame, color: '#10b981' }}><IconGamepad /></div>
                    <div className="sg-3d-lift" style={{ minWidth: 0, overflow: 'hidden' }}>
                      <div style={{ ...styles.statNum, color: '#10b981' }}><AnimatedCounter value={stats.playingNow} /></div>
                      <div style={{ ...styles.statLabel, color: '#86efac' }}>Playing Now</div>
                    </div>
                  </div>
                  <div
                    className="sg-stat-card sg-3d-card sg-spotlight-card"
                    data-tilt-max="3.2"
                    onClick={() => {
                      setKeyStatusFilter('ALL')
                      handleSelectTab('keys')
                    }}
                    style={{ ...styles.statCard, cursor: 'pointer' }}
                    title="View all keys"
                  >
                    <div className="sg-3d-lift" style={styles.statIconFrame}><IconKey /></div>
                    <div className="sg-3d-lift" style={{ minWidth: 0, overflow: 'hidden' }}>
                      <div style={styles.statNum}><AnimatedCounter value={stats.total} /></div>
                      <div style={styles.statLabel}>Total Keys</div>
                    </div>
                  </div>
                  <div
                    className="sg-stat-card sg-3d-card sg-spotlight-card"
                    data-tilt-max="3.2"
                    onClick={() => {
                      setKeyStatusFilter('ACTIVE')
                      handleSelectTab('keys')
                    }}
                    style={{ ...styles.statCard, cursor: 'pointer' }}
                    title="View active keys"
                  >
                    <div className="sg-3d-lift" style={{ ...styles.statIconFrame, color: '#93c5fd' }}><IconCheck /></div>
                    <div className="sg-3d-lift" style={{ minWidth: 0, overflow: 'hidden' }}>
                      <div style={{ ...styles.statNum, color: '#e2e8f0' }}><AnimatedCounter value={stats.active} /></div>
                      <div style={styles.statLabel}>Active Keys</div>
                    </div>
                  </div>
                  <div
                    className="sg-stat-card sg-3d-card sg-spotlight-card"
                    data-tilt-max="3.2"
                    onClick={() => {
                      setKeyStatusFilter('WAITING')
                      handleSelectTab('keys')
                    }}
                    style={{
                      ...styles.statCard,
                      cursor: 'pointer',
                      borderColor: 'rgba(245, 158, 11, 0.25)'
                    }}
                    title="View unused keys"
                  >
                    <div className="sg-3d-lift" style={{ ...styles.statIconFrame, color: '#f59e0b' }}><IconAlert /></div>
                    <div className="sg-3d-lift" style={{ minWidth: 0, overflow: 'hidden' }}>
                      <div style={{ ...styles.statNum, color: '#fbbf24' }}><AnimatedCounter value={stats.unused} /></div>
                      <div style={styles.statLabel}>Unused Keys</div>
                    </div>
                  </div>
                  <div
                    className="sg-stat-card sg-3d-card sg-spotlight-card"
                    data-tilt-max="3.2"
                    onClick={() => {
                      setKeyStatusFilter('PAUSED')
                      handleSelectTab('keys')
                    }}
                    style={{ ...styles.statCard, cursor: 'pointer' }}
                    title="View paused keys"
                  >
                    <div className="sg-3d-lift" style={{ ...styles.statIconFrame, color: '#f59e0b' }}><IconPause /></div>
                    <div className="sg-3d-lift" style={{ minWidth: 0, overflow: 'hidden' }}>
                      <div style={{ ...styles.statNum, color: '#fbbf24' }}><AnimatedCounter value={stats.paused} /></div>
                      <div style={styles.statLabel}>Paused Keys</div>
                    </div>
                  </div>
                  <div
                    className="sg-stat-card sg-3d-card sg-spotlight-card"
                    data-tilt-max="3.2"
                    onClick={() => {
                      setKeyStatusFilter('EXPIRED')
                      handleSelectTab('keys')
                    }}
                    style={{
                      ...styles.statCard,
                      cursor: 'pointer',
                      borderColor: 'rgba(239, 68, 68, 0.25)'
                    }}
                    title="View expired keys"
                  >
                    <div className="sg-3d-lift" style={{ ...styles.statIconFrame, color: '#f87171' }}><IconTrash /></div>
                    <div className="sg-3d-lift" style={{ minWidth: 0, overflow: 'hidden' }}>
                      <div style={{ ...styles.statNum, color: '#f87171' }}><AnimatedCounter value={stats.expired} /></div>
                      <div style={{ ...styles.statLabel, color: '#fca5a5' }}>Expired Keys</div>
                    </div>
                  </div>
                </div>

                {/* Live Player Status Bar (Playing Now vs Not Playing Breakdown) */}
                <div
                  className="sg-player-status-bar sg-spotlight-card"
                  style={{
                    backgroundColor: 'var(--glass-bg)',
                    border: '1px solid rgba(255, 255, 255, 0.1)',
                    borderTop: '1px solid rgba(255, 255, 255, 0.22)',
                    boxShadow: '0 8px 24px -10px rgba(0, 0, 0, 0.55), inset 0 1px 0 rgba(255, 255, 255, 0.08)',
                    borderRadius: '14px',
                    padding: '12px 14px',
                    marginBottom: '16px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: '12px'
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <div
                      style={{
                        padding: '6px 10px',
                        borderRadius: '6px',
                        background: 'rgba(16, 185, 129, 0.12)',
                        border: '1px solid rgba(16, 185, 129, 0.25)',
                        color: '#10b981',
                        fontWeight: 700,
                        fontSize: '11px',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px'
                      }}
                    >
                      <span style={{ width: '6px', height: '6px', borderRadius: '50%', backgroundColor: '#10b981' }} />
                      <span>PLAYING: {stats.playingNow}</span>
                    </div>
                    <div
                      style={{
                        padding: '6px 10px',
                        borderRadius: '6px',
                        background: 'rgba(255, 255, 255, 0.04)',
                        border: '1px solid rgba(255, 255, 255, 0.08)',
                        color: '#94a3b8',
                        fontWeight: 600,
                        fontSize: '11px',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px'
                      }}
                    >
                      <span style={{ width: '6px', height: '6px', borderRadius: '50%', backgroundColor: '#64748b' }} />
                      <span>OFFLINE: {stats.notPlaying}</span>
                    </div>
                  </div>

                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                    {keysList
                      .filter((k) => isLicenseActivelyPlaying(k, onlineKeySet))
                      .slice(0, 4)
                      .map((k) => (
                        <button
                          key={k.license_key}
                          onClick={() => {
                            if (handleSelectRemoteKey(k.license_key)) {
                              handleSelectTab('license')
                            }
                          }}
                          style={{
                            padding: '5px 8px',
                            borderRadius: '6px',
                            background: 'rgba(139, 92, 246, 0.1)',
                            border: '1px solid rgba(139, 92, 246, 0.25)',
                            color: '#c084fc',
                            fontSize: '11px',
                            fontWeight: 600,
                            cursor: 'pointer',
                            touchAction: 'manipulation',
                            fontFamily: 'monospace'
                          }}
                          title={`Seller: @${k.creator_username}`}
                        >
                          {k.license_key.length > 14 ? `${k.license_key.slice(0, 12)}…` : k.license_key}
                        </button>
                      ))}
                  </div>
                </div>

                {/* Quick Shortcuts & Recent Activities */}
                <div className="sg-dual-grid" style={styles.dualGrid}>
                  <div className="sg-card-box sg-spotlight-card" style={styles.cardBox}>
                    <div style={styles.cardHeader}>
                      <h4 style={{ margin: 0, fontSize: '13px', fontWeight: 700, color: '#f8fafc' }}>Quick Actions</h4>
                    </div>
                    <div className="sg-quick-grid" style={styles.quickGrid}>
                      <button
                        onClick={() => handleSelectTab('keys')}
                        style={styles.quickActionCard}
                      >
                        <div style={styles.quickActionIcon}><IconKey /></div>
                        <div style={styles.quickActionTitle}>Manage Licenses</div>
                      </button>
                      <button
                        onClick={() => handleSelectTab('generate')}
                        style={styles.quickActionCard}
                      >
                        <div style={styles.quickActionIcon}><IconPlus /></div>
                        <div style={styles.quickActionTitle}>Generate License</div>
                      </button>
                      <button
                        onClick={() =>
                          handleCopyMultipleKeys(
                            keysList.filter((k) => k.status === 'WAITING').map((k) => k.license_key),
                            'UNUSED'
                          )
                        }
                        style={{ ...styles.quickActionCard, borderColor: 'rgba(245, 158, 11, 0.3)' }}
                      >
                        <div style={{ ...styles.quickActionIcon, color: '#f59e0b' }}><IconCopy /></div>
                        <div style={{ ...styles.quickActionTitle, color: '#f59e0b' }}>
                          Copy Unused ({stats.unused})
                        </div>
                      </button>
                      <button
                        onClick={() => handleQuickBulkDelete('expired')}
                        style={{ ...styles.quickActionCard, borderColor: 'rgba(239, 68, 68, 0.3)' }}
                      >
                        <div style={{ ...styles.quickActionIcon, color: '#ef4444' }}><IconTrash /></div>
                        <div style={{ ...styles.quickActionTitle, color: '#ef4444' }}>
                          Purge Expired ({stats.expired})
                        </div>
                      </button>
                      {(isOwner || isAdmin) && (
                      <button
                        onClick={() => handleBulkResetAllHwid()}
                        style={{ ...styles.quickActionCard, borderColor: 'var(--accent-rim)' }}
                      >
                        <div style={{ ...styles.quickActionIcon, color: 'var(--accent-bright)' }}><IconRefresh /></div>
                        <div style={{ ...styles.quickActionTitle, color: 'var(--accent-bright)' }}>Reset All HWID</div>
                      </button>
                      )}
                      <button
                        onClick={() => handleSelectTab('keys')}
                        style={styles.quickActionCard}
                      >
                        <div style={styles.quickActionIcon}><IconKey /></div>
                        <div style={styles.quickActionTitle}>All Keys</div>
                      </button>
                      <button
                        onClick={() => handleBulkPauseAllKeys(true)}
                        disabled={isBulkPausing}
                        style={{
                          ...styles.quickActionCard,
                          borderColor: 'rgba(245, 158, 11, 0.3)',
                          opacity: isBulkPausing ? 0.6 : 1,
                          cursor: isBulkPausing ? 'not-allowed' : 'pointer'
                        }}
                      >
                        <div style={{ ...styles.quickActionIcon, color: '#f59e0b' }}>
                          <IconPause />
                        </div>
                        <div style={{ ...styles.quickActionTitle, color: '#f59e0b' }}>
                          {isBulkPausing ? 'Pausing...' : 'Pause All Keys'}
                        </div>
                      </button>
                      <button
                        onClick={() => handleBulkPauseAllKeys(false)}
                        disabled={isBulkPausing}
                        style={{
                          ...styles.quickActionCard,
                          borderColor: 'rgba(16, 185, 129, 0.3)',
                          opacity: isBulkPausing ? 0.6 : 1,
                          cursor: isBulkPausing ? 'not-allowed' : 'pointer'
                        }}
                      >
                        <div style={{ ...styles.quickActionIcon, color: '#10b981' }}>
                          <IconPlay />
                        </div>
                        <div style={{ ...styles.quickActionTitle, color: '#10b981' }}>
                          {isBulkPausing ? 'Resuming...' : 'Resume All Keys'}
                        </div>
                      </button>
                    </div>
                  </div>

                  <div className="sg-card-box sg-spotlight-card" style={styles.cardBox}>
                    <div style={styles.cardHeader}>
                      <h4 style={{ margin: 0, fontSize: '13px', fontWeight: 700, color: '#f8fafc' }}>Recent Activity</h4>
                      <span style={{ fontSize: '10px', color: '#64748b', fontWeight: 600 }}>AUDIT</span>
                    </div>
                    <div style={styles.activityFeed}>
                      {activities.length === 0 ? (
                        <div style={{ textAlign: 'center', padding: '24px 12px', color: '#64748b', fontSize: '12px' }}>
                          No recent activity recorded for your account.
                        </div>
                      ) : (
                        activities.slice(0, 5).map((act) => (
                          <div key={act.id} style={styles.activityRow}>
                            <div style={styles.activityIcon}><IconCheck /></div>
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <div style={styles.activityTitle}>{act.title}</div>
                              <div style={styles.activityDetails}>{act.details}</div>
                            </div>
                            <div style={styles.activityTime}>
                              {new Date(act.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* 2. TOP UP / TRANSFER USER BALANCE */}
            {activeTab === 'add-balance' && (isOwner || isAdmin) && (
              <div className="sg-view-container" style={styles.viewContainer}>
                <div className="sg-banner-row" style={styles.bannerRow}>
                  <div>
                    <h2 style={styles.pageTitle}>
                      {isOwner ? 'Top Up Balance' : 'Transfer Balance'}
                    </h2>
                  </div>
                </div>

                {(isOwner || isAdmin) && (
                  <div style={styles.centerCardWrapper}>
                    <div className="sg-management-card" style={styles.managementCard}>
                      <div style={{ ...styles.cardHeader, marginBottom: '4px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                          <div style={{ ...styles.actionIconCircle, background: 'rgba(5,223,114,0.12)', color: '#05df72' }}>
                            <IconWallet size={17} color="#05df72" />
                          </div>
                          <div>
                            <h3 style={{ margin: 0, fontSize: '15px', fontWeight: 700, color: '#f8fafc' }}>
                              {isOwner ? 'Adjust Wallet Balance' : 'Reseller Wallet Transfer'}
                            </h3>
                            <div style={{ fontSize: '11.5px', color: '#8b9bb0', marginTop: '2px' }}>
                              {isOwner ? 'Set or add credits directly.' : 'Deducts from your wallet balance.'}
                            </div>
                          </div>
                        </div>
                      </div>

                    <form onSubmit={handleTopUpSubmit} style={{ marginTop: '20px' }}>
                      <div className="sg-form-grid-2col" style={styles.formGrid2Col}>
                        <div style={styles.formGroup}>
                          <label style={styles.formLabel}>
                            {isOwner ? 'Account' : 'Reseller'}
                          </label>
                          <RymonSelect
                            value={topUpTargetUser}
                            onChange={(e) => setTopUpTargetUser(e.target.value)}
                            style={styles.selectInput}
                            sheetTitle="Select Account"
                            required
                          >
                            <option value="">Choose account</option>
                            {usersList
                              .filter((u) =>
                                isOwner
                                  ? u.role !== 'owner'
                                  : u.role === 'reseller' &&
                                    (u.username || '').toLowerCase() !== (currentUser?.username || '').toLowerCase()
                              )
                              .map((u) => (
                                <option key={u.id} value={u.username}>
                                  @{u.username} ({String(u.role || 'user').toUpperCase()} • ₹{Number(u.balance || 0).toLocaleString('en-IN')})
                                </option>
                              ))}
                          </RymonSelect>
                        </div>

                        <div style={styles.formGroup}>
                          <label style={styles.formLabel}>
                            {isOwner && topUpMode === 'set' ? 'New Balance (₹)' : 'Amount (₹)'}
                          </label>
                          <input
                            type="number"
                            min={isOwner && topUpMode === 'set' ? "0" : "1"}
                            step="1"
                            value={topUpAmount}
                            onChange={(e) => setTopUpAmount(e.target.value === '' ? '' : Number(e.target.value))}
                            placeholder={isOwner && topUpMode === 'set' ? '500' : 'Amount'}
                            style={styles.keyInput}
                            required
                          />
                        </div>
                      </div>

                      {isOwner ? (
                        <div style={{ marginTop: '16px', display: 'flex', flexWrap: 'wrap', gap: '18px', alignItems: 'center' }}>
                          <label style={{ fontSize: '12.5px', color: '#94a3b8', display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' }}>
                            <input
                              type="radio"
                              name="topUpMode"
                              checked={topUpMode === 'set'}
                              onChange={() => setTopUpMode('set')}
                              style={{ accentColor: 'var(--accent-core)' }}
                            />
                            <span style={{ fontWeight: topUpMode === 'set' ? 600 : 400, color: topUpMode === 'set' ? 'var(--accent-bright)' : '#94a3b8' }}>
                              Set exact balance
                            </span>
                          </label>
                          <label style={{ fontSize: '12.5px', color: '#94a3b8', display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' }}>
                            <input
                              type="radio"
                              name="topUpMode"
                              checked={topUpMode === 'add'}
                              onChange={() => setTopUpMode('add')}
                              style={{ accentColor: '#10b981' }}
                            />
                            <span style={{ fontWeight: topUpMode === 'add' ? 600 : 400, color: topUpMode === 'add' ? '#05df72' : '#94a3b8' }}>
                              Add to balance
                            </span>
                          </label>
                        </div>
                      ) : (
                        <div className="sg-invoice-bar" style={{ ...styles.invoiceSummaryBox, marginTop: '18px' }}>
                          <div>
                            <div style={{ fontSize: '11.5px', color: '#8b9bb0' }}>Your Balance</div>
                            <div className="sg-mono-num" style={{ fontSize: '16px', fontWeight: 700, color: 'var(--accent-bright)' }}>
                              ₹{walletBalance.toLocaleString('en-IN')}
                            </div>
                          </div>
                          <div style={{ textAlign: 'right' }}>
                            <div style={{ fontSize: '11.5px', color: '#8b9bb0' }}>After Transfer</div>
                            <div
                              className="sg-mono-num"
                              style={{
                                fontSize: '16px',
                                fontWeight: 700,
                                color:
                                  walletBalance >= (Number(topUpAmount) || 0) ? '#05df72' : '#ef4444'
                              }}
                            >
                              ₹{Math.max(0, walletBalance - (Number(topUpAmount) || 0)).toLocaleString('en-IN')}
                            </div>
                          </div>
                        </div>
                      )}

                      <div style={{ marginTop: '24px', display: 'flex', justifyContent: 'flex-end' }}>
                        <button
                          type="submit"
                          disabled={topUpLoading}
                          className="sg-cta-glow"
                          style={{
                            ...styles.submitBtn,
                            width: 'auto',
                            minWidth: '180px',
                            background: 'linear-gradient(135deg, var(--accent-bright) 0%, var(--accent-core) 100%)',
                            color: 'var(--btn-ink)',
                            fontWeight: 700
                          }}
                        >
                          {topUpLoading
                            ? 'Saving...'
                            : isOwner
                            ? (topUpMode === 'set' ? 'Save Balance' : 'Credit Balance')
                            : 'Transfer Balance'}
                        </button>
                      </div>
                    </form>
                  </div>
                </div>
                )}
              </div>
            )}

            {/* 3. GENERATE KEY */}
            {activeTab === 'generate' && (
              <div className="sg-view-container" style={styles.viewContainer}>
                <div className="sg-banner-row" style={styles.bannerRow}>
                  <div>
                    <h2 style={styles.pageTitle}>Generate Keys</h2>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                    {hasCustomPricingForCurrentUser && (
                      <span
                        style={{
                          padding: '5px 10px',
                          borderRadius: '999px',
                          background: 'var(--accent-soft)',
                          border: '1px solid var(--accent-rim)',
                          color: 'var(--accent-bright)',
                          fontSize: '11px',
                          fontWeight: 600
                        }}
                      >
                        Partner Rates
                      </span>
                    )}
                    <div className="sg-balance-pill" style={styles.balancePill}>
                      <span style={{ color: '#8b9bb0' }}>Balance</span>
                      <strong className="sg-mono-num" style={{ color: 'var(--accent-bright)', marginLeft: '6px' }}>
                        {isOwner ? 'Unlimited' : `₹${walletBalance.toLocaleString('en-IN')}`}
                      </strong>
                    </div>
                  </div>
                </div>

                <div style={styles.centerCardWrapper}>
                  <div className="sg-management-card" style={styles.managementCard}>
                    <form onSubmit={handleGenerateKey}>
                      {!currentUserLimits.canGenerateKeys && (
                        <div style={{ ...styles.errorBox, marginBottom: '16px' }}>
                          <strong>Generation paused.</strong> Contact the owner to re-enable key creation.
                        </div>
                      )}
                      {currentUserLimits.canGenerateKeys && permittedGenApps.length === 0 && !isCustomAppMode && (
                        <div style={{ ...styles.errorBox, marginBottom: '16px' }}>
                          <strong>No apps assigned.</strong> Ask @debajoyti to grant app access.
                        </div>
                      )}
                      <div className="sg-form-grid-2col" style={styles.formGrid2Col}>
                        <div style={styles.formGroup}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
                            <label style={{ ...styles.formLabel, marginBottom: 0 }}>Application</label>
                            {isRootOwner && !isCustomAppMode && !isCanonicalPrimaryApp(genGame) && registeredApps.some((a) => (a?.name || '').toLowerCase() === genGame.toLowerCase()) && (
                              <button
                                type="button"
                                onClick={async () => {
                                  const targetApp = registeredApps.find((a) => (a?.name || '').toLowerCase() === genGame.toLowerCase())
                                  if (targetApp) {
                                    await handleDeleteApp(targetApp)
                                  } else if (window.confirm(`Are you sure you want to remove "${genGame}" from registered games/apps?`)) {
                                    const deletingNameLower = genGame.trim().toLowerCase()
                                    const opScope = getCurrentSessionScopeId()
                                    try {
                                      const { apps: updated, commitVersion } = await deleteRegisteredAppWithResult(genGame, opScope)
                                      commitRegisteredAppsFromWrite(updated, commitVersion, opScope)
                                      if (!isRegistrySessionActive(opScope)) return
                                      if (genGameRef.current.trim().toLowerCase() === deletingNameLower) {
                                        const nextFirst = getPermittedAppsForUser(currentUserRef.current, updated, securityPolicy)[0]?.name || ''
                                        setGenGame((prev) => (prev.trim().toLowerCase() === deletingNameLower ? nextFirst : prev))
                                        try {
                                          if (nextFirst) {
                                            localStorage.setItem('rymon_selected_gen_game', nextFirst)
                                          } else {
                                            localStorage.removeItem('rymon_selected_gen_game')
                                          }
                                        } catch {}
                                      }
                                      showToast(`Removed "${genGame}"`)
                                    } catch (err: unknown) {
                                      if (isRegistrySessionActive(opScope)) {
                                        showToast(`❌ ${err instanceof Error ? err.message : 'Failed to remove app'}`)
                                      }
                                    }
                                  }
                                }}
                                style={{
                                  background: 'rgba(239, 68, 68, 0.15)',
                                  border: '1px solid rgba(239, 68, 68, 0.4)',
                                  color: '#ef4444',
                                  fontSize: '11px',
                                  fontWeight: 700,
                                  padding: '2px 8px',
                                  borderRadius: '6px',
                                  cursor: 'pointer',
                                  display: 'flex',
                                  alignItems: 'center',
                                  gap: '4px'
                                }}
                                title="Owner Action: Delete this custom game"
                              >
                                🗑️ Remove &quot;{genGame}&quot;
                              </button>
                            )}
                          </div>

                          <RymonSelect
                            value={isCustomAppMode ? '__CUSTOM__' : genGame}
                            onChange={(e) => {
                              const val = e.target.value
                              if (val === '__CUSTOM__') {
                                if (!isRootOwner) {
                                  showToast('Only Root Owner (@debajoyti) can register new applications.')
                                  return
                                }
                                setIsCustomAppMode(true)
                              } else {
                                setIsCustomAppMode(false)
                                setGenGame(val)
                                localStorage.setItem('rymon_selected_gen_game', val)
                              }
                            }}
                            style={styles.selectInput}
                            sheetTitle="Select Application"
                            disabled={permittedGenApps.length === 0 && !isRootOwner}
                          >
                            {permittedGenApps.length === 0 ? (
                              <option value="">No Apps Assigned</option>
                            ) : (
                              permittedGenApps.map((app) => (
                                <option key={app.id || app.name} value={app.name}>
                                  {app.name}{isCanonicalPrimaryApp(app.name) ? ' (Primary)' : ''}
                                </option>
                              ))
                            )}
                            {isRootOwner && (
                              <option value="__CUSTOM__">Add New App</option>
                            )}
                          </RymonSelect>

                          {/* Custom App Name Input on Click (Root Owner Only) */}
                          {isCustomAppMode && isRootOwner && (
                            <div style={{ marginTop: '10px', padding: '12px', background: 'rgba(5, 223, 114, 0.06)', borderRadius: '12px', border: '1px solid rgba(5, 223, 114, 0.28)' }}>
                              <label style={{ ...styles.formLabel, color: '#05df72', marginBottom: '6px', display: 'block' }}>
                                New App Name
                              </label>
                              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                                <input
                                  type="text"
                                  value={customAppNameInput}
                                  onChange={(e) => setCustomAppNameInput(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      e.preventDefault()
                                      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
                                      handleSaveCustomTargetApp()
                                    }
                                  }}
                                  placeholder="e.g. Tool X"
                                  style={{ ...styles.keyInput, flex: 1, minWidth: '180px', borderColor: 'rgba(5, 223, 114, 0.45)', padding: '8px 12px', fontSize: '13px' }}
                                  autoFocus
                                />
                                <button
                                  type="button"
                                  onClick={handleSaveCustomTargetApp}
                                  style={{
                                    background: '#05df72',
                                    color: '#03140b',
                                    border: 'none',
                                    borderRadius: '8px',
                                    padding: '0 14px',
                                    fontWeight: 700,
                                    fontSize: '12px',
                                    cursor: 'pointer',
                                    whiteSpace: 'nowrap'
                                  }}
                                  title="Save and select this application"
                                >
                                  Save
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setIsCustomAppMode(false)
                                    setCustomAppNameInput('')
                                    const fallbackApp = permittedGenApps[0]?.name || ''
                                    setGenGame(localStorage.getItem('rymon_selected_gen_game') || fallbackApp)
                                  }}
                                  style={{ ...styles.chipBtn, fontSize: '11px', padding: '0 12px', whiteSpace: 'nowrap' }}
                                >
                                  Cancel
                                </button>
                              </div>
                            </div>
                          )}

                          {(() => {
                            const activeAppName = isCustomAppMode ? (customAppNameInput.trim() || 'Custom App') : genGame
                            const matchedAppRec = registeredApps.find(
                              (a) =>
                                String(a?.name || '').trim().toLowerCase() === activeAppName.toLowerCase() ||
                                String(a?.id || '').trim().toLowerCase() === activeAppName.toLowerCase()
                            )
                            const verInfo = resolveEffectiveAppVersionPolicy(matchedAppRec, committedSecurityPolicy)
                            const dlUrl = String(matchedAppRec?.download_url || '').trim()
                            const modeText = verInfo.versionMode === 'optional' ? 'Optional' : verInfo.versionMode === 'minimum' ? `Min v${verInfo.minVersion}` : 'Strict'
                            return (
                              <div style={{ marginTop: '8px', display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                <span style={{ fontSize: '10.5px', fontFamily: 'var(--mono-font)', color: 'var(--accent-bright)', background: 'var(--accent-soft)', border: '1px solid var(--accent-rim)', borderRadius: '999px', padding: '2px 8px', fontWeight: 600 }}>
                                  v{verInfo.version}
                                </span>
                                <span style={{ fontSize: '10.5px', color: '#94a3b8', background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '999px', padding: '2px 8px', fontWeight: 600 }}>
                                  {modeText}
                                </span>
                                <span style={{ fontSize: '10.5px', color: '#64748b', background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.07)', borderRadius: '999px', padding: '2px 8px' }}>
                                  Isolated
                                </span>
                                {dlUrl && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      void copyWithFeedback(dlUrl, `Copied ${activeAppName} build link`)
                                    }}
                                    style={{ ...styles.chipBtn, minHeight: '24px', padding: '2px 9px', fontSize: '10.5px', color: '#05df72', borderColor: 'rgba(5, 223, 114, 0.3)', borderRadius: '999px' }}
                                  >
                                    Copy Link
                                  </button>
                                )}
                              </div>
                            )
                          })()}
                        </div>

                        <div style={styles.formGroup}>
                          <label style={styles.formLabel}>Duration</label>
                          <RymonSelect
                            value={genDuration}
                            onChange={(e) => setGenDuration(e.target.value)}
                            style={styles.selectInput}
                            sheetTitle="Duration"
                          >
                            {currentUserLimits.allowTrialKeys && (
                              <option value="2 Hours">2 Hours (₹{effectiveUserPrices['2 Hours'] ?? 20})</option>
                            )}
                            <option value="1 Day">1 Day (₹{effectiveUserPrices['1 Day'] ?? 35})</option>
                            <option value="3 Days">3 Days (₹{effectiveUserPrices['3 Days'] ?? 50})</option>
                            <option value="7 Days">7 Days (₹{effectiveUserPrices['7 Days'] ?? 100})</option>
                            <option value="15 Days">15 Days (₹{effectiveUserPrices['15 Days'] ?? 180})</option>
                            <option value="30 Days">30 Days (₹{effectiveUserPrices['30 Days'] ?? 350})</option>
                          </RymonSelect>
                        </div>
                      </div>

                      <div className="sg-form-grid-2col" style={{ ...styles.formGrid2Col, marginTop: '16px' }}>
                        <div style={styles.formGroup}>
                          <label style={styles.formLabel}>
                            Quantity · Max {currentUserLimits.maxBulk}
                          </label>
                          <RymonSelect
                            value={Math.min(genQuantity, currentUserLimits.maxBulk)}
                            onChange={(e) => setGenQuantity(Math.min(currentUserLimits.maxBulk, Math.max(1, parseInt(e.target.value) || 1)))}
                            style={styles.selectInput}
                            sheetTitle="Quantity"
                          >
                            {[1, 5, 10, 20, 50]
                              .filter((q) => q <= currentUserLimits.maxBulk || q === 1)
                              .map((q) => (
                                <option key={q} value={q}>
                                  {q === 1 ? '1 Key' : `${q} Keys`}
                                </option>
                              ))}
                          </RymonSelect>
                        </div>

                        <div style={styles.formGroup}>
                          <label style={styles.formLabel}>
                            Max Devices · Limit {currentUserLimits.maxDevices}
                          </label>
                          <input
                            type="number"
                            min="1"
                            max={currentUserLimits.maxDevices}
                            value={Math.min(genDevicesMax, currentUserLimits.maxDevices)}
                            onChange={(e) => setGenDevicesMax(Math.min(currentUserLimits.maxDevices, Math.max(1, parseInt(e.target.value) || 1)))}
                            style={styles.keyInput}
                          />
                        </div>
                      </div>

                      <div style={{ ...styles.formGroup, marginTop: '16px' }}>
                        <label style={styles.formLabel}>Prefix</label>
                        <input
                          type="text"
                          value={genCustomPrefix}
                          onChange={(e) => setGenCustomPrefix(e.target.value)}
                          placeholder="RYMON"
                          style={styles.keyInput}
                        />
                      </div>

                      {/* Cost Summary Box */}
                      <div className="sg-invoice-bar" style={{ ...styles.invoiceSummaryBox, marginTop: '20px' }}>
                        <div>
                          <div style={{ fontSize: '11.5px', color: '#8b9bb0' }}>
                            Total · {genQuantity}×{genDevicesMax} dev
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '2px' }}>
                            <span style={{ fontSize: '20px', fontWeight: 700, color: 'var(--accent-bright)', fontFamily: 'var(--mono-font)', fontVariantNumeric: 'tabular-nums' }}>
                              {isOwner ? '₹0' : `₹${projectedInvoice.toLocaleString('en-IN')}`}
                            </span>
                            {isOwner && (
                              <span style={{ fontSize: '10px', fontWeight: 700, color: '#05df72', background: 'rgba(5, 223, 114, 0.12)', border: '1px solid rgba(5, 223, 114, 0.28)', borderRadius: '999px', padding: '2px 7px', letterSpacing: '0.04em' }}>
                                FREE
                              </span>
                            )}
                          </div>
                          {/* Customer retail price hint — private to reseller/admin */}
                          {!isOwner && currentUser?.role !== 'user' && projectedInvoice > 0 && (
                            <div style={{ marginTop: '3px', fontSize: '11px', color: '#8b9bb0', fontFamily: 'var(--mono-font)', fontVariantNumeric: 'tabular-nums' }}>
                              Suggested: <span style={{ color: 'var(--accent-bright)' }}>₹{Math.ceil(projectedInvoice * 1.4).toLocaleString('en-IN')}</span>
                            </div>
                          )}
                        </div>
                        <div style={{ textAlign: 'right' }}>
                          <div style={{ fontSize: '11.5px', color: '#8b9bb0' }}>Remaining</div>
                          <div
                            style={{
                              fontSize: '16px',
                              fontWeight: 600,
                              fontFamily: 'var(--mono-font)',
                              fontVariantNumeric: 'tabular-nums',
                              color: isOwner ? '#05df72' : walletBalance >= projectedInvoice ? '#05df72' : '#ef4444'
                            }}
                          >
                            {isOwner ? 'Unlimited (Owner)' : `₹${Math.max(0, walletBalance - projectedInvoice).toLocaleString('en-IN')}`}
                          </div>
                        </div>
                      </div>

                      {genError && <div style={{ ...styles.errorBox, marginTop: '16px' }}>{genError}</div>}

                      <button
                        type="submit"
                        disabled={authLoading || !currentUserLimits.canGenerateKeys || (!isCustomAppMode && permittedGenApps.length === 0)}
                        className="sg-cta-glow"
                        style={{
                          ...styles.submitBtn,
                          marginTop: '24px',
                          opacity: !currentUserLimits.canGenerateKeys || (!isCustomAppMode && permittedGenApps.length === 0) ? 0.5 : 1,
                          cursor: !currentUserLimits.canGenerateKeys || (!isCustomAppMode && permittedGenApps.length === 0) ? 'not-allowed' : 'pointer'
                        }}
                      >
                        {authLoading
                          ? 'GENERATING LICENSE KEYS...'
                          : !currentUserLimits.canGenerateKeys
                          ? '🔒 KEY GENERATION PAUSED'
                          : !isCustomAppMode && permittedGenApps.length === 0
                          ? '🚫 NO APPS ASSIGNED'
                          : `🔑 GENERATE ${genQuantity > 1 ? `${genQuantity} KEYS` : 'LICENSE KEY'} (${genDuration})`}
                      </button>
                    </form>

                    {genCreatedKeysList.length > 0 && (
                      <div style={styles.generatedKeyBox}>
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            flexWrap: 'wrap',
                            gap: '8px',
                            marginBottom: '10px'
                          }}
                        >
                          <div style={{ fontSize: '12px', color: '#05df72', fontWeight: 700 }}>
                            ✓ {genCreatedKeysList.length} KEY{genCreatedKeysList.length > 1 ? 'S' : ''} CREATED (WAITING FOR 1ST LOGIN)
                          </div>
                          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              onClick={() => handleCopyMultipleKeys(genCreatedKeysList, 'GENERATED')}
                              style={{
                                ...styles.copyKeyBtn,
                                background: '#05df72',
                                color: '#07090e',
                                fontWeight: 800,
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '4px'
                              }}
                            >
                              <IconCopy size={13} color="#07090e" /> COPY {genCreatedKeysList.length > 1 ? `ALL (${genCreatedKeysList.length})` : 'KEY'}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDownloadKeysTxt(genCreatedKeysList, `${genDuration}_${genCreatedGame}`)}
                              style={{
                                ...styles.copyKeyBtn,
                                background: 'var(--accent-soft)',
                                border: '1px solid var(--accent-rim)',
                                color: 'var(--accent-bright)',
                                fontWeight: 800,
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '4px'
                              }}
                            >
                              <IconDownload size={13} color="var(--accent-bright)" /> DOWNLOAD .TXT
                            </button>
                            <button
                              type="button"
                              onClick={() => handleCopyAllDeliverySlips(genCreatedKeysList, genDuration, genCreatedGame)}
                              style={{
                                ...styles.copyKeyBtn,
                                background: 'rgba(5, 223, 114, 0.2)',
                                border: '1px solid #05df72',
                                color: '#05df72',
                                fontWeight: 800,
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '4px'
                              }}
                              title="Copy formatted payment & delivery receipt for customer"
                            >
                              <IconReceipt size={13} color="#05df72" /> COPY SLIP{genCreatedKeysList.length > 1 ? `S (${genCreatedKeysList.length})` : ''}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleShareKeysWhatsApp(genCreatedKeysList, `${genDuration} (${genCreatedGame})`)}
                              style={{
                                ...styles.copyKeyBtn,
                                background: 'rgba(34, 197, 94, 0.2)',
                                border: '1px solid #22c55e',
                                color: '#4ade80',
                                fontWeight: 800,
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '4px'
                              }}
                            >
                              <IconShare size={13} color="#4ade80" /> WHATSAPP
                            </button>
                          </div>
                        </div>
                        <div
                          style={{
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '6px',
                            maxHeight: '240px',
                            overflowY: 'auto'
                          }}
                        >
                          {genCreatedKeysList.map((kStr) => (
                            <div key={kStr} className="sg-generated-row" style={styles.generatedKeyRow}>
                              <code style={styles.keyCodeText}>{kStr}</code>
                              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                                <button
                                  type="button"
                                  onClick={() => handleCopyDeliverySlip(kStr, genDuration, genCreatedGame)}
                                  style={{
                                    ...styles.copyKeyBtn,
                                    background: copiedDeliverySlip === kStr ? 'rgba(5, 223, 114, 0.35)' : 'rgba(5, 223, 114, 0.15)',
                                    border: '1px solid #05df72',
                                    color: '#05df72',
                                    fontSize: '11px',
                                    fontWeight: 700,
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '4px'
                                  }}
                                  title="Copy Payment Successful & Key delivery slip for customer"
                                >
                                  <IconReceipt size={12} color="#05df72" /> {copiedDeliverySlip === kStr ? 'SLIP COPIED!' : 'SLIP'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleCopyKey(kStr)}
                                  style={{
                                    ...styles.copyKeyBtn,
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '4px'
                                  }}
                                >
                                  {copiedKey === kStr ? <IconCheck size={12} color="#05df72" /> : <IconCopy size={12} color="#cbd5e1" />}
                                  {copiedKey === kStr ? 'COPIED!' : 'COPY'}
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* 4. LICENSE KEYS TABLE */}
            {activeTab === 'keys' && (
              <div className="sg-view-container" style={styles.viewContainer}>
                <div className="sg-banner-row" style={styles.bannerRow}>
                  <div>
                    <h2 style={styles.pageTitle}>
                      License Keys ({filteredKeys.length})
                    </h2>
                  </div>
                  <div className="sg-keys-filter-controls" style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>

                    {(isOwner || isAdmin) && (
                      <RymonSelect
                        value={keyCreatorFilter}
                        onChange={(e) => setKeyCreatorFilter(e.target.value)}
                        style={{
                          ...styles.selectInput,
                          width: 'auto',
                          padding: '8px 12px',
                          fontSize: '12px'
                        }}
                      >
                        <option value="ALL">All Creators</option>
                        {uniqueKeyCreators.map((creator) => (
                          <option key={creator} value={creator}>
                            @{creator}
                          </option>
                        ))}
                      </RymonSelect>
                    )}
                    <RymonSelect
                      value={keyGameFilter}
                      onChange={(e) => setKeyGameFilter(e.target.value)}
                      style={{
                        ...styles.selectInput,
                        width: 'auto',
                        padding: '8px 12px',
                        fontSize: '12px',
                        color: keyGameFilter === ALL_GAMES_FILTER ? '#94a3b8' : '#fbbf24',
                        borderColor: keyGameFilter === ALL_GAMES_FILTER ? 'rgba(255, 255, 255, 0.1)' : 'rgba(245, 158, 11, 0.45)'
                      }}
                    >
                      <option value={ALL_GAMES_FILTER}>All Games</option>
                      {Array.from(
                        new Set([
                          ...permittedGenApps.map((a) => a.name),
                          ...keysList.map((k) => k?.game || PRIMARY_APP_NAME)
                        ])
                      ).map((g) => (
                          <option key={g} value={encodeGameFilter(g)}>
                            {g}
                          </option>
                        ))}
                    </RymonSelect>
                    <div className="sg-search-box" style={styles.searchBox}>
                      <input
                        type="text"
                        value={searchKeyQuery}
                        onChange={(e) => setSearchKeyQuery(e.target.value)}
                        placeholder="Search key, HWID, game, seller..."
                        style={styles.searchInput}
                      />
                    </div>
                  </div>
                </div>

                {/* Bulk Key Command & Filter Bar */}
                <div
                  className="sg-card-box"
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '10px',
                    marginBottom: '14px',
                    padding: '12px 14px',
                    backgroundColor: 'var(--glass-bg)',
                    border: '1px solid rgba(255, 255, 255, 0.1)',
                    borderTop: '1px solid rgba(255, 255, 255, 0.22)',
                    borderRadius: '14px'
                  }}
                >
                  {/* Row 1: Status Filter Pills with Live Counts */}
                  <div className="sg-filter-scroll-row" style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                    {keyCreatorFilter !== 'ALL' && (isOwner || isAdmin) && (
                      <div style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px',
                        padding: '5px 10px',
                        borderRadius: '7px',
                        background: 'var(--accent-soft)',
                        border: '1px solid var(--accent-rim)',
                        color: 'var(--accent-bright)',
                        fontSize: '11px',
                        fontWeight: 800
                      }}>
                        <span>@{keyCreatorFilter} · {keyToolbarStats.total}</span>
                        <button
                          type="button"
                          onClick={() => setKeyCreatorFilter('ALL')}
                          style={{
                            background: 'transparent',
                            border: 'none',
                            color: '#f8fafc',
                            cursor: 'pointer',
                            padding: '0 2px',
                            fontWeight: 900,
                            fontSize: '12px'
                          }}
                          title="Reset creator filter back to ALL"
                        >
                          ✕
                        </button>
                      </div>
                    )}
                    {(
                      [
                        { id: 'ALL', label: `All (${keyToolbarStats.total})`, color: '#f8fafc' },
                        { id: 'PLAYING', label: `Playing (${keyToolbarStats.playingNow})`, color: '#10b981' },
                        { id: 'ACTIVE', label: `Active (${keyToolbarStats.active})`, color: '#38bdf8' },
                        { id: 'WAITING', label: `Unused (${keyToolbarStats.unused})`, color: '#f59e0b' },
                        { id: 'PAUSED', label: `Paused (${keyToolbarStats.paused})`, color: '#f59e0b' },
                        { id: 'EXPIRED', label: `Expired (${keyToolbarStats.expired})`, color: '#ef4444' },
                        { id: 'BANNED', label: `Banned (${keyToolbarStats.banned})`, color: '#ef4444' }
                      ] as const
                    ).map((st) => (
                      <button
                        key={st.id}
                        onClick={() => setKeyStatusFilter(st.id)}
                        style={{
                          padding: '6px 12px',
                          borderRadius: '6px',
                          fontSize: '11px',
                          fontWeight: 700,
                          cursor: 'pointer',
                          touchAction: 'manipulation',
                          border:
                            keyStatusFilter === st.id
                              ? `1px solid ${st.color}`
                              : '1px solid rgba(255, 255, 255, 0.08)',
                          backgroundColor:
                            keyStatusFilter === st.id
                              ? 'rgba(255, 255, 255, 0.08)'
                              : 'transparent',
                          color: keyStatusFilter === st.id ? st.color : '#94a3b8'
                        }}
                      >
                        {st.label}
                      </button>
                    ))}
                  </div>

                  {/* Row 2: Bulk Operations Toolbar (Automatically scoped to selected creator filter) */}
                  <div
                    className="sg-filter-scroll-row"
                    style={{
                      display: 'flex',
                      gap: '8px',
                      flexWrap: 'nowrap',
                      overflowX: 'auto',
                      paddingTop: '10px',
                      borderTop: '1px solid rgba(30, 41, 59, 0.7)'
                    }}
                  >
                    <button
                      onClick={() =>
                        handleCopyMultipleKeys(
                          keysList
                            .filter((k) => k.status === 'WAITING' && (keyCreatorFilter === 'ALL' || (k.creator_username || '').toLowerCase() === keyCreatorFilter.toLowerCase()))
                            .map((k) => k.license_key),
                          keyCreatorFilter !== 'ALL' ? `UNUSED (@${keyCreatorFilter})` : 'UNUSED'
                        )
                      }
                      style={{
                        padding: '6px 12px',
                        borderRadius: '8px',
                        fontSize: '11px',
                        fontWeight: 800,
                        cursor: 'pointer',
                        backgroundColor: 'rgba(234, 179, 8, 0.15)',
                        border: '1px solid #eab308',
                        color: '#fde047',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '5px'
                      }}
                      title="Copy Unused (Waiting) keys in current scope to clipboard"
                    >
                      <IconCopy size={13} color="#fde047" /> Copy Unused ({keyToolbarStats.unused})
                    </button>
                    <button
                      onClick={() =>
                        handleDownloadKeysTxt(
                          keysList
                            .filter((k) => k.status === 'WAITING' && (keyCreatorFilter === 'ALL' || (k.creator_username || '').toLowerCase() === keyCreatorFilter.toLowerCase()))
                            .map((k) => k.license_key),
                          keyCreatorFilter !== 'ALL' ? `UNUSED_${keyCreatorFilter}` : 'UNUSED'
                        )
                      }
                      style={{
                        padding: '6px 12px',
                        borderRadius: '9px',
                        fontSize: '11px',
                        fontWeight: 700,
                        cursor: 'pointer',
                        backgroundColor: 'var(--accent-soft)',
                        border: '1px solid var(--accent-rim)',
                        color: 'var(--accent-bright)',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '5px'
                      }}
                      title="Download unused keys as .TXT"
                    >
                      <IconDownload size={13} color="var(--accent-bright)" /> Export .TXT
                    </button>
                    <button
                      onClick={() =>
                        handleShareKeysWhatsApp(
                          keysList
                            .filter((k) => k.status === 'WAITING' && (keyCreatorFilter === 'ALL' || (k.creator_username || '').toLowerCase() === keyCreatorFilter.toLowerCase()))
                            .map((k) => k.license_key),
                          keyCreatorFilter !== 'ALL' ? `UNUSED (@${keyCreatorFilter})` : 'UNUSED'
                        )
                      }
                      style={{
                        padding: '6px 12px',
                        borderRadius: '8px',
                        fontSize: '11px',
                        fontWeight: 700,
                        cursor: 'pointer',
                        backgroundColor: 'rgba(34, 197, 94, 0.14)',
                        border: '1px solid rgba(34, 197, 94, 0.45)',
                        color: '#4ade80',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '5px'
                      }}
                      title="Share unused keys on WhatsApp"
                    >
                      <IconShare size={13} color="#4ade80" /> WhatsApp
                    </button>
                    <button
                      onClick={() => {
                        handleCopyMultipleKeys(
                          filteredKeys.map((k) => k.license_key),
                          keyStatusFilter === 'ALL' ? 'VISIBLE' : keyStatusFilter
                        )
                      }}
                      style={{
                        padding: '6px 12px',
                        borderRadius: '8px',
                        fontSize: '11px',
                        fontWeight: 700,
                        cursor: 'pointer',
                        backgroundColor: 'rgba(148, 163, 184, 0.12)',
                        border: '1px solid rgba(148, 163, 184, 0.35)',
                        color: '#e2e8f0',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '5px'
                      }}
                      title="Copy filtered keys to clipboard"
                    >
                      <IconCopy size={13} color="#e2e8f0" /> Copy Filtered ({filteredKeys.length})
                    </button>
                    <button
                      onClick={() => handleBulkPauseAllKeys(true)}
                      disabled={isBulkPausing}
                      style={{
                        padding: '6px 12px',
                        borderRadius: '8px',
                        fontSize: '11px',
                        fontWeight: 800,
                        cursor: isBulkPausing ? 'not-allowed' : 'pointer',
                        opacity: isBulkPausing ? 0.6 : 1,
                        backgroundColor: 'rgba(255, 183, 0, 0.15)',
                        border: '1px solid #ffb700',
                        color: '#ffb700',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '5px'
                      }}
                    >
                      {isBulkPausing ? '⏳ PAUSING...' : <><IconPause size={13} color="#ffb700" /> {keyCreatorFilter !== 'ALL' ? `PAUSE @${keyCreatorFilter}` : 'PAUSE ALL'}</>}
                    </button>
                    <button
                      onClick={() => handleBulkPauseAllKeys(false)}
                      disabled={isBulkPausing}
                      style={{
                        padding: '6px 12px',
                        borderRadius: '8px',
                        fontSize: '11px',
                        fontWeight: 800,
                        cursor: isBulkPausing ? 'not-allowed' : 'pointer',
                        opacity: isBulkPausing ? 0.6 : 1,
                        backgroundColor: 'rgba(5, 223, 114, 0.15)',
                        border: '1px solid #05df72',
                        color: '#05df72',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '5px'
                      }}
                    >
                      {isBulkPausing ? '⏳ RESUMING...' : <><IconPlay size={13} color="#05df72" /> {keyCreatorFilter !== 'ALL' ? `RESUME @${keyCreatorFilter}` : 'RESUME ALL'}</>}
                    </button>
                    <button
                      onClick={() => {
                        setBonusHoursInput(1)
                        setBonusCreatorOverride(keyCreatorFilter !== 'ALL' ? keyCreatorFilter : null)
                        setBonusModalKey('ALL')
                      }}
                      disabled={isBulkPausing}
                      style={{
                        padding: '6px 12px',
                        borderRadius: '8px',
                        fontSize: '11px',
                        fontWeight: 800,
                        cursor: isBulkPausing ? 'not-allowed' : 'pointer',
                        opacity: isBulkPausing ? 0.6 : 1,
                        backgroundColor: 'rgba(234, 179, 8, 0.15)',
                        border: '1px solid #eab308',
                        color: '#eab308',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '5px'
                      }}
                      title="Grant free bonus hours/days to all matching keys in current scope"
                    >
                      <IconPlus size={13} color="#eab308" /> {keyCreatorFilter !== 'ALL' ? `BONUS @${keyCreatorFilter}` : 'GRANT BONUS'}
                    </button>
                    {(isOwner || isAdmin) && (
                    <button
                      onClick={() => handleBulkResetAllHwid()}
                      style={{
                        padding: '6px 12px',
                        borderRadius: '9px',
                        fontSize: '11px',
                        fontWeight: 800,
                        cursor: 'pointer',
                        backgroundColor: 'var(--accent-soft)',
                        border: '1px solid var(--accent-rim)',
                        color: 'var(--accent-bright)',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '5px'
                      }}
                      title="Unbind active bound devices across current creator scope without resetting timers"
                    >
                      <IconRefresh size={13} color="var(--accent-bright)" /> {keyCreatorFilter !== 'ALL' ? `RESET HWID (@${keyCreatorFilter})` : 'RESET ALL HWID'}
                    </button>
                    )}
                    {(isOwner || isAdmin) && keyCreatorFilter !== 'ALL' && (
                      <>
                        <button
                          onClick={() => handleBulkBanAllKeys(true, keyCreatorFilter)}
                          disabled={userKeyControlBusy}
                          style={{
                            padding: '6px 12px',
                            borderRadius: '8px',
                            fontSize: '11px',
                            fontWeight: 800,
                            cursor: userKeyControlBusy ? 'not-allowed' : 'pointer',
                            opacity: userKeyControlBusy ? 0.6 : 1,
                            backgroundColor: 'rgba(244, 63, 94, 0.16)',
                            border: '1px solid #f43f5e',
                            color: '#fda4af',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '5px'
                          }}
                          title={`Ban all keys created by @${keyCreatorFilter}`}
                        >
                          <IconClose size={13} color="#fda4af" /> BAN @{keyCreatorFilter} KEYS
                        </button>
                        {keyToolbarStats.banned > 0 && (
                          <button
                            onClick={() => handleBulkBanAllKeys(false, keyCreatorFilter)}
                            disabled={userKeyControlBusy}
                            style={{
                              padding: '6px 12px',
                              borderRadius: '8px',
                              fontSize: '11px',
                              fontWeight: 800,
                              cursor: userKeyControlBusy ? 'not-allowed' : 'pointer',
                              opacity: userKeyControlBusy ? 0.6 : 1,
                              backgroundColor: 'rgba(16, 185, 129, 0.16)',
                              border: '1px solid #10b981',
                              color: '#6ee7b7',
                              display: 'flex',
                              alignItems: 'center',
                              gap: '5px'
                            }}
                            title={`Unban all banned keys created by @${keyCreatorFilter}`}
                          >
                            <IconCheck size={13} color="#6ee7b7" /> UNBAN @{keyCreatorFilter} KEYS
                          </button>
                        )}
                      </>
                    )}
                    <button
                      onClick={() => {
                        setBulkExtendDays(1)
                        setBulkExtendCreatorOverride(keyCreatorFilter !== 'ALL' ? keyCreatorFilter : null)
                        setShowBulkExtendModal(true)
                      }}
                      style={{
                        padding: '6px 12px',
                        borderRadius: '8px',
                        fontSize: '11px',
                        fontWeight: 800,
                        cursor: 'pointer',
                        backgroundColor: 'rgba(168, 85, 247, 0.15)',
                        border: '1px solid #c084fc',
                        color: '#c084fc',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '5px'
                      }}
                      title="Bulk extend license duration for active keys in current scope"
                    >
                      <IconPlus size={13} color="#c084fc" /> {keyCreatorFilter !== 'ALL' ? `EXTEND @${keyCreatorFilter}` : 'EXTEND ALL KEYS'}
                    </button>
                    <button
                      onClick={() => handleQuickBulkDelete('expired')}
                      style={{
                        padding: '6px 12px',
                        borderRadius: '8px',
                        fontSize: '11px',
                        fontWeight: 800,
                        cursor: 'pointer',
                        backgroundColor: 'rgba(239, 68, 68, 0.16)',
                        border: '1px solid #ef4444',
                        color: '#fca5a5',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '5px'
                      }}
                      title="Permanently delete Expired keys in current scope"
                    >
                      <IconTrash size={13} color="#fca5a5" /> DELETE EXPIRED ({keyToolbarStats.expired})
                    </button>
                    <button
                      onClick={() => handleQuickBulkDelete('unused')}
                      style={{
                        padding: '6px 12px',
                        borderRadius: '8px',
                        fontSize: '11px',
                        fontWeight: 800,
                        cursor: 'pointer',
                        backgroundColor: 'rgba(249, 115, 22, 0.16)',
                        border: '1px solid #f97316',
                        color: '#fdba74',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '5px'
                      }}
                      title="Permanently delete Unused (Waiting) keys in current scope"
                    >
                      <IconTrash size={13} color="#fdba74" /> DELETE UNUSED ({keyToolbarStats.unused})
                    </button>
                    {isRootOwner && (
                      <button
                        onClick={() => handleQuickBulkDelete('all')}
                        style={{
                          padding: '6px 12px',
                          borderRadius: '8px',
                          fontSize: '11px',
                          fontWeight: 800,
                          cursor: 'pointer',
                          backgroundColor: 'rgba(220, 38, 38, 0.28)',
                          border: '1px solid #dc2626',
                          color: '#ffffff',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '5px'
                        }}
                        title={keyCreatorFilter !== 'ALL' ? `Owner Only: Wipe all keys of @${keyCreatorFilter}` : 'Owner Only: Wipe all keys in platform'}
                      >
                        <IconAlert size={13} color="#ffffff" /> {keyCreatorFilter !== 'ALL' ? `DELETE @${keyCreatorFilter} ALL (${keyToolbarStats.total})` : `DELETE ALL (${keyToolbarStats.total})`}
                      </button>
                    )}
                  </div>
                </div>

                {keyStatusFilter === 'BANNED' && (
                  <div style={{
                    padding: '12px 18px',
                    background: 'linear-gradient(135deg, rgba(239, 68, 68, 0.12) 0%, rgba(15, 23, 42, 0.85) 100%)',
                    border: '1px solid rgba(239, 68, 68, 0.35)',
                    borderRadius: '10px',
                    fontSize: '12.5px',
                    color: '#fca5a5',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: '8px',
                    marginBottom: '14px'
                  }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span style={{ fontSize: '16px' }}>🚫</span>
                      <span><strong>HWID Blacklist Vault:</strong> Showing all banned hardware signatures &amp; blocked keys. Devices with these HWIDs cannot log into any app.</span>
                    </div>
                    <span style={{
                      padding: '2px 8px',
                      borderRadius: '12px',
                      background: 'rgba(239, 68, 68, 0.25)',
                      color: '#f87171',
                      fontWeight: 800,
                      fontSize: '11px'
                    }}>
                      {stats.banned} BANNED DEVICES
                    </span>
                  </div>
                )}

                <div key="keys-list" className="sg-table-card" style={styles.tableCard}>
                  {/* Render only mobile cards OR desktop table based on active viewport to halve DOM nodes */}
                  {isCompactViewport ? (
                    <div className="sg-mobile-key-cards" style={{ padding: '10px' }}>
                      {filteredKeys.length === 0 ? (
                        <div style={{ textAlign: 'center', padding: '32px 16px', color: '#64748b', fontSize: '13px' }}>
                          No licenses found matching criteria.
                        </div>
                      ) : (
                        displayedKeys.map((k) => {
                        const isPlaying = isLicenseActivelyPlaying(k, onlineKeySet)
                        const isExpired = isLicenseEffectivelyExpired(k)
                        const creatorBlock = getCreatorAccountBlockReason(k.creator_username, accountsByLowerUsername, creatorBlockCheckOpts)
                        return (
                          <div key={`m_${k.license_key}`} className="sg-mobile-key-card sg-spotlight-card">
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px', marginBottom: '8px' }}>
                              <div style={{ minWidth: 0 }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                  <span style={{ fontSize: '12px', fontWeight: 800, color: '#f8fafc' }}>{k.game}</span>
                                </div>
                                <div style={{ fontSize: '10px', color: '#64748b', marginTop: '2px' }}>
                                  #{k.id} • @{k.creator_username} • {k.plan_duration}
                                </div>
                              </div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                                {isPlaying && (
                                  <span className="sg-live-beacon" style={{ width: '7px', height: '7px', borderRadius: '50%', background: '#10b981', marginRight: '2px' }} />
                                )}
                                {creatorBlock && k.status !== 'BANNED' && (
                                  <span style={{
                                    fontSize: '9.5px',
                                    fontWeight: 800,
                                    padding: '2px 6px',
                                    borderRadius: '6px',
                                    background: 'rgba(239, 68, 68, 0.16)',
                                    border: '1px solid rgba(239, 68, 68, 0.45)',
                                    color: '#fca5a5'
                                  }}>
                                    {creatorBlock === 'banned' ? 'SELLER BANNED' : creatorBlock === 'deleted' ? 'SELLER DELETED' : 'SELLER EXPIRED'}
                                  </span>
                                )}
                                <span style={{
                                  ...styles.statusPill,
                                  background:
                                    k.is_paused || k.status === 'PAUSED'
                                      ? 'rgba(255,183,0,0.16)'
                                      : isExpired
                                      ? 'rgba(239,68,68,0.16)'
                                      : k.status === 'ACTIVE'
                                      ? 'rgba(5,223,114,0.16)'
                                      : k.status === 'WAITING'
                                      ? 'rgba(234,179,8,0.16)'
                                      : 'rgba(239,68,68,0.16)',
                                  color:
                                    k.is_paused || k.status === 'PAUSED'
                                      ? '#ffb700'
                                      : isExpired
                                      ? '#ef4444'
                                      : k.status === 'ACTIVE'
                                      ? '#05df72'
                                      : k.status === 'WAITING'
                                      ? '#eab308'
                                      : '#ef4444'
                                }}>
                                  {isPlaying ? 'PLAYING' : k.is_paused || k.status === 'PAUSED' ? 'PAUSED' : isExpired ? 'EXPIRED' : k.status === 'WAITING' ? 'UNUSED' : k.status}
                                </span>
                              </div>
                            </div>

                            {/* Mono Key Pill Row */}
                            <div style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: '8px',
                              padding: '8px 10px',
                              borderRadius: '10px',
                              background: 'rgba(4, 7, 15, 0.78)',
                              border: '1px solid var(--accent-rim)',
                              marginBottom: '10px'
                            }}>
                              <code style={{ fontSize: '12px', fontWeight: 700, color: 'var(--accent-bright)', fontFamily: 'var(--mono-font)', fontVariantNumeric: 'tabular-nums', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                {k.license_key}
                              </code>
                              <div style={{ display: 'flex', gap: '6px', flexShrink: 0 }}>
                                <button
                                  type="button"
                                  onClick={() => handleCopyKey(k.license_key)}
                                  style={{ ...styles.actionIconBtn, padding: '6px 10px', minHeight: '34px', fontSize: '11px', fontWeight: 700, color: copiedKey === k.license_key ? '#05df72' : 'var(--accent-bright)' }}
                                >
                                  {copiedKey === k.license_key ? '✓ Copied' : '📋 Copy'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleCopyDeliverySlip(k.license_key, k.plan_duration, k.game)}
                                  style={{ ...styles.actionIconBtn, padding: '6px 9px', minHeight: '34px' }}
                                  title="Copy Delivery Slip"
                                >
                                  <IconReceipt size={13} color={copiedDeliverySlip === k.license_key ? '#05df72' : '#cbd5e1'} />
                                </button>
                              </div>
                            </div>

                            {/* Telemetry & Devices */}
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '11px', color: '#94a3b8', marginBottom: '4px' }}>
                              <span className="sg-mono-num">{k.devices_used}/{k.devices_max} Device • {k.device_hwid ? `${k.device_hwid.slice(0, 10)}…` : 'Unbound'}</span>
                              <span className="sg-mono-num" style={{ fontWeight: 700, color: k.status === 'EXPIRED' ? '#ef4444' : '#e2e8f0' }}>
                                {formatRemainingTime(k.expires_at, k.status, k.is_paused, k.plan_duration, k.paused_at)}
                              </span>
                            </div>
                            <div
                              className="sg-mono-num"
                              title={k.last_heartbeat ? new Date(k.last_heartbeat).toLocaleString() : 'Never used'}
                              style={{ fontSize: '10.5px', color: isPlaying ? '#10b981' : '#8b9bb0', marginBottom: '10px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}
                            >
                              <span>Last on: {formatLastSeen(k.last_heartbeat, k.status)}</span>
                              {k.last_heartbeat && k.status !== 'WAITING' && (
                                <span style={{ color: '#64748b' }}>
                                  {new Date(k.last_heartbeat).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                </span>
                              )}
                            </div>

                            {/* Action Row */}
                            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', borderTop: '1px solid rgba(255, 255, 255, 0.08)', paddingTop: '10px' }}>
                              <button
                                type="button"
                                onClick={() => handleTogglePauseKey(k.license_key)}
                                disabled={pauseLoadingKeys.has(k.license_key)}
                                style={{ ...styles.actionIconBtn, flex: 1, minHeight: '38px', fontSize: '11px', fontWeight: 700, color: k.is_paused || k.status === 'PAUSED' ? '#05df72' : '#ffb700' }}
                              >
                                {k.is_paused || k.status === 'PAUSED' ? '▶ Resume' : '⏸ Pause'}
                              </button>
                              <button
                                type="button"
                                onClick={() => handleResetHWID(k.license_key)}
                                disabled={hwidLoadingKeys.has(k.license_key)}
                                style={{ ...styles.actionIconBtn, flex: 1, minHeight: '38px', fontSize: '11px', fontWeight: 700, color: '#38bdf8' }}
                              >
                                🔄 HWID
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setTargetExtendKey(k.license_key)
                                  handleSelectTab('extend')
                                }}
                                style={{ ...styles.actionIconBtn, flex: 1, minHeight: '38px', fontSize: '11px', fontWeight: 700, color: '#c084fc' }}
                              >
                                ➕ Extend
                              </button>
                              {(isOwner || isExpired || k.status === 'EXPIRED' || k.status === 'WAITING') && (
                                <button
                                  type="button"
                                  onClick={() => handleDeleteKey(k.license_key, k.status, isExpired)}
                                  disabled={deleteLoadingKeys.has(k.license_key)}
                                  style={{ ...styles.actionIconBtn, minHeight: '38px', padding: '6px 10px', color: '#ef4444' }}
                                  aria-label="Delete key"
                                >
                                  <IconTrash size={14} color="#ef4444" />
                                </button>
                              )}
                            </div>
                          </div>
                        )
                      })
                    )}
                  </div>
                  ) : (
                  <div className="sg-desktop-key-table" style={{ overflowX: 'auto', WebkitOverflowScrolling: 'touch' }}>
                    <table className="sg-data-table" style={styles.dataTable}>
                      <thead>
                        <tr>
                          <th style={styles.th}># ID</th>
                          <th style={styles.th}>GAME & KEY</th>
                          <th style={styles.th}>DEVICES & HWID</th>
                          <th style={styles.th}>PLAN</th>
                          <th style={styles.th}>CREATOR</th>
                          <th style={styles.th}>STATUS & TIMER</th>
                          <th style={styles.th}>ACTIONS</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredKeys.length === 0 ? (
                          <tr>
                            <td colSpan={7} style={{ textAlign: 'center', padding: '36px', color: '#64748b' }}>
                              No licenses found matching criteria.
                            </td>
                          </tr>
                        ) : (
                          displayedKeys.map((k) => (
                            <tr key={k.license_key} style={styles.tr}>
                              <td style={styles.td}>#{k.id}</td>
                              <td style={styles.td}>
                                <div style={{ fontWeight: 600, color: '#f8fafc' }}>{k.game}</div>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginTop: '2px' }}>
                                  <code style={{ fontSize: '12px', color: 'var(--accent-bright)', fontFamily: 'var(--mono-font)', fontVariantNumeric: 'tabular-nums' }}>{k.license_key}</code>
                                  <button
                                    onClick={() => handleCopyKey(k.license_key)}
                                    style={styles.miniCopyBtn}
                                    title="Copy key"
                                  >
                                    {copiedKey === k.license_key ? <IconCheck size={12} color="#05df72" /> : <IconCopy size={12} color="#94a3b8" />}
                                  </button>
                                  <button
                                    onClick={() => handleCopyDeliverySlip(k.license_key, k.plan_duration, k.game)}
                                    style={{
                                      ...styles.miniCopyBtn,
                                      color: copiedDeliverySlip === k.license_key ? '#05df72' : '#cbd5e1'
                                    }}
                                    title="Copy Payment Successful & Delivery Slip"
                                  >
                                    {copiedDeliverySlip === k.license_key ? <IconCheck size={12} color="#05df72" /> : <IconReceipt size={12} color="#cbd5e1" />}
                                  </button>
                                </div>
                                {k.created_at && (
                                  <div style={{ fontSize: '9.5px', color: '#64748b', marginTop: '3px' }}>
                                    📅 Created: {new Date(k.created_at).toLocaleDateString()}
                                  </div>
                                )}
                              </td>
                              <td style={styles.td}>
                                <div style={{ fontSize: '12px', color: '#e2e8f0', fontWeight: 600 }}>
                                  {k.devices_used} / {k.devices_max} Bound
                                </div>
                                <div style={styles.deviceBarBack}>
                                  <div
                                    style={{
                                      ...styles.deviceBarFill,
                                      width: `${Math.min(100, (k.devices_used / (k.devices_max || 1)) * 100)}%`
                                    }}
                                  />
                                </div>
                                <div style={{ fontSize: '10px', color: k.device_hwid ? '#38bdf8' : '#64748b', marginTop: '4px' }}>
                                  {k.device_hwid ? `🔒 ${k.device_hwid.slice(0, 16)}` : '🟢 Unbound / Ready'}
                                </div>
                              </td>
                              <td style={styles.td}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                  <span style={styles.planBadge}>{k.plan_duration}</span>
                                </div>
                              </td>
                              <td style={styles.td}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                  <span style={styles.avatarTiny}>
                                    {(k.creator_username || 'U').charAt(0).toUpperCase()}
                                  </span>
                                  <span style={{ fontWeight: 600, color: 'var(--accent-bright)' }}>
                                    👑 @{k.creator_username}
                                  </span>
                                </div>
                              </td>
                              <td style={styles.td}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                  <span
                                    style={{
                                      ...styles.statusPill,
                                      background:
                                        k.is_paused || k.status === 'PAUSED'
                                          ? 'rgba(255,183,0,0.15)'
                                          : isLicenseEffectivelyExpired(k)
                                          ? 'rgba(239,68,68,0.15)'
                                          : k.status === 'ACTIVE'
                                          ? 'rgba(5,223,114,0.15)'
                                          : k.status === 'WAITING'
                                          ? 'rgba(234,179,8,0.15)'
                                          : 'rgba(239,68,68,0.15)',
                                      color:
                                        k.is_paused || k.status === 'PAUSED'
                                          ? '#ffb700'
                                          : isLicenseEffectivelyExpired(k)
                                          ? '#ef4444'
                                          : k.status === 'ACTIVE'
                                          ? '#05df72'
                                          : k.status === 'WAITING'
                                          ? '#eab308'
                                          : '#ef4444'
                                    }}
                                  >
                                    {k.is_paused || k.status === 'PAUSED'
                                      ? 'PAUSED'
                                      : isLicenseEffectivelyExpired(k)
                                      ? 'EXPIRED'
                                      : k.status === 'WAITING'
                                      ? 'UNUSED (WAITING)'
                                      : k.status}
                                  </span>
                                  {isLicenseActivelyPlaying(k, onlineKeySet) && (
                                      <span
                                        style={{
                                          fontSize: '10px',
                                          fontWeight: 800,
                                          padding: '2px 6px',
                                          borderRadius: '6px',
                                          background: 'rgba(5, 223, 114, 0.2)',
                                          border: '1px solid rgba(5, 223, 114, 0.5)',
                                          color: '#05df72'
                                        }}
                                      >
                                        🟢 PLAYING
                                      </span>
                                    )}
                                  {(() => {
                                    const creatorBlock = getCreatorAccountBlockReason(k.creator_username, accountsByLowerUsername, creatorBlockCheckOpts)
                                    if (!creatorBlock || k.status === 'BANNED') return null
                                    return (
                                      <span
                                        style={{
                                          fontSize: '10px',
                                          fontWeight: 800,
                                          padding: '2px 6px',
                                          borderRadius: '6px',
                                          background: 'rgba(239, 68, 68, 0.16)',
                                          border: '1px solid rgba(239, 68, 68, 0.45)',
                                          color: '#fca5a5'
                                        }}
                                      >
                                        {creatorBlock === 'banned' ? '🔒 SELLER BANNED' : creatorBlock === 'deleted' ? '🗑️ SELLER DELETED' : '⏳ SELLER EXPIRED'}
                                      </span>
                                    )
                                  })()}
                                </div>
                                <div
                                  className="sg-mono-num"
                                  style={{
                                    fontSize: '11px',
                                    fontWeight: 700,
                                    color:
                                      k.status === 'EXPIRED'
                                        ? '#ef4444'
                                        : k.status === 'WAITING'
                                        ? '#eab308'
                                        : '#94a3b8',
                                    marginTop: '4px'
                                  }}
                                >
                                  {formatRemainingTime(k.expires_at, k.status, k.is_paused, k.plan_duration, k.paused_at)}
                                  {k.expires_at && k.status !== 'WAITING' && (
                                    <span style={{ color: '#64748b', fontWeight: 400 }}>
                                      {' '}
                                      • {new Date(k.expires_at).toLocaleDateString()}
                                    </span>
                                  )}
                                </div>
                                <div
                                  className="sg-mono-num"
                                  title={k.last_heartbeat ? new Date(k.last_heartbeat).toLocaleString() : 'Never used'}
                                  style={{ fontSize: '10px', color: isLicenseActivelyPlaying(k, onlineKeySet) ? '#10b981' : '#8b9bb0', marginTop: '2px' }}
                                >
                                  Last on: {formatLastSeen(k.last_heartbeat, k.status)}
                                </div>
                              </td>
                              <td style={styles.td}>
                                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                                <button
                                  onClick={() => {
                                    setCurrentKey(k.license_key)
                                    handleSelectTab('license')
                                  }}
                                  style={{ ...styles.actionIconBtn, color: 'var(--accent-core)' }}
                                  title="View License Status & HWID"
                                >
                                  <IconKey size={13} color="var(--accent-core)" />
                                </button>
                                  <button
                                    onClick={() => handleTogglePauseKey(k.license_key)}
                                    disabled={pauseLoadingKeys.has(k.license_key)}
                                    style={{
                                      ...styles.actionIconBtn,
                                      color: pauseLoadingKeys.has(k.license_key)
                                        ? '#64748b'
                                        : k.is_paused || k.status === 'PAUSED' ? '#05df72' : '#ffb700',
                                      opacity: pauseLoadingKeys.has(k.license_key) ? 0.5 : 1,
                                      cursor: pauseLoadingKeys.has(k.license_key) ? 'not-allowed' : 'pointer'
                                    }}
                                    title={pauseLoadingKeys.has(k.license_key) ? 'Working...' : k.is_paused || k.status === 'PAUSED' ? 'Resume / Unpause Key' : 'Pause / Freeze Key'}
                                  >
                                    {pauseLoadingKeys.has(k.license_key)
                                      ? '⏳'
                                      : k.is_paused || k.status === 'PAUSED' ? <IconPlay size={13} color="#05df72" /> : <IconPause size={13} color="#ffb700" />}
                                  </button>
                                  <button
                                    onClick={() => {
                                      setBonusHoursInput(1)
                                      setBonusModalKey(k.license_key)
                                    }}
                                    style={{
                                      ...styles.actionIconBtn,
                                      color: '#eab308'
                                    }}
                                    title="Grant Bonus Time (Gift/Compensation) to this Key"
                                  >
                                    <span style={{ fontSize: '13px' }}>🎁</span>
                                  </button>
                                  <button
                                    onClick={() => handleResetHWID(k.license_key)}
                                    disabled={hwidLoadingKeys.has(k.license_key)}
                                    style={{
                                      ...styles.actionIconBtn,
                                      opacity: hwidLoadingKeys.has(k.license_key) ? 0.5 : 1,
                                      cursor: hwidLoadingKeys.has(k.license_key) ? 'not-allowed' : 'pointer'
                                    }}
                                    title={hwidLoadingKeys.has(k.license_key) ? 'Resetting...' : 'Reset HWID device binding (keeps timer)'}
                                  >
                                    {hwidLoadingKeys.has(k.license_key) ? '⏳' : <IconRefresh size={13} color="#94a3b8" />}
                                  </button>
                                  <button
                                    onClick={() => {
                                      setTargetExtendKey(k.license_key)
                                      handleSelectTab('extend')
                                    }}
                                    style={{ ...styles.actionIconBtn, color: '#a855f7' }}
                                    title="Extend License Duration"
                                  >
                                    <IconPlus size={13} color="#a855f7" />
                                  </button>
                                  {(isOwner || isAdmin) && (
                                    <button
                                      onClick={() => handleToggleBanKey(k.license_key, k.status)}
                                      disabled={banLoadingKeys.has(k.license_key)}
                                      style={{
                                        ...styles.actionIconBtn,
                                        color: k.status === 'BANNED' ? '#05df72' : '#f43f5e',
                                        opacity: banLoadingKeys.has(k.license_key) ? 0.5 : 1,
                                        cursor: banLoadingKeys.has(k.license_key) ? 'not-allowed' : 'pointer'
                                      }}
                                      title={banLoadingKeys.has(k.license_key) ? 'Updating...' : k.status === 'BANNED' ? 'Unban Key' : 'Ban Key'}
                                    >
                                      {banLoadingKeys.has(k.license_key) ? '⏳' : <IconClose size={13} color={k.status === 'BANNED' ? '#05df72' : '#f43f5e'} />}
                                    </button>
                                  )}
                                  {(isOwner || isLicenseEffectivelyExpired(k) || k.status === 'EXPIRED' || k.status === 'WAITING') && (
                                    <button
                                      onClick={() => handleDeleteKey(k.license_key, k.status, isLicenseEffectivelyExpired(k))}
                                      disabled={deleteLoadingKeys.has(k.license_key)}
                                      style={{
                                        ...styles.actionIconBtn,
                                        color: '#ef4444',
                                        opacity: deleteLoadingKeys.has(k.license_key) ? 0.5 : 1,
                                        cursor: deleteLoadingKeys.has(k.license_key) ? 'not-allowed' : 'pointer'
                                      }}
                                      title={deleteLoadingKeys.has(k.license_key) ? 'Deleting...' : 'Delete License Key'}
                                    >
                                      {deleteLoadingKeys.has(k.license_key) ? '⏳' : <IconTrash size={13} color="#ef4444" />}
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                  )}
                  {filteredKeys.length > displayedKeys.length && (
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        flexWrap: 'wrap',
                        gap: '10px',
                        padding: '12px 16px',
                        borderTop: '1px solid rgba(255, 255, 255, 0.08)',
                        background: 'rgba(10, 15, 28, 0.72)',
                      }}
                    >
                      <span style={{ fontSize: '12px', color: '#94a3b8' }}>
                        Showing {displayedKeys.length} of {filteredKeys.length} keys
                      </span>
                      <div style={{ display: 'flex', gap: '8px' }}>
                        <button
                          type="button"
                          onClick={() => setVisibleKeysLimit((prev) => prev + 100)}
                          style={{ ...styles.chipBtn, padding: '6px 12px' }}
                        >
                          Load +100 More
                        </button>
                        <button
                          type="button"
                          onClick={() => setVisibleKeysLimit(filteredKeys.length)}
                          style={{ ...styles.chipBtn, padding: '6px 12px', color: 'var(--accent-bright)', borderColor: 'var(--accent-rim)' }}
                        >
                          Show All ({filteredKeys.length})
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* 5. USERS TABLE */}
            {activeTab === 'users' && (() => {
              const getUserMeta = (u: (typeof filteredUsers)[number]) => {
                const isSelfRow = Boolean(currentUser?.username) && (u.username || '').toLowerCase() === currentUser?.username.toLowerCase()
                const isTargetRootOwner = (u.username || '').toLowerCase() === 'debajoyti'
                const isTargetRyzen = (u.username || '').toLowerCase() === 'ryzen'
                const canManageRow = isRootOwner
                  ? !isSelfRow
                  : isOwner
                  ? (!isSelfRow && u.role !== 'owner' && !isTargetRootOwner && !isTargetRyzen)
                  : isAdmin
                  ? (!isSelfRow && u.role === 'reseller' && Boolean(currentUser?.username) && (u.uplink || '').toLowerCase() === currentUser?.username.toLowerCase())
                  : false
                const canDeleteThisUser = canManageRow
                const expMs = u.expires_at ? new Date(u.expires_at).getTime() : Date.now() + 30 * 86400000
                const diffMs = expMs - Date.now()
                const daysLeft = Math.max(0, Math.ceil(diffMs / 86400000))
                const isSubExpired = u.role !== 'owner' && diffMs <= 0
                const subTierLabel = daysLeft > 30 ? '60D SUB' : '30D SUB'
                const allowedAppsList = (u.permissions as { allowed_apps?: string[] } | undefined)?.allowed_apps
                const appBadge = formatUserAppAccessBadge(u, registeredApps, securityPolicy)
                const userLimits = resolveUserLimits(u, securityPolicy)
                const hasCustomAppPerm = appBadge.hasAny && appBadge.tone !== 'amber'
                const roleLabel = u.role === 'owner'
                  ? (isTargetRootOwner ? 'ROOT OWNER' : 'OWNER')
                  : String(u.role || 'user').toUpperCase()
                return {
                  isSelfRow,
                  isTargetRootOwner,
                  canManageRow,
                  canDeleteThisUser,
                  expMs,
                  daysLeft,
                  isSubExpired,
                  subTierLabel,
                  allowedAppsList,
                  hasCustomAppPerm,
                  appBadge,
                  userLimits,
                  roleLabel
                }
              }

              const renderUserActions = (u: (typeof filteredUsers)[number], m: ReturnType<typeof getUserMeta>, compactMobile = false) => {
                const btnPad = compactMobile ? '6px 10px' : '4px 8px'
                const btnFont = compactMobile ? '11px' : '10px'
                const iconBtnStyle = compactMobile
                  ? { ...styles.actionIconBtn, padding: '6px 10px', minHeight: '34px', fontSize: '11px', gap: '4px' }
                  : styles.actionIconBtn

                if (!m.canManageRow) {
                  return (
                    <span style={{
                      fontSize: '11px',
                      color: m.isTargetRootOwner ? '#05df72' : '#64748b',
                      fontWeight: m.isTargetRootOwner ? 800 : 400,
                      background: m.isTargetRootOwner ? 'rgba(5, 223, 114, 0.12)' : 'transparent',
                      padding: m.isTargetRootOwner ? '3px 8px' : 0,
                      borderRadius: '4px',
                      border: m.isTargetRootOwner ? '1px solid rgba(5, 223, 114, 0.3)' : 'none',
                      display: 'inline-block'
                    }}>
                      {m.isTargetRootOwner ? 'Root Owner' : (m.isSelfRow ? 'You' : 'Protected')}
                    </span>
                  )
                }

                return (
                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                    {(() => {
                      const kc = keyCountsByCreator.get(String(u.username || '').trim().toLowerCase())
                      const totalKeys = kc?.total || 0
                      return (
                        <button
                          type="button"
                          onClick={() => setUserKeyControlTarget(u)}
                          style={{
                            padding: btnPad,
                            minHeight: compactMobile ? '34px' : undefined,
                            borderRadius: '8px',
                            fontSize: btnFont,
                            fontWeight: 800,
                            cursor: 'pointer',
                            background: 'rgba(14, 165, 233, 0.16)',
                            border: '1px solid rgba(56, 189, 248, 0.45)',
                            color: '#38bdf8',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '4px'
                          }}
                          title={`Control all keys belonging to @${u.username} (${totalKeys} total)`}
                        >
                          <IconKey size={11} color="#38bdf8" /> Keys ({totalKeys})
                        </button>
                      )
                    })()}
                    <button
                      onClick={() => openRenewConfirmModal(u.username, 30)}
                      style={{
                        padding: btnPad,
                        minHeight: compactMobile ? '34px' : undefined,
                        borderRadius: '8px',
                        fontSize: btnFont,
                        fontWeight: 800,
                        cursor: 'pointer',
                        background: 'var(--accent-soft)',
                        border: '1px solid var(--accent-rim)',
                        color: 'var(--accent-bright)'
                      }}
                      title="Set / Renew 30 Days Reseller Subscription"
                    >
                      30D Sub
                    </button>
                    <button
                      onClick={() => openRenewConfirmModal(u.username, 60)}
                      style={{
                        padding: btnPad,
                        minHeight: compactMobile ? '34px' : undefined,
                        borderRadius: '8px',
                        fontSize: btnFont,
                        fontWeight: 800,
                        cursor: 'pointer',
                        background: 'rgba(168, 85, 247, 0.18)',
                        border: '1px solid rgba(168, 85, 247, 0.5)',
                        color: '#c084fc'
                      }}
                      title="Set / Renew 60 Days Reseller Subscription"
                    >
                      60D Sub
                    </button>
                    <button
                      onClick={() => {
                        setTopUpTargetUser(u.username)
                        handleSelectTab('add-balance')
                      }}
                      style={{ ...iconBtnStyle, color: 'var(--accent-bright)' }}
                      title={isOwner ? 'Top up balance (Free Mint)' : 'Transfer balance from your wallet'}
                    >
                      <IconWallet size={13} color="var(--accent-bright)" />{compactMobile ? ' Top Up' : null}
                    </button>
                    <button
                      onClick={() => {
                        handleSelectTargetPriceUser(u.username)
                        handleSelectTab('advance')
                      }}
                      style={{ ...iconBtnStyle, color: 'var(--accent-core)' }}
                      title="Set Individual Key Prices for this User"
                    >
                      <IconPricing size={13} color="var(--accent-core)" />{compactMobile ? ' Rates' : null}
                    </button>
                    {isRootOwner && !m.isTargetRootOwner && (() => {
                      const badgeTone = !m.userLimits.canGenerateKeys || !m.appBadge.hasAny
                        ? { bg: 'rgba(239, 68, 68, 0.16)', border: 'rgba(239, 68, 68, 0.45)', color: '#f87171' }
                        : m.appBadge.tone === 'emerald'
                        ? { bg: 'rgba(5, 223, 114, 0.16)', border: 'rgba(5, 223, 114, 0.45)', color: '#05df72' }
                        : m.appBadge.tone === 'cyan'
                        ? { bg: 'var(--accent-soft)', border: 'var(--accent-rim)', color: 'var(--accent-bright)' }
                        : { bg: 'rgba(249, 115, 22, 0.16)', border: 'rgba(249, 115, 22, 0.45)', color: '#fb923c' }
                      return (
                        <button
                          type="button"
                          onClick={() => openAppPermModal(u)}
                          style={{
                            padding: btnPad,
                            minHeight: compactMobile ? '34px' : undefined,
                            borderRadius: '8px',
                            fontSize: btnFont,
                            fontWeight: 800,
                            cursor: 'pointer',
                            background: badgeTone.bg,
                            border: `1px solid ${badgeTone.border}`,
                            color: badgeTone.color
                          }}
                          title={`Click to configure apps & limits • Max Dev: ${m.userLimits.maxDevices} • Max Batch: ${m.userLimits.maxBulk} • 2H Trial: ${m.userLimits.allowTrialKeys ? 'ON' : 'OFF'}`}
                        >
                          {m.appBadge.label}{!m.userLimits.canGenerateKeys ? ' (Paused)' : ''}
                        </button>
                      )
                    })()}
                    <button
                      onClick={() => {
                        setPwdModalUser(u.username)
                        setPwdNewValue(`rymon@${Math.floor(1000 + Math.random() * 9000)}`)
                      }}
                      style={{
                        padding: btnPad,
                        minHeight: compactMobile ? '34px' : undefined,
                        borderRadius: '6px',
                        fontSize: btnFont,
                        fontWeight: 800,
                        cursor: 'pointer',
                        background: 'rgba(5, 223, 114, 0.16)',
                        border: '1px solid rgba(5, 223, 114, 0.45)',
                        color: '#05df72',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px'
                      }}
                      title="Reset Password for this User"
                    >
                      <IconKey size={11} color="#05df72" /> Pass
                    </button>
                    <button
                      onClick={() => handleToggleUserBan(u.username, u.status === 'BANNED')}
                      style={{
                        ...iconBtnStyle,
                        color: u.status === 'BANNED' ? '#ef4444' : '#94a3b8',
                        borderColor: u.status === 'BANNED' ? 'rgba(239, 68, 68, 0.4)' : undefined
                      }}
                      title={u.status === 'BANNED' ? 'Unban User (Restore Access)' : 'Ban User (Revoke Access)'}
                    >
                      {u.status === 'BANNED' ? <IconClose size={13} color="#ef4444" /> : <IconAlert size={13} color="#94a3b8" />}
                      {compactMobile ? (u.status === 'BANNED' ? ' Unban' : ' Ban') : null}
                    </button>
                    {m.canDeleteThisUser && (
                      <button
                        onClick={() => handleDeleteUser(u.username, u.role, u.uplink || '')}
                        style={{
                          ...iconBtnStyle,
                          color: '#ef4444',
                          borderColor: 'rgba(239, 68, 68, 0.4)',
                          background: 'rgba(239, 68, 68, 0.12)'
                        }}
                        title={`Permanently Delete User @${u.username}`}
                      >
                        <IconTrash size={13} color="#ef4444" />{compactMobile ? ' Del' : null}
                      </button>
                    )}
                  </div>
                )
              }

              return (
                <div className="sg-view-container" style={styles.viewContainer}>
                  <div className="sg-banner-row" style={styles.bannerRow}>
                    <div>
                      <h2 style={styles.pageTitle}>
                        {isRootOwner ? `Users (${usersList.length})` : isOwner ? `My Team (${usersList.length})` : `My Resellers (${usersList.length})`}
                      </h2>
                    </div>
                    <div className="sg-search-box" style={styles.searchBox}>
                      <input
                        type="text"
                        value={searchUserQuery}
                        onChange={(e) => setSearchUserQuery(e.target.value)}
                        placeholder="Search username, email, uplink..."
                        style={styles.searchInput}
                      />
                    </div>
                  </div>

                  {filteredUsers.length === 0 ? (
                    <div style={{ ...styles.tableCard, padding: '32px 16px', textAlign: 'center', color: '#64748b', fontSize: '13px' }}>
                      No matching users found.
                    </div>
                  ) : isCompactViewport ? (
                      <div className="sg-mobile-key-cards">
                        {filteredUsers.map((u) => {
                          const m = getUserMeta(u)
                          const statusColor = m.isSubExpired ? '#ef4444' : u.status === 'ACTIVE' ? '#05df72' : '#ef4444'
                          return (
                            <div key={`m_${u.id}`} className="sg-mobile-key-card sg-spotlight-card">
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '10px', marginBottom: '10px' }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0, flex: 1 }}>
                                  <div style={{ ...styles.avatarCircle, flexShrink: 0 }}>
                                    {(u.username || 'U').charAt(0).toUpperCase()}
                                  </div>
                                  <div style={{ minWidth: 0, flex: 1 }}>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                      <span style={{ fontWeight: 700, color: '#f8fafc', fontSize: '14px' }}>{u.username}</span>
                                      {m.isSelfRow && <span style={{ fontSize: '10px', color: 'var(--accent-bright)', fontWeight: 800 }}>(YOU)</span>}
                                      <span style={styles.roleBadge}>{m.roleLabel}</span>
                                    </div>
                                    <div style={{ fontSize: '11.5px', color: '#64748b', wordBreak: 'break-all', marginTop: '2px' }}>
                                      {u.email}
                                    </div>
                                    <div
                                      className="sg-mono-num"
                                      title={u.last_login_at ? new Date(u.last_login_at).toLocaleString() : 'No login recorded'}
                                      style={{ fontSize: '10.5px', color: '#8b9bb0', marginTop: '2px' }}
                                    >
                                      Last login: {formatLastLogin(u.last_login_at)}
                                    </div>
                                  </div>
                                </div>
                                <span style={{
                                  fontSize: '10px',
                                  fontWeight: 800,
                                  color: statusColor,
                                  background: m.isSubExpired || u.status !== 'ACTIVE' ? 'rgba(239, 68, 68, 0.14)' : 'rgba(5, 223, 114, 0.14)',
                                  border: `1px solid ${m.isSubExpired || u.status !== 'ACTIVE' ? 'rgba(239, 68, 68, 0.35)' : 'rgba(5, 223, 114, 0.35)'}`,
                                  padding: '3px 7px',
                                  borderRadius: '6px',
                                  flexShrink: 0
                                }}>
                                  ● {m.isSubExpired ? 'EXPIRED' : u.status}
                                </span>
                              </div>

                              <div className="sg-kv-grid-2col" style={{ gap: '8px', marginBottom: '10px' }}>
                                <div style={{ background: 'rgba(255,255,255,0.03)', padding: '8px 10px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.06)' }}>
                                  <div style={{ fontSize: '10px', color: '#64748b', fontWeight: 700, textTransform: 'uppercase' }}>Balance &amp; Uplink</div>
                                  <div style={{ ...styles.userBalanceGreen, fontSize: '13.5px', marginTop: '3px' }}>
                                    {u.role === 'owner' ? '∞ FREE' : `₹${u.balance.toLocaleString('en-IN')}`}
                                  </div>
                                  <div style={{ fontSize: '11px', color: '#94a3b8', marginTop: '2px' }}>
                                    Uplink: {u.uplink}
                                    {u.referral_code ? ` · ${u.referral_code}` : ''}
                                  </div>
                                </div>

                                <div style={{ background: 'rgba(255,255,255,0.03)', padding: '8px 10px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.06)' }}>
                                  <div style={{ fontSize: '10px', color: '#64748b', fontWeight: 700, textTransform: 'uppercase' }}>Subscription</div>
                                  {u.role === 'owner' ? (
                                    <div style={{ fontSize: '12px', fontWeight: 700, color: 'var(--accent-bright)', marginTop: '4px' }}>
                                      {m.isTargetRootOwner ? '👑 ROOT OWNER' : '👑 OWNER'}
                                    </div>
                                  ) : (
                                    <>
                                      <div className="sg-mono-num" style={{
                                        fontSize: '10.5px',
                                        fontWeight: 800,
                                        marginTop: '4px',
                                        color: m.isSubExpired ? '#ef4444' : m.daysLeft > 30 ? '#c084fc' : 'var(--accent-bright)'
                                      }}>
                                        {m.isSubExpired ? '🔴 EXPIRED' : `⏳ ${m.daysLeft}d (${m.subTierLabel})`}
                                      </div>
                                      <div style={{ fontSize: '10.5px', color: '#64748b', marginTop: '2px' }}>
                                        Ends: {new Date(m.expMs).toLocaleDateString()}
                                      </div>
                                    </>
                                  )}
                                </div>
                              </div>

                              <div style={{ paddingTop: '10px', borderTop: '1px solid rgba(255, 255, 255, 0.06)' }}>
                                {renderUserActions(u, m, true)}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                  ) : (
                      <div className="sg-table-card sg-desktop-key-table" style={styles.tableCard}>
                        <div style={{ overflowX: 'auto', WebkitOverflowScrolling: 'touch' }}>
                          <table className="sg-data-table" style={styles.dataTable}>
                            <thead>
                              <tr>
                                <th style={styles.th}>USER PROFILE</th>
                                <th style={styles.th}>ROLE &amp; STATUS</th>
                                <th style={styles.th}>REFERRAL / UPLINK</th>
                                <th style={styles.th}>BALANCE</th>
                                <th style={styles.th}>SUBSCRIPTION (30D / 60D)</th>
                                <th style={styles.th}>ACTIONS</th>
                              </tr>
                            </thead>
                            <tbody>
                              {filteredUsers.map((u) => {
                                const m = getUserMeta(u)
                                return (
                                  <tr key={u.id} style={styles.tr}>
                                    <td style={styles.td}>
                                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                                        <div style={styles.avatarCircle}>
                                          {(u.username || 'U').charAt(0).toUpperCase()}
                                        </div>
                                        <div>
                                          <div style={{ fontWeight: 600, color: '#f8fafc' }}>
                                            {u.username} {m.isSelfRow && <span style={{ fontSize: '10px', color: 'var(--accent-bright)' }}>(YOU)</span>}
                                          </div>
                                          <div style={{ fontSize: '12px', color: '#64748b' }}>{u.email}</div>
                                          <div
                                            className="sg-mono-num"
                                            title={u.last_login_at ? new Date(u.last_login_at).toLocaleString() : 'No login recorded'}
                                            style={{ fontSize: '10.5px', color: '#8b9bb0', marginTop: '2px' }}
                                          >
                                            Last login: {formatLastLogin(u.last_login_at)}
                                          </div>
                                        </div>
                                      </div>
                                    </td>
                                    <td style={styles.td}>
                                      <span style={styles.roleBadge}>{m.roleLabel}</span>
                                      <div
                                        style={{
                                          fontSize: '11px',
                                          color: m.isSubExpired ? '#ef4444' : u.status === 'ACTIVE' ? '#05df72' : '#ef4444',
                                          marginTop: '4px'
                                        }}
                                      >
                                        ● {m.isSubExpired ? 'SUB EXPIRED' : u.status}
                                      </div>
                                    </td>
                                    <td style={styles.td}>
                                      <div style={{ fontSize: '13px', color: '#cbd5e1' }}>Uplink: {u.uplink}</div>
                                      {u.referral_code && (
                                        <div style={{ fontSize: '11px', color: '#64748b' }}>Code: {u.referral_code}</div>
                                      )}
                                    </td>
                                    <td style={styles.td}>
                                      <span style={styles.userBalanceGreen}>
                                        {u.role === 'owner' ? '∞ FREE' : `₹${u.balance.toLocaleString('en-IN')}`}
                                      </span>
                                    </td>
                                    <td style={styles.td}>
                                      {u.role === 'owner' ? (
                                        <span style={{ fontSize: '12px', fontWeight: 700, color: 'var(--accent-bright)' }}>
                                          {m.isTargetRootOwner ? '👑 ROOT OWNER' : '👑 OWNER'}
                                        </span>
                                      ) : (
                                        <div>
                                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                            <span
                                              style={{
                                                fontSize: '10px',
                                                fontWeight: 800,
                                                padding: '2px 7px',
                                                borderRadius: '6px',
                                                background: m.isSubExpired
                                                  ? 'rgba(239, 68, 68, 0.2)'
                                                  : m.daysLeft > 30
                                                  ? 'rgba(168, 85, 247, 0.2)'
                                                  : 'var(--accent-soft)',
                                                border: m.isSubExpired
                                                  ? '1px solid rgba(239, 68, 68, 0.5)'
                                                  : m.daysLeft > 30
                                                  ? '1px solid rgba(168, 85, 247, 0.45)'
                                                  : '1px solid var(--accent-rim)',
                                                color: m.isSubExpired ? '#ef4444' : m.daysLeft > 30 ? '#c084fc' : 'var(--accent-bright)'
                                              }}
                                            >
                                              {m.isSubExpired ? '🔴 EXPIRED' : `⏳ ${m.daysLeft}d left (${m.subTierLabel})`}
                                            </span>
                                          </div>
                                          <div style={{ fontSize: '11px', color: '#64748b', marginTop: '3px' }}>
                                            Ends: {new Date(m.expMs).toLocaleDateString()}
                                          </div>
                                        </div>
                                      )}
                                    </td>
                                    <td style={styles.td}>{renderUserActions(u, m, false)}</td>
                                  </tr>
                                )
                              })}
                            </tbody>
                          </table>
                        </div>
                      </div>
                  )}
                </div>
              )
            })()}

            {/* 7. DELETE KEYS */}
            {activeTab === 'delete' && (
              <div className="sg-view-container" style={styles.viewContainer}>
                <div className="sg-banner-row" style={styles.bannerRow}>
                  <div>
                    <h2 style={styles.pageTitle}>
                      {isOwner
                        ? 'Purge License Keys'
                        : isAdmin
                        ? 'Clean Team Expired Keys'
                        : 'Clean Expired Keys'}
                    </h2>
                  </div>
                </div>

                {/* Supabase Free Tier 500MB Storage Health Gauge */}
                {(() => {
                  const estMb = Number((12 + stats.total * 0.02).toFixed(1))
                  const quotaMb = dbHealth?.quotaMb ?? 500
                  const hasMeasuredDb = Boolean(dbHealth && typeof dbHealth.dbMb === 'number')
                  const usedMb = hasMeasuredDb ? dbHealth!.dbMb : estMb
                  const usedPct = hasMeasuredDb
                    ? dbHealth!.usedPercent
                    : Number(Math.min(100, (usedMb / quotaMb) * 100).toFixed(1))
                  const isCritical = usedPct >= 80
                  const isElevated = usedPct >= 50 && usedPct < 80
                  const badgeColor = isCritical ? '#f87171' : isElevated ? '#fbbf24' : '#34d399'
                  const badgeBg = isCritical ? 'rgba(239, 68, 68, 0.15)' : isElevated ? 'rgba(245, 158, 11, 0.15)' : 'rgba(16, 185, 129, 0.15)'
                  const badgeBorder = isCritical ? 'rgba(239, 68, 68, 0.4)' : isElevated ? 'rgba(245, 158, 11, 0.4)' : 'rgba(16, 185, 129, 0.4)'
                  const statusLabel = isCritical ? 'CRITICAL' : isElevated ? 'ELEVATED' : 'HEALTHY'
                  const pctDisplay = usedPct < 5 ? '< 5%' : `${usedPct.toFixed(1)}%`
                  const telemetryLabel = dbHealth?.isLive
                    ? 'Live Postgres telemetry'
                    : hasMeasuredDb
                    ? 'Last known telemetry (cached)'
                    : 'Estimated usage'

                  return (
                    <div
                      className="sg-card-box sg-spotlight-card"
                      style={{
                        background: 'var(--glass-bg)',
                        border: `1px solid ${badgeBorder}`,
                        borderRadius: '16px',
                        padding: '20px 22px',
                        marginBottom: '24px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '12px'
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                          <div style={{ width: '34px', height: '34px', borderRadius: '10px', background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: badgeColor, flexShrink: 0 }}>
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke={badgeColor} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                            </svg>
                          </div>
                          <div>
                            <div style={{ fontSize: '14px', fontWeight: 700, color: '#f8fafc' }}>
                              Database Storage
                            </div>
                            <div style={{ fontSize: '11.5px', color: '#8b9bb0' }}>
                              {telemetryLabel}
                            </div>
                          </div>
                        </div>
                        <span className="sg-mono-num" style={{
                          padding: '4px 11px',
                          borderRadius: '999px',
                          background: badgeBg,
                          border: `1px solid ${badgeBorder}`,
                          color: badgeColor,
                          fontSize: '10.5px',
                          fontWeight: 700,
                          letterSpacing: '0.04em'
                        }}>
                          {statusLabel} · {pctDisplay}
                        </span>
                      </div>
                      <div style={{ width: '100%', height: '6px', background: 'rgba(255, 255, 255, 0.08)', borderRadius: '999px', overflow: 'hidden' }}>
                        <div style={{
                          width: `${Math.min(100, Math.max(3, usedPct))}%`,
                          height: '100%',
                          background: isCritical ? 'linear-gradient(90deg, #ef4444, #f97316)' : 'linear-gradient(90deg, #10b981, var(--accent-core))',
                          borderRadius: '999px'
                        }} />
                      </div>
                      <div className="sg-mono-num" style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11px', color: '#8b9bb0', flexWrap: 'wrap', gap: '6px' }}>
                        <span>
                          {usedMb.toFixed(1)} MB · {dbHealth?.counts?.licenses ?? stats.total} keys · {dbHealth?.counts?.expiredLicenses ?? stats.expired} expired{dbHealth?.counts ? ` · ${dbHealth.counts.activities} logs` : ''}
                        </span>
                        <span>{quotaMb.toFixed(0)} MB limit</span>
                      </div>
                    </div>
                  )
                })()}

                {/* 1-Click Quick Purge Bar & Scoped Form (strictly synchronized to Target Scope / User) */}
                {(() => {
                  const isScopedDeleteUser = Boolean(targetDeleteUser && targetDeleteUser !== '__ALL__')
                  const deleteScopeStats = isScopedDeleteUser
                    ? summarizeLicenseList(
                        keysList.filter((k) => (k.creator_username || '').toLowerCase() === targetDeleteUser.toLowerCase())
                      )
                    : stats
                  const deleteTargetArg = isScopedDeleteUser ? targetDeleteUser : '__ALL__'
                  const deleteScopeTag = isScopedDeleteUser ? ` (@${targetDeleteUser})` : ''
                  const selectedTypeCount =
                    deleteKeyType === 'expired'
                      ? deleteScopeStats.expired
                      : deleteKeyType === 'unused'
                      ? deleteScopeStats.unused
                      : deleteScopeStats.total

                  // Combine visible usersList + any creator usernames present in keysList
                  const seenCreators = new Set<string>()
                  const deleteCreatorOptions: Array<{ username: string; role: string; count: number }> = []
                  for (const u of usersList) {
                    const uLower = String(u?.username || '').trim().toLowerCase()
                    if (!uLower || seenCreators.has(uLower)) continue
                    seenCreators.add(uLower)
                    deleteCreatorOptions.push({
                      username: u.username,
                      role: String(u.role || 'user').toUpperCase(),
                      count: keyCountsByCreator.get(uLower)?.total || 0
                    })
                  }
                  for (const c of uniqueKeyCreators) {
                    const cLower = c.trim().toLowerCase()
                    if (!cLower || seenCreators.has(cLower)) continue
                    seenCreators.add(cLower)
                    deleteCreatorOptions.push({
                      username: c,
                      role: 'SELLER',
                      count: keyCountsByCreator.get(cLower)?.total || 0
                    })
                  }

                  return (
                    <>
                <div className="sg-stat-grid" style={{ ...styles.statGrid, marginBottom: '24px' }}>
                  <div
                    className="sg-stat-card"
                    onClick={() => handleQuickBulkDelete('expired', deleteTargetArg)}
                    style={{
                      ...styles.statCard,
                      cursor: 'pointer',
                      borderColor: 'rgba(239, 68, 68, 0.45)',
                      background: 'linear-gradient(135deg, rgba(239, 68, 68, 0.14) 0%, rgba(13, 17, 26, 0.92) 100%)'
                    }}
                  >
                    <div className="sg-stat-icon-frame" style={{ ...styles.statIconFrame, color: '#ef4444' }}><IconTrash size={16} color="#ef4444" /></div>
                    <div>
                      <div className="sg-stat-num" style={{ ...styles.statNum, color: '#ef4444' }}>{deleteScopeStats.expired}</div>
                      <div className="sg-stat-label" style={{ ...styles.statLabel, color: '#fca5a5', fontWeight: 700 }}>
                        Purge Expired{deleteScopeTag}
                      </div>
                    </div>
                  </div>
                  <div
                    className="sg-stat-card"
                    onClick={() => handleQuickBulkDelete('unused', deleteTargetArg)}
                    style={{
                      ...styles.statCard,
                      cursor: 'pointer',
                      borderColor: 'rgba(234, 179, 8, 0.45)',
                      background: 'linear-gradient(135deg, rgba(234, 179, 8, 0.14) 0%, rgba(13, 17, 26, 0.92) 100%)'
                    }}
                  >
                    <div className="sg-stat-icon-frame" style={{ ...styles.statIconFrame, color: '#eab308' }}><IconTrash size={16} color="#eab308" /></div>
                    <div>
                      <div className="sg-stat-num" style={{ ...styles.statNum, color: '#eab308' }}>{deleteScopeStats.unused}</div>
                      <div className="sg-stat-label" style={{ ...styles.statLabel, color: '#fde047', fontWeight: 700 }}>
                        Purge Unused{deleteScopeTag}
                      </div>
                    </div>
                  </div>
                  {isRootOwner && (
                    <div
                      className="sg-stat-card"
                      onClick={() => handleQuickBulkDelete('all', deleteTargetArg)}
                      style={{
                        ...styles.statCard,
                        cursor: 'pointer',
                        borderColor: 'rgba(220, 38, 38, 0.6)',
                        background: 'linear-gradient(135deg, rgba(220, 38, 38, 0.22) 0%, rgba(13, 17, 26, 0.95) 100%)'
                      }}
                    >
                      <div className="sg-stat-icon-frame" style={{ ...styles.statIconFrame, color: '#ffffff' }}><IconTrash size={16} color="#ffffff" /></div>
                      <div>
                        <div className="sg-stat-num" style={{ ...styles.statNum, color: '#ffffff' }}>{deleteScopeStats.total}</div>
                        <div className="sg-stat-label" style={{ ...styles.statLabel, color: '#fecaca', fontWeight: 800 }}>
                          {isScopedDeleteUser ? `Wipe @${targetDeleteUser} Keys` : 'Wipe All Platform Keys'}
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                <div style={styles.centerCardWrapper}>
                  <div className="sg-management-card" style={styles.managementCard}>
                    <div style={styles.formGroup}>
                      <label style={styles.formLabel}>Scope</label>
                      <RymonSelect
                        value={targetDeleteUser}
                        onChange={(e) => setTargetDeleteUser(e.target.value)}
                        style={styles.selectInput}
                        sheetTitle="Purge Scope"
                      >
                        <option value="__ALL__">
                          {isRootOwner
                            ? `All Users (${stats.total} keys)`
                            : isOwner
                            ? `All Team (${stats.total} keys)`
                            : isAdmin
                            ? `Admin Team (${stats.total} keys)`
                            : `My Keys (${stats.total} keys)`}
                        </option>
                        {(isOwner || isAdmin) &&
                          deleteCreatorOptions.map((u) => (
                            <option key={u.username} value={u.username}>
                              @{u.username} ({u.role} • {u.count} key{u.count === 1 ? '' : 's'})
                            </option>
                          ))}
                      </RymonSelect>
                    </div>

                    <div style={{ ...styles.formGroup, marginTop: '16px' }}>
                      <label style={styles.formLabel}>Key Status</label>
                      <RymonSelect
                        value={deleteKeyType}
                        onChange={(e) => setDeleteKeyType(e.target.value as any)}
                        style={styles.selectInput}
                        sheetTitle="Key Status"
                      >
                        <option value="expired">
                          Expired ({deleteScopeStats.expired})
                        </option>
                        <option value="unused">
                          Unused ({deleteScopeStats.unused})
                        </option>
                        {isRootOwner && (
                          <option value="all">
                            All Keys ({deleteScopeStats.total})
                          </option>
                        )}
                      </RymonSelect>
                    </div>

                    <button
                      onClick={handleApplyDeleteUserKeys}
                      disabled={selectedTypeCount === 0}
                      className="sg-cta-glow"
                      style={{
                        ...styles.submitBtn,
                        marginTop: '24px',
                        width: '100%',
                        background: 'linear-gradient(135deg, #ef4444 0%, #b91c1c 100%)',
                        border: '1px solid rgba(252, 165, 165, 0.38)',
                        boxShadow: '0 10px 24px -6px rgba(239, 68, 68, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.25)',
                        color: '#fff',
                        opacity: selectedTypeCount === 0 ? 0.5 : 1,
                        cursor: selectedTypeCount === 0 ? 'not-allowed' : 'pointer'
                      }}
                    >
                      {isScopedDeleteUser
                        ? `Purge @${targetDeleteUser} (${selectedTypeCount})`
                        : `Purge ${selectedTypeCount} ${deleteKeyType} key${selectedTypeCount === 1 ? '' : 's'}`}
                    </button>
                  </div>
                </div>
                    </>
                  )
                })()}
              </div>
            )}

            {/* 8. EXTEND KEYS */}
            {activeTab === 'extend' && (
              <div className="sg-view-container" style={styles.viewContainer}>
                <div className="sg-banner-row" style={styles.bannerRow}>
                  <div>
                    <h2 style={styles.pageTitle}>Extend Keys</h2>
                  </div>
                </div>

                <div style={styles.centerCardWrapper}>
                  <div className="sg-management-card" style={styles.managementCard}>
                    <div style={styles.formGroup}>
                      <label style={styles.formLabel}>Target Key</label>
                      <RymonSelect
                        value={targetExtendKey}
                        onChange={(e) => setTargetExtendKey(e.target.value)}
                        style={styles.selectInput}
                        sheetTitle="Select Key"
                      >
                        <option value="">Select a key</option>
                        <option value="__ALL__">
                          All Eligible Keys ({keysList.filter((k) => canBulkExtendKeyByDays(k, extendAmount) && (currentUser?.role !== 'reseller' || (k.creator_username || '').toLowerCase() === (currentUser.username || '').toLowerCase())).length} • Active &gt; 3d)
                        </option>
                        {(isOwner || isAdmin) &&
                          uniqueKeyCreators.map((creator) => {
                            const eligibleCount = keysList.filter(
                              (k) =>
                                (k.creator_username || '').toLowerCase() === creator.toLowerCase() &&
                                canBulkExtendKeyByDays(k, extendAmount)
                            ).length
                            if (eligibleCount === 0) return null
                            return (
                              <option key={`__USER__:${creator}`} value={`__USER__:${creator}`}>
                                @{creator} ({eligibleCount} • Active &gt; 3d)
                              </option>
                            )
                          })}
                        {keysList.map((k) => (
                          <option key={k.license_key} value={k.license_key}>
                            {k.license_key} ({k.plan_duration} • @{k.creator_username})
                          </option>
                        ))}
                      </RymonSelect>
                    </div>

                    <div style={{ ...styles.formGroup, marginTop: '16px' }}>
                      <label style={styles.formLabel}>Days to Add</label>
                      <RymonSelect
                        value={extendAmount}
                        onChange={(e) => setExtendAmount(Math.min(30, Math.max(1, parseInt(e.target.value) || 1)))}
                        style={styles.selectInput}
                        sheetTitle="Days to Add"
                      >
                        <option value="1">1 Day</option>
                        <option value="3">3 Days</option>
                        <option value="7">7 Days</option>
                        <option value="15">15 Days</option>
                        <option value="30">30 Days</option>
                      </RymonSelect>
                    </div>

                    {/* Live Extension Cost Preview */}
                    {(() => {
                      const selectedKeyObj = keysList.find((k) => k.license_key === targetExtendKey)
                      const isBulkAll = targetExtendKey === '__ALL__'
                      const isBulkUser = targetExtendKey.startsWith('__USER__:')
                      const bulkUserTarget = isBulkUser ? targetExtendKey.slice('__USER__:'.length).trim().toLowerCase() : ''
                      const creatorFilter =
                        currentUser?.role === 'reseller'
                          ? currentUser.username
                          : isBulkUser
                          ? bulkUserTarget
                          : undefined
                      const activeTargets = keysList.filter((k) => {
                        if (!canBulkExtendKeyByDays(k, extendAmount)) return false
                        if (creatorFilter && (k.creator_username || '').toLowerCase() !== creatorFilter.toLowerCase()) return false
                        return true
                      })
                      const singleCost = calculateExtensionCost(
                        extendAmount,
                        currentUser?.username,
                        selectedKeyObj?.devices_max || 1,
                        currentUser?.role,
                        selectedKeyObj?.plan_duration,
                        selectedKeyObj?.game
                      )
                      const bulkCost = activeTargets.reduce(
                        (sum, k) =>
                          sum +
                          calculateExtensionCost(
                            extendAmount,
                            currentUser?.username,
                            k.devices_max || 1,
                            currentUser?.role,
                            k.plan_duration,
                            k.game
                          ),
                        0
                      )
                      const finalCost = isOwner ? 0 : (isBulkAll || isBulkUser) ? bulkCost : targetExtendKey ? singleCost : 0
                      const actorWallet = walletBalance ?? currentUser?.balance ?? 0
                      const isInsufficient = !isOwner && finalCost > actorWallet

                      return (
                        <div
                          style={{
                            marginTop: '18px',
                            padding: '12px 14px',
                            borderRadius: '12px',
                            background: 'rgba(5, 3, 11, 0.72)',
                            border: '1px solid var(--accent-rim)',
                            boxShadow: '0 6px 18px -10px var(--accent-glow), inset 0 1px 0 rgba(255, 255, 255, 0.1)',
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            flexWrap: 'wrap',
                            gap: '8px'
                          }}
                        >
                          <div style={{ fontSize: '12px', color: '#8b9bb0', fontWeight: 600 }}>
                            {isOwner ? 'Owner Cost' : 'Wallet Deduction'}
                          </div>
                          <div
                            className="sg-mono-num"
                            style={{
                              fontSize: '14px',
                              fontWeight: 700,
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '8px',
                              color: isOwner ? 'var(--accent-bright)' : isInsufficient ? '#ef4444' : '#05df72'
                            }}
                          >
                            {isOwner ? (
                              <>
                                <span>₹0</span>
                                <span style={{ fontSize: '10px', fontWeight: 700, color: '#05df72', background: 'rgba(5, 223, 114, 0.12)', border: '1px solid rgba(5, 223, 114, 0.28)', borderRadius: '999px', padding: '2px 7px' }}>FREE</span>
                              </>
                            ) : targetExtendKey ? (
                              `₹${finalCost.toLocaleString('en-IN')} · Bal ₹${actorWallet.toLocaleString('en-IN')}`
                            ) : (
                              '—'
                            )}
                          </div>
                        </div>
                      )
                    })()}

                    <button
                      onClick={handleApplyExtendKey}
                      disabled={extendLoading || bulkExtendBusy || !targetExtendKey}
                      className="sg-cta-glow"
                      style={{
                        ...styles.submitBtn,
                        marginTop: '20px',
                        width: '100%',
                        opacity: extendLoading || bulkExtendBusy || !targetExtendKey ? 0.5 : 1,
                        cursor: extendLoading || bulkExtendBusy || !targetExtendKey ? 'not-allowed' : 'pointer'
                      }}
                    >
                      {extendLoading || bulkExtendBusy ? 'Extending...' : 'Extend Expiration'}
                    </button>
                  </div>
                </div>
              </div>
            )}



            {/* 9. PRICING & ADVANCE SYSTEM */}
            {activeTab === 'advance' && (
              <div className="sg-view-container" style={styles.viewContainer}>
                <div className="sg-banner-row" style={styles.bannerRow}>
                  <div>
                    <h2 style={styles.pageTitle}>
                      {isRootOwner ? 'Pricing & Policies' : isOwner ? 'Downline Pricing' : 'Reseller Pricing'}
                    </h2>
                  </div>
                  <span style={styles.cyanMiniBadge}>{isRootOwner ? 'PRICING' : isOwner ? 'OWNER' : 'RESELLER'}</span>
                </div>

                {/* Pricing Grid: Global Default (Root Owner) / Wholesale Rates (Partner Owner/Admin) vs Target Individual */}
                <div className="sg-dual-grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(310px, 100%), 1fr))', gap: '20px', marginBottom: '24px' }}>
                  {isRootOwner ? (
                    /* Card 1 (Owner): Global Default OR Per-App Key Prices */
                    <div className="sg-card-box" style={styles.cardBox}>
                      <div className="sg-card-header-wrap" style={styles.cardHeader}>
                        <h4>
                          {pricingAppTarget
                            ? `App Rates · ${pricingAppTarget}`
                            : 'Default Key Rates'}
                        </h4>
                        <span style={styles.cyanMiniBadge}>
                          {pricingAppTarget ? 'APP RATE' : 'GLOBAL'}
                        </span>
                      </div>

                      <form onSubmit={handleSaveGlobalDefaultPrices} style={{ marginTop: '14px' }}>
                        <div style={{ ...styles.formGroup, marginBottom: '12px' }}>
                          <label style={styles.formLabel}>Target</label>
                          <RymonSelect
                            value={pricingAppTarget}
                            disabled={pricingBusy}
                            onChange={(e) => handleSelectPricingAppTarget(e.target.value)}
                            style={styles.selectInput}
                            sheetTitle="Rate Target"
                          >
                            <option value="">Global Default</option>
                            {registeredApps.map((app) => {
                              const hasAppRate = Boolean(getAppPriceMap(app.name))
                              return (
                                <option key={app.id || app.name} value={app.name}>
                                  {app.name} {hasAppRate ? '(Custom)' : '(Global)'}
                                </option>
                              )
                            })}
                          </RymonSelect>
                        </div>

                        <div className="sg-form-grid-2col" style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '12px' }}>
                          {Object.keys(DEFAULT_KEY_PRICES).map((plan) => (
                            <div key={plan} style={styles.formGroup}>
                              <label style={styles.formLabel}>{plan.toUpperCase()} (₹)</label>
                              <input
                                type="number"
                                min="0"
                                step="1"
                                value={globalPrices[plan] ?? DEFAULT_KEY_PRICES[plan]}
                                onChange={(e) =>
                                  setGlobalPrices({
                                    ...globalPrices,
                                    [plan]: Math.max(0, parseInt(e.target.value) || 0)
                                  })
                                }
                                style={styles.keyInput}
                                required
                              />
                            </div>
                          ))}
                        </div>

                        <div className="sg-flex-wrap-mobile" style={{ display: 'flex', gap: '10px', marginTop: '18px' }}>
                          <button
                            type="submit"
                            disabled={pricingBusy}
                            className="sg-cta-glow"
                            style={{
                              ...styles.submitBtn,
                              flex: 1,
                              fontWeight: 800,
                              opacity: pricingBusy ? 0.65 : 1,
                              cursor: pricingBusy ? 'not-allowed' : 'pointer'
                            }}
                          >
                            {pricingBusy
                              ? 'Saving...'
                              : pricingAppTarget
                              ? `Save ${pricingAppTarget} Rates`
                              : 'Save Default Rates'}
                          </button>
                          <button
                            type="button"
                            disabled={pricingBusy}
                            onClick={handleResetGlobalDefaultPrices}
                            style={{
                              padding: '10px 14px',
                              borderRadius: '10px',
                              background: 'rgba(148, 163, 184, 0.12)',
                              border: '1px solid rgba(148, 163, 184, 0.3)',
                              color: '#cbd5e1',
                              fontWeight: 700,
                              fontSize: '12px',
                              cursor: pricingBusy ? 'not-allowed' : 'pointer',
                              opacity: pricingBusy ? 0.65 : 1
                            }}
                          >
                            {pricingAppTarget ? '↺ Use Global' : '↺ Reset'}
                          </button>
                        </div>
                      </form>
                    </div>
                  ) : (
                    /* Card 1 (Admin/Reseller): Wholesale rates per permitted app + 40% Customer Suggested Price */
                    <div className="sg-card-box" style={styles.cardBox}>
                      <div className="sg-card-header-wrap" style={styles.cardHeader}>
                        <h4>{isOwner ? 'Base Key Rates' : isAdmin ? 'Wholesale Rates' : 'Key Rates'}</h4>
                        <span style={styles.cyanMiniBadge}>{isOwner ? 'REFERENCE' : 'YOUR COST'}</span>
                      </div>

                      {permittedGenApps.length > 0 && (
                        <div style={{ ...styles.formGroup, marginTop: '12px' }}>
                          <label style={styles.formLabel}>Application</label>
                          <RymonSelect
                            value={pricingAppTarget && permittedGenApps.some((a) => a.name.toLowerCase() === pricingAppTarget.toLowerCase()) ? pricingAppTarget : permittedGenApps[0].name}
                            onChange={(e) => setPricingAppTarget(e.target.value)}
                            style={styles.selectInput}
                            sheetTitle="Application"
                          >
                            {permittedGenApps.map((app) => (
                              <option key={app.id || app.name} value={app.name}>
                                {app.name}
                              </option>
                            ))}
                          </RymonSelect>
                        </div>
                      )}

                      {/* Column headers */}
                      <div className="sg-pricing-rate-grid" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '8px', marginTop: '14px', marginBottom: '6px', padding: '0 4px' }}>
                        <span style={{ fontSize: '10px', color: '#475569', fontWeight: 700, textTransform: 'uppercase' }}>Plan</span>
                        <span style={{ fontSize: '10px', color: '#05df72', fontWeight: 700, textTransform: 'uppercase', textAlign: 'center' }}>Your Cost</span>
                        <span style={{ fontSize: '10px', color: '#facc15', fontWeight: 700, textTransform: 'uppercase', textAlign: 'center' }}>Customer Price</span>
                      </div>

                      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        {Object.keys(DEFAULT_KEY_PRICES).map((plan) => {
                          const inspectApp =
                            (pricingAppTarget && permittedGenApps.some((a) => a.name.toLowerCase() === pricingAppTarget.toLowerCase())
                              ? pricingAppTarget
                              : permittedGenApps[0]?.name) || PRIMARY_APP_NAME
                          const cost = getEffectivePriceMap(currentUser?.username, currentUser?.role, inspectApp)[plan] ?? DEFAULT_KEY_PRICES[plan]
                          const customerPrice = Math.ceil(cost * 1.4)
                          return (
                            <div
                              key={plan}
                              className="sg-pricing-rate-grid"
                              style={{
                                display: 'grid', gridTemplateColumns: '1fr 1fr 1fr',
                                gap: '8px', alignItems: 'center',
                                padding: '9px 12px', borderRadius: '10px',
                                background: 'rgba(5, 3, 11, 0.72)',
                                border: '1px solid rgba(255,255,255,0.08)'
                              }}
                            >
                              <span style={{ fontSize: '12px', color: '#94a3b8', fontWeight: 700 }}>{plan}</span>
                              <span className="sg-mono-num" style={{ fontSize: '14px', color: '#05df72', fontWeight: 800, textAlign: 'center' }}>₹{cost}</span>
                              <span className="sg-mono-num" style={{ fontSize: '14px', color: 'var(--accent-bright)', fontWeight: 800, textAlign: 'center' }}>₹{customerPrice}</span>
                            </div>
                          )
                        })}
                      </div>

                      <div style={{ marginTop: '12px', padding: '8px 12px', borderRadius: '8px', background: 'rgba(250,204,21,0.07)', border: '1px solid rgba(250,204,21,0.2)', fontSize: '11px', color: '#a16207' }}>
                        <span style={{ fontSize: '11px', color: '#8b9bb0' }}>Suggested retail pricing.</span>
                      </div>
                    </div>
                  )}

                  {/* Card 2: Target Individual Custom Price Override (Owner & Admin only) */}
                  {(isOwner || isAdmin) && (
                    <div className="sg-card-box" style={styles.cardBox}>
                    <div className="sg-card-header-wrap" style={styles.cardHeader}>
                      <h4>User Rate Override</h4>
                      <span
                        style={{
                          ...styles.cyanMiniBadge,
                          background: 'var(--accent-soft)',
                          borderColor: 'var(--accent-rim)',
                          color: 'var(--accent-bright)'
                        }}
                      >
                        {isOwner ? 'INDIVIDUAL' : 'DOWNLINE'}
                      </span>
                    </div>

                    <form onSubmit={handleSaveIndividualUserPrices} style={{ marginTop: '14px' }}>
                      <div className="sg-form-grid-2col" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '10px' }}>
                        <div style={styles.formGroup}>
                          <label style={styles.formLabel}>
                            {isOwner ? 'Account' : 'Reseller'}
                          </label>
                          <RymonSelect
                            value={targetPriceUser}
                            onChange={(e) => handleSelectTargetPriceUser(e.target.value, targetPriceAppScope)}
                            style={styles.selectInput}
                            sheetTitle="Select Account"
                            required
                          >
                            <option value="">Choose account</option>
                            {usersList
                              .filter((u) =>
                                isOwner
                                  ? u.role !== 'owner'
                                  : u.role === 'reseller' && (u.username || '').toLowerCase() !== (currentUser?.username || '').toLowerCase()
                              )
                              .map((u) => {
                                const hasCustom = Object.keys(allCustomUserMaps).some(
                                  (k) => k.toLowerCase() === (u.username || '').toLowerCase() || k.toLowerCase().startsWith((u.username || '').toLowerCase() + '::')
                                )
                                return (
                                  <option key={u.id} value={u.username}>
                                    @{u.username} ({String(u.role || 'user').toUpperCase()} • {hasCustom ? 'Custom' : 'Default'})
                                  </option>
                                )
                              })}
                          </RymonSelect>
                        </div>

                        <div style={styles.formGroup}>
                          <label style={styles.formLabel}>App Scope</label>
                          <RymonSelect
                            value={targetPriceAppScope}
                            onChange={(e) => handleSelectTargetPriceUser(targetPriceUser, e.target.value)}
                            style={styles.selectInput}
                            sheetTitle="App Scope"
                          >
                            <option value="">Default Rate</option>
                            {registeredApps.map((app) => (
                              <option key={app.id || app.name} value={app.name}>
                                {app.name}
                              </option>
                            ))}
                          </RymonSelect>
                        </div>
                      </div>

                      <div className="sg-form-grid-2col" style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '12px', marginTop: '12px' }}>
                        {Object.keys(DEFAULT_KEY_PRICES).map((plan) => (
                          <div key={plan} style={styles.formGroup}>
                            <label style={styles.formLabel}>{plan.toUpperCase()} (₹)</label>
                            <input
                              type="number"
                              min="0"
                              step="1"
                              value={customUserPrices[plan] ?? globalPrices[plan] ?? DEFAULT_KEY_PRICES[plan]}
                              onChange={(e) =>
                                setCustomUserPrices({
                                  ...customUserPrices,
                                  [plan]: Math.max(0, parseInt(e.target.value) || 0)
                                })
                              }
                              style={styles.keyInput}
                              required
                            />
                          </div>
                        ))}
                      </div>

                      <div className="sg-flex-wrap-mobile" style={{ display: 'flex', gap: '10px', marginTop: '18px' }}>
                        <button
                          type="submit"
                          className="sg-cta-glow"
                          style={{
                            ...styles.submitBtn,
                            flex: 1,
                            fontWeight: 800
                          }}
                        >
                          Save Rate {targetPriceUser ? `for @${targetPriceUser}` : ''}
                        </button>
                        {targetPriceUser && getUserCustomPriceMap(targetPriceAppScope ? `${targetPriceUser}::${targetPriceAppScope.toLowerCase()}` : targetPriceUser) && (
                          <button
                            type="button"
                            onClick={() => handleClearIndividualUserPrices(targetPriceUser, targetPriceAppScope)}
                            style={{
                              padding: '10px 14px',
                              borderRadius: '10px',
                              background: 'rgba(239, 68, 68, 0.15)',
                              border: '1px solid rgba(239, 68, 68, 0.4)',
                              color: '#ef4444',
                              fontWeight: 700,
                              fontSize: '12px',
                              cursor: 'pointer'
                            }}
                          >
                            Use Default
                          </button>
                        )}
                      </div>
                    </form>

                    {/* Active Individual Overrides Summary */}
                    {Object.keys(allCustomUserMaps).length > 0 && (
                      <div style={{ marginTop: '16px', paddingTop: '12px', borderTop: '1px solid rgba(255,255,255,0.06)' }}>
                        <div style={{ fontSize: '11px', fontWeight: 700, color: '#94a3b8', marginBottom: '8px' }}>
                          ACTIVE CUSTOM OVERRIDES:
                        </div>
                        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                          {Object.entries(allCustomUserMaps)
                            .filter(([rawKey]) => {
                              const baseUname = rawKey.split('::')[0]
                              return (
                                isRootOwner ||
                                usersList.some(
                                  (u) =>
                                    (u.username || '').toLowerCase() === (baseUname || '').toLowerCase() &&
                                    (isOwner ? u.role !== 'owner' : u.role === 'reseller') &&
                                    (u.username || '').toLowerCase() !== (currentUser?.username || '').toLowerCase()
                                )
                              )
                            })
                            .map(([rawKey, pmap]) => {
                              const [uname, scopedApp] = rawKey.split('::')
                              return (
                                <div
                                  key={rawKey}
                                  onClick={() => handleSelectTargetPriceUser(uname, scopedApp || '')}
                                  style={{
                                    padding: '5px 10px',
                                    borderRadius: '8px',
                                    background: 'var(--accent-soft)',
                                    border: '1px solid var(--accent-rim)',
                                    color: 'var(--accent-bright)',
                                    fontSize: '11px',
                                    fontWeight: 700,
                                    cursor: 'pointer',
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: '6px'
                                  }}
                                >
                                  <span>
                                    @{uname}
                                    {scopedApp ? ` · ${scopedApp}` : ''} · 1D ₹{pmap['1 Day']} · 30D ₹{pmap['30 Days']}
                                  </span>
                                </div>
                              )
                            })}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>

                {isRootOwner && (
                  <>
                    <div className="sg-card-box" style={styles.cardBox}>
                      <div className="sg-card-header-wrap" style={styles.cardHeader}>
                        <h4>Single Device Login</h4>
                        <span style={styles.cyanMiniBadge}>POLICY</span>
                      </div>

                      <div className="sg-setting-row" style={styles.settingToggleRow}>
                        <div>
                          <div style={styles.settingTitle}>Admin (Level 2)</div>
                          <div style={styles.settingSub}>Lock keys generated by Admins to 1 device</div>
                        </div>
                        <div
                          onClick={() =>
                            handleSaveSecurityPolicy({
                              admin_single_device_only: !(securityPolicy.admin_single_device_only ?? false)
                            })
                          }
                          style={{
                            ...styles.switchPill,
                            background: securityPolicy.admin_single_device_only ? 'var(--accent-core)' : 'rgba(255,255,255,0.12)'
                          }}
                        >
                          <div
                            style={{
                              ...styles.switchKnob,
                              transform: securityPolicy.admin_single_device_only ? 'translateX(20px)' : 'translateX(0)'
                            }}
                          />
                        </div>
                      </div>

                      <div className="sg-setting-row" style={styles.settingToggleRow}>
                        <div>
                          <div style={styles.settingTitle}>Reseller (Level 3)</div>
                          <div style={styles.settingSub}>Lock keys generated by Resellers to 1 device</div>
                        </div>
                        <div
                          onClick={() => {
                            const isCurrentlyLocked = (securityPolicy.reseller_max_devices_limit ?? 1) === 1
                            handleSaveSecurityPolicy({
                              reseller_max_devices_limit: isCurrentlyLocked ? 2 : 1
                            })
                          }}
                          style={{
                            ...styles.switchPill,
                            background: (securityPolicy.reseller_max_devices_limit ?? 1) === 1 ? 'var(--accent-core)' : 'rgba(255,255,255,0.12)'
                          }}
                        >
                          <div
                            style={{
                              ...styles.switchKnob,
                              transform: (securityPolicy.reseller_max_devices_limit ?? 1) === 1 ? 'translateX(20px)' : 'translateX(0)'
                            }}
                          />
                        </div>
                      </div>
                    </div>

                    <div className="sg-card-box sg-spotlight-card" style={{ ...styles.cardBox, marginTop: '20px' }}>
                      <div className="sg-card-header-wrap" style={styles.cardHeader}>
                        <h4>Trial Key Access</h4>
                        <span style={styles.cyanMiniBadge}>PERMISSIONS</span>
                      </div>

                      <div className="sg-setting-row" style={styles.settingToggleRow}>
                        <div>
                          <div style={styles.settingTitle}>Admin (Level 2)</div>
                          <div style={styles.settingSub}>Allow Admins to generate trial keys</div>
                        </div>
                        <div
                          onClick={() =>
                            handleSaveSecurityPolicy({
                              allow_admin_trial_keys: !(securityPolicy.allow_admin_trial_keys ?? true)
                            })
                          }
                          style={{
                            ...styles.switchPill,
                            background: (securityPolicy.allow_admin_trial_keys ?? true) ? 'var(--accent-core)' : 'rgba(255,255,255,0.12)'
                          }}
                        >
                          <div
                            style={{
                              ...styles.switchKnob,
                              transform: (securityPolicy.allow_admin_trial_keys ?? true) ? 'translateX(20px)' : 'translateX(0)'
                            }}
                          />
                        </div>
                      </div>

                      <div className="sg-setting-row" style={styles.settingToggleRow}>
                        <div>
                          <div style={styles.settingTitle}>Reseller (Level 3)</div>
                          <div style={styles.settingSub}>Allow Resellers to generate trial keys</div>
                        </div>
                        <div
                          onClick={() =>
                            handleSaveSecurityPolicy({
                              allow_reseller_trial_keys: !(securityPolicy.allow_reseller_trial_keys ?? false)
                            })
                          }
                          style={{
                            ...styles.switchPill,
                            background: securityPolicy.allow_reseller_trial_keys ? 'var(--accent-core)' : 'rgba(255,255,255,0.12)'
                          }}
                        >
                          <div
                            style={{
                              ...styles.switchKnob,
                              transform: securityPolicy.allow_reseller_trial_keys ? 'translateX(20px)' : 'translateX(0)'
                            }}
                          />
                        </div>
                      </div>
                    </div>

                    {/* Multi-App Generation & Role Key Restrictions */}
                    <div className="sg-card-box sg-spotlight-card" style={{ ...styles.cardBox, marginTop: '20px' }}>
                      <div className="sg-card-header-wrap" style={styles.cardHeader}>
                        <h4>App Permissions</h4>
                        <span style={styles.cyanMiniBadge}>
                          ACCESS
                        </span>
                      </div>

                      <div className="sg-setting-row" style={styles.settingToggleRow}>
                        <div>
                          <div style={styles.settingTitle}>Reseller Custom Apps</div>
                          <div style={styles.settingSub}>
                            Restricts resellers to the primary app when off.
                          </div>
                        </div>
                        <div
                          onClick={() =>
                            handleSaveSecurityPolicy({
                              allow_reseller_custom_apps: !securityPolicy.allow_reseller_custom_apps
                            })
                          }
                          style={{
                            ...styles.switchPill,
                            background: securityPolicy.allow_reseller_custom_apps
                              ? '#05df72'
                              : 'rgba(255,255,255,0.12)'
                          }}
                        >
                          <div
                            style={{
                              ...styles.switchKnob,
                              transform: securityPolicy.allow_reseller_custom_apps
                                ? 'translateX(20px)'
                                : 'translateX(0)'
                            }}
                          />
                        </div>
                      </div>

                      <div className="sg-setting-row" style={styles.settingToggleRow}>
                        <div>
                          <div style={styles.settingTitle}>Admin Custom Apps</div>
                          <div style={styles.settingSub}>
                            Allow admins to create keys for custom apps.
                          </div>
                        </div>
                        <div
                          onClick={() =>
                            handleSaveSecurityPolicy({
                              allow_admin_custom_apps: !(securityPolicy.allow_admin_custom_apps ?? true)
                            })
                          }
                          style={{
                            ...styles.switchPill,
                            background: (securityPolicy.allow_admin_custom_apps ?? true)
                              ? 'var(--accent-core)'
                              : 'rgba(255,255,255,0.12)'
                          }}
                        >
                          <div
                            style={{
                              ...styles.switchKnob,
                              transform: (securityPolicy.allow_admin_custom_apps ?? true)
                                ? 'translateX(20px)'
                                : 'translateX(0)'
                            }}
                          />
                        </div>
                      </div>

                      <div className="sg-setting-row sg-setting-select-row" style={styles.settingToggleRow}>
                        <div>
                          <div style={styles.settingTitle}>Reseller Max Devices Cap (Anti-Sharing)</div>
                          <div style={styles.settingSub}>
                            Limits how many device HWIDs a Reseller key can bind (forces single device per license)
                          </div>
                        </div>
                        <RymonSelect
                          value={securityPolicy.reseller_max_devices_limit ?? 1}
                          onChange={(e) =>
                            handleSaveSecurityPolicy({
                              reseller_max_devices_limit: parseInt(e.target.value) || 1
                            })
                          }
                          style={{
                            ...styles.selectInput,
                            width: 'auto',
                            padding: '8px 14px',
                            fontSize: '12px',
                            fontWeight: 800
                          }}
                        >
                          <option value={1}>1 Device (Strict)</option>
                          <option value={2}>2 Devices</option>
                          <option value={5}>5 Devices</option>
                          <option value={300}>300 Devices</option>
                        </RymonSelect>
                      </div>

                      <div className="sg-setting-row sg-setting-select-row" style={styles.settingToggleRow}>
                        <div>
                          <div style={styles.settingTitle}>Reseller Max Bulk Minting Limit</div>
                          <div style={styles.settingSub}>
                            Maximum quantity of keys a Reseller can generate in a single batch
                          </div>
                        </div>
                        <RymonSelect
                          value={securityPolicy.reseller_max_bulk_limit ?? 10}
                          onChange={(e) =>
                            handleSaveSecurityPolicy({
                              reseller_max_bulk_limit: parseInt(e.target.value) || 10
                            })
                          }
                          style={{
                            ...styles.selectInput,
                            width: 'auto',
                            padding: '8px 14px',
                            fontSize: '12px',
                            fontWeight: 800
                          }}
                        >
                          <option value={1}>1 Key</option>
                          <option value={5}>5 Keys</option>
                          <option value={10}>10 Keys</option>
                          <option value={20}>20 Keys</option>
                          <option value={50}>50 Keys</option>
                        </RymonSelect>
                      </div>

                    </div>

                    {/* Sovereign Anti-Sharing, Reseller Expiry & APK Force-Update Policy */}
                    <div className="sg-card-box" style={{ ...styles.cardBox, marginTop: '20px' }}>
                      <div className="sg-card-header-wrap" style={styles.cardHeader}>
                        <div>
                          <h4>Security &amp; Device Policies</h4>
                          <div style={{ fontSize: '11px', color: '#94a3b8', marginTop: '2px' }}>
                            Hardware unbinding limits, downstream expiration rules, and client build enforcement
                          </div>
                        </div>
                        <span
                          style={{
                            ...styles.cyanMiniBadge,
                            background: 'rgba(5, 223, 114, 0.16)',
                            color: '#05df72',
                            border: '1px solid rgba(5, 223, 114, 0.35)'
                          }}
                        >
                          DEVICE POLICIES
                        </span>
                      </div>

                      {/* Section: Hardware Unbind Limits */}
                      <div style={{
                        fontSize: '10px',
                        fontWeight: 800,
                        letterSpacing: '0.1em',
                        color: '#64748b',
                        textTransform: 'uppercase',
                        padding: '12px 0 6px 0',
                        marginTop: '6px',
                        borderBottom: '1px solid rgba(255, 255, 255, 0.05)'
                      }}>
                        Device Unbind Limits (Anti-Sharing)
                      </div>

                      <div className="sg-setting-row sg-setting-select-row" style={styles.settingToggleRow}>
                        <div>
                          <div style={styles.settingTitle}>Client Self-Service Daily HWID Reset Limit</div>
                          <div style={styles.settingSub}>
                            Controls how many times end-customers can unbind their key on greenvest.shop per 24 hours without contacting a seller
                          </div>
                        </div>
                        <RymonSelect
                          value={securityPolicy.client_hwid_limit_per_day ?? 1}
                          onChange={(e) => {
                            const val = parseInt(e.target.value)
                            handleSaveSecurityPolicy({
                              client_hwid_limit_per_day: val,
                              allow_client_self_reset: val > 0
                            })
                          }}
                          style={{
                            ...styles.selectInput,
                            width: 'auto',
                            padding: '8px 14px',
                            fontSize: '12px',
                            fontWeight: 800
                          }}
                        >
                          <option value={0}>Disabled (Seller only)</option>
                          <option value={1}>1 / day (Strict)</option>
                          <option value={2}>2 / day</option>
                          <option value={3}>3 / day</option>
                        </RymonSelect>
                      </div>

                      <div className="sg-setting-row sg-setting-select-row" style={styles.settingToggleRow}>
                        <div>
                          <div style={styles.settingTitle}>Reseller Daily HWID Reset Limit (Per Key)</div>
                          <div style={styles.settingSub}>
                            Prevents Resellers from resetting 1 key across multiple buyers all day (Owner &amp; Admin remain unlimited)
                          </div>
                        </div>
                        <RymonSelect
                          value={securityPolicy.reseller_hwid_limit_per_day >= 999 ? 0 : securityPolicy.reseller_hwid_limit_per_day}
                          onChange={(e) =>
                            handleSaveSecurityPolicy({
                              reseller_hwid_limit_per_day: parseInt(e.target.value, 10) || 0
                            })
                          }
                          style={{
                            ...styles.selectInput,
                            width: 'auto',
                            padding: '8px 14px',
                            fontSize: '12px',
                            fontWeight: 800
                          }}
                        >
                          <option value={1}>1 / day (Strict)</option>
                          <option value={2}>2 / day</option>
                          <option value={3}>3 / day</option>
                          <option value={5}>5 / day</option>
                          <option value={0}>Unlimited</option>
                        </RymonSelect>
                      </div>

                      {/* Section: Reseller Subscription Rules */}
                      <div style={{
                        fontSize: '10px',
                        fontWeight: 800,
                        letterSpacing: '0.1em',
                        color: '#64748b',
                        textTransform: 'uppercase',
                        padding: '16px 0 6px 0',
                        marginTop: '8px',
                        borderBottom: '1px solid rgba(255, 255, 255, 0.05)'
                      }}>
                        Reseller Subscription Rules
                      </div>

                      <div className="sg-setting-row" style={styles.settingToggleRow}>
                        <div>
                          <div style={styles.settingTitle}>Auto-Pause Customer Keys When Reseller Subscription Expires</div>
                          <div style={styles.settingSub}>
                            Automatically freezes all active keys of an expired Reseller until they renew their 30D/60D subscription
                          </div>
                        </div>
                        <div
                          onClick={() =>
                            handleSaveSecurityPolicy({
                              auto_pause_keys_on_reseller_expiry: !securityPolicy.auto_pause_keys_on_reseller_expiry
                            })
                          }
                          style={{
                            ...styles.switchPill,
                            background: securityPolicy.auto_pause_keys_on_reseller_expiry
                              ? '#05df72'
                              : 'rgba(30,36,50,0.8)'
                          }}
                        >
                          <div
                            style={{
                              ...styles.switchKnob,
                              transform: securityPolicy.auto_pause_keys_on_reseller_expiry
                                ? 'translateX(20px)'
                                : 'translateX(0)'
                            }}
                          />
                        </div>
                      </div>

                      <div className="sg-form-grid-2col" style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '12px', marginTop: '14px' }}>
                        <div style={styles.formGroup}>
                          <label style={styles.formLabel}>ADMIN 30D RESELLER RENEWAL FEE (₹)</label>
                          <input
                            type="number"
                            min="0"
                            step="50"
                            value={securityPolicy.admin_sub_renew_fee_30d}
                            onChange={(e) =>
                              setSecurityPolicy({
                                ...securityPolicy,
                                admin_sub_renew_fee_30d: Math.max(0, parseInt(e.target.value) || 0)
                              })
                            }
                            style={styles.keyInput}
                          />
                        </div>
                        <div style={styles.formGroup}>
                          <label style={styles.formLabel}>ADMIN 60D RESELLER RENEWAL FEE (₹)</label>
                          <input
                            type="number"
                            min="0"
                            step="50"
                            value={securityPolicy.admin_sub_renew_fee_60d}
                            onChange={(e) =>
                              setSecurityPolicy({
                                ...securityPolicy,
                                admin_sub_renew_fee_60d: Math.max(0, parseInt(e.target.value) || 0)
                              })
                            }
                            style={styles.keyInput}
                          />
                        </div>
                      </div>

                      {/* Section: APK Distribution & Target Build */}
                      <div style={{
                        fontSize: '10px',
                        fontWeight: 800,
                        letterSpacing: '0.1em',
                        color: '#64748b',
                        textTransform: 'uppercase',
                        padding: '16px 0 6px 0',
                        marginTop: '8px',
                        borderBottom: '1px solid rgba(255, 255, 255, 0.05)'
                      }}>
                        Application Distribution &amp; Target Build
                      </div>

                      <div className="sg-setting-row" style={{ ...styles.settingToggleRow, marginTop: '10px' }}>
                        <div>
                          <div style={styles.settingTitle}>Force Version Check</div>
                          <div style={styles.settingSub}>
                            Blocks builds older than v{securityPolicy.apk_min_version || securityPolicy.apk_latest_version || '1.0.0'}.
                          </div>
                        </div>
                        <div
                          onClick={() =>
                            handleSaveSecurityPolicy(
                              {
                                apk_force_update: !securityPolicy.apk_force_update
                              },
                              true
                            )
                          }
                          style={{
                            ...styles.switchPill,
                            background: securityPolicy.apk_force_update ? 'var(--accent-core)' : 'rgba(255,255,255,0.12)'
                          }}
                        >
                          <div
                            style={{
                              ...styles.switchKnob,
                              transform: securityPolicy.apk_force_update ? 'translateX(20px)' : 'translateX(0)'
                            }}
                          />
                        </div>
                      </div>

                      <div className="sg-form-grid-2col" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px', marginTop: '12px' }}>
                        <div style={styles.formGroup}>
                          <label style={styles.formLabel}>LATEST / TARGET VERSION</label>
                          <input
                            type="text"
                            value={securityPolicy.apk_latest_version}
                            onChange={(e) =>
                              setSecurityPolicy({
                                ...securityPolicy,
                                apk_latest_version: e.target.value
                              })
                            }
                            placeholder="1.0.0"
                            style={styles.keyInput}
                          />
                        </div>
                        <div style={styles.formGroup}>
                          <label style={styles.formLabel}>MIN ALLOWED VERSION</label>
                          <input
                            type="text"
                            value={securityPolicy.apk_min_version}
                            onChange={(e) =>
                              setSecurityPolicy({
                                ...securityPolicy,
                                apk_min_version: e.target.value
                              })
                            }
                            placeholder="1.0.0"
                            style={styles.keyInput}
                          />
                        </div>
                      </div>

                      <div style={{ ...styles.formGroup, marginTop: '8px' }}>
                        <label style={styles.formLabel}>RELEASE NOTES / UPDATE BANNER</label>
                        <input
                          type="text"
                          value={securityPolicy.apk_release_notes}
                          onChange={(e) =>
                            setSecurityPolicy({
                              ...securityPolicy,
                              apk_release_notes: e.target.value
                            })
                          }
                          placeholder="True Web Sync + Heartbeat Online Status"
                          style={styles.keyInput}
                        />
                        <div style={{ fontSize: '10.5px', color: '#64748b', marginTop: '4px' }}>
                          Min &lt; Latest lets old + new run together; set Min = Latest (Force ON) to stop older builds. Edge cache syncs in ~120s with 0 extra DB calls.
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => {
                          const committed = committedSecurityPolicyRef.current
                          const versionDraftChanged =
                            Boolean(securityPolicy.apk_force_update) !== Boolean(committed.apk_force_update) ||
                            String(securityPolicy.apk_latest_version || '').trim() !== String(committed.apk_latest_version || '').trim() ||
                            String(securityPolicy.apk_min_version || '').trim() !== String(committed.apk_min_version || '').trim()
                          const shouldMirrorVersion = versionDraftChanged || unfinishedGlobalMirrorPending
                          const patch: Partial<SovereignSecurityPolicy> = {
                            admin_sub_renew_fee_30d: securityPolicy.admin_sub_renew_fee_30d,
                            admin_sub_renew_fee_60d: securityPolicy.admin_sub_renew_fee_60d,
                            apk_release_notes: securityPolicy.apk_release_notes,
                            ...(shouldMirrorVersion
                              ? {
                                  apk_force_update: securityPolicy.apk_force_update,
                                  apk_latest_version: securityPolicy.apk_latest_version,
                                  apk_min_version: securityPolicy.apk_min_version
                                }
                              : {})
                          }
                          handleSaveSecurityPolicy(patch, shouldMirrorVersion)
                        }}
                        style={{
                          width: '100%',
                          padding: '13px 20px',
                          borderRadius: '10px',
                          backgroundColor: 'rgba(5, 223, 114, 0.12)',
                          border: '1px solid rgba(5, 223, 114, 0.4)',
                          color: '#05df72',
                          fontWeight: 800,
                          fontSize: '12px',
                          letterSpacing: '0.08em',
                          cursor: 'pointer',
                          marginTop: '18px',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          gap: '8px',
                          transition: 'all 0.2s ease',
                          boxShadow: '0 4px 20px rgba(5, 223, 114, 0.12)'
                        }}
                      >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path>
                          <polyline points="17 21 17 13 7 13 7 21"></polyline>
                          <polyline points="7 3 7 8 15 8"></polyline>
                        </svg>
                        <span>Save Policies</span>
                      </button>
                    </div>
                  </>
                )}
              </div>
            )}

            {/* 11. REFERRAL / INVITE CODE ENGINE (OWNER & ADMIN) */}
            {activeTab === 'referrals' && (
              <div className="sg-view-container" style={styles.viewContainer}>
                <div className="sg-banner-row" style={styles.bannerRow}>
                  <div>
                    <h2 style={styles.pageTitle}>Invite Codes</h2>
                  </div>
                  <div style={styles.badgeCluster}>
                    <span style={styles.cyanMiniBadge}>{isOwner ? 'OWNER' : 'ADMIN'}</span>
                  </div>
                </div>

                <div className="sg-dual-grid" style={styles.dualGrid}>
                  {/* Card 1: Generate Code */}
                  <div className="sg-management-card" style={styles.managementCard}>
                    <div style={styles.cardHeader}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                        <div style={{ ...styles.actionIconCircle, background: 'var(--accent-soft)', color: 'var(--accent-bright)' }}>
                          <IconKey size={16} color="var(--accent-bright)" />
                        </div>
                        <div>
                          <h3 style={{ margin: 0, fontSize: '15px', fontWeight: 700, color: '#f8fafc' }}>New Invite Code</h3>
                        </div>
                      </div>
                    </div>

                    <form onSubmit={handleCreateReferral} className="sg-form-stack" style={{ marginTop: '16px', display: 'flex', flexDirection: 'column', gap: '16px', width: '100%', boxSizing: 'border-box' }}>
                      <div className="sg-form-group" style={styles.formGroup}>
                        <label style={styles.formLabel}>Role</label>
                        <div className="sg-btn-choice-group" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: '8px', width: '100%' }}>
                          <button
                            type="button"
                            onClick={() => setRefTargetRole('reseller')}
                            style={{
                              padding: '10px 8px',
                              borderRadius: '10px',
                              border: refTargetRole === 'reseller' ? '1.5px solid var(--accent-core)' : '1px solid rgba(255,255,255,0.1)',
                              background: refTargetRole === 'reseller' ? 'var(--accent-soft)' : 'rgba(5, 3, 11, 0.7)',
                              color: refTargetRole === 'reseller' ? 'var(--accent-bright)' : '#94a3b8',
                              fontWeight: 700,
                              fontSize: '12px',
                              cursor: 'pointer',
                              textAlign: 'center',
                              whiteSpace: 'nowrap'
                            }}
                          >
                            Reseller
                          </button>
                          {isOwner && (
                            <button
                              type="button"
                              onClick={() => setRefTargetRole('admin')}
                              style={{
                                padding: '10px 8px',
                                borderRadius: '10px',
                                border: refTargetRole === 'admin' ? '1.5px solid #05df72' : '1px solid rgba(255,255,255,0.1)',
                                background: refTargetRole === 'admin' ? 'rgba(5, 223, 114, 0.16)' : 'rgba(5, 3, 11, 0.7)',
                                color: refTargetRole === 'admin' ? '#05df72' : '#94a3b8',
                                fontWeight: 700,
                                fontSize: '12px',
                                cursor: 'pointer',
                                textAlign: 'center',
                                whiteSpace: 'nowrap'
                              }}
                              title="Create Administrator invite code"
                            >
                              Admin
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="sg-form-group" style={styles.formGroup}>
                        <label style={styles.formLabel}>Validity</label>
                        <div className="sg-btn-choice-group" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: '8px', width: '100%' }}>
                          <button
                            type="button"
                            onClick={() => setRefSubDays(30)}
                            style={{
                              padding: '10px 8px',
                              borderRadius: '10px',
                              border: refSubDays === 30 ? '1.5px solid var(--accent-core)' : '1px solid rgba(255,255,255,0.1)',
                              background: refSubDays === 30 ? 'var(--accent-soft)' : 'rgba(5, 3, 11, 0.7)',
                              color: refSubDays === 30 ? 'var(--accent-bright)' : '#94a3b8',
                              fontWeight: 700,
                              fontSize: '12px',
                              cursor: 'pointer',
                              textAlign: 'center',
                              whiteSpace: 'nowrap'
                            }}
                          >
                            30 Days
                          </button>
                          <button
                            type="button"
                            onClick={() => setRefSubDays(60)}
                            style={{
                              padding: '10px 8px',
                              borderRadius: '10px',
                              border: refSubDays === 60 ? '1.5px solid #a855f7' : '1px solid rgba(255,255,255,0.1)',
                              background: refSubDays === 60 ? 'rgba(168, 85, 247, 0.16)' : 'rgba(5, 3, 11, 0.7)',
                              color: refSubDays === 60 ? '#c084fc' : '#94a3b8',
                              fontWeight: 700,
                              fontSize: '12px',
                              cursor: 'pointer',
                              textAlign: 'center',
                              whiteSpace: 'nowrap'
                            }}
                          >
                            60 Days
                          </button>
                        </div>
                        <div style={{ fontSize: '11px', color: '#8b9bb0', marginTop: '4px' }}>
                          Expires after {refSubDays} days unless renewed.
                        </div>
                      </div>

                      <div className="sg-form-group" style={styles.formGroup}>
                        <label style={styles.formLabel}>Starting Balance (₹)</label>
                        <input
                          type="number"
                          min="0"
                          step="100"
                          value={refInitialBal}
                          onChange={(e) => setRefInitialBal(e.target.value === '' ? '' : Number(e.target.value))}
                          placeholder="0"
                          style={styles.keyInput}
                        />
                        <div style={{ fontSize: '11px', color: isOwner ? '#8b9bb0' : 'var(--accent-core)', marginTop: '4px', fontWeight: 500 }}>
                          {isOwner
                            ? 'Owner accounts mint starting balance at no cost.'
                            : `Deducts ₹${((Number(refInitialBal) || 0) * refMaxUses).toLocaleString('en-IN')} from your wallet (${refMaxUses} × ₹${(Number(refInitialBal) || 0).toLocaleString('en-IN')}).`}
                        </div>
                      </div>

                      <div className="sg-form-group" style={styles.formGroup}>
                        <label style={styles.formLabel}>Custom Code</label>
                        <input
                          type="text"
                          value={refCustomCode}
                          onChange={(e) => setRefCustomCode(e.target.value.toUpperCase())}
                          placeholder="Auto-generated if blank"
                          style={styles.keyInput}
                        />
                      </div>

                      <div className="sg-form-group" style={styles.formGroup}>
                        <label style={styles.formLabel}>Max Uses</label>
                        <input
                          type="number"
                          min="1"
                          max="100"
                          value={refMaxUses}
                          onChange={(e) => setRefMaxUses(Math.max(1, parseInt(e.target.value) || 1))}
                          style={styles.keyInput}
                          required
                        />
                      </div>

                      {isOwner && (
                        <div
                          style={{
                            padding: '12px',
                            borderRadius: '10px',
                            background: 'rgba(15, 23, 42, 0.72)',
                            border: '1px solid rgba(139, 92, 246, 0.3)',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '10px'
                          }}
                        >
                          <div style={{ fontSize: '11px', fontWeight: 700, color: '#c4b5fd', letterSpacing: '0.02em' }}>
                            Initial App Access
                          </div>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                            {(isRootOwner || isUserAllowedForApp(currentUser, PRIMARY_APP_NAME, securityPolicy, registeredApps)) && (
                              <label
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '6px',
                                  padding: '6px 10px',
                                  borderRadius: '8px',
                                  fontSize: '11.5px',
                                  fontWeight: 600,
                                  cursor: 'pointer',
                                  background: refAllowPrimaryApp ? 'rgba(249, 115, 22, 0.14)' : 'rgba(255,255,255,0.04)',
                                  border: refAllowPrimaryApp ? '1px solid rgba(249, 115, 22, 0.42)' : '1px solid rgba(255,255,255,0.08)',
                                  color: refAllowPrimaryApp ? '#fb923c' : '#94a3b8'
                                }}
                              >
                                <input
                                  type="checkbox"
                                  checked={refAllowPrimaryApp}
                                  onChange={(e) => setRefAllowPrimaryApp(e.target.checked)}
                                  style={{ accentColor: '#fb923c' }}
                                />
                                external kernal
                              </label>
                            )}
                            {(isRootOwner || Boolean(currentUser?.permissions?.allow_custom_apps)) && (
                              <label
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '6px',
                                  padding: '6px 10px',
                                  borderRadius: '8px',
                                  fontSize: '11.5px',
                                  fontWeight: 600,
                                  cursor: 'pointer',
                                  background: refAllowAllCustom ? 'rgba(5, 223, 114, 0.14)' : 'rgba(255,255,255,0.04)',
                                  border: refAllowAllCustom ? '1px solid rgba(5, 223, 114, 0.42)' : '1px solid rgba(255,255,255,0.08)',
                                  color: refAllowAllCustom ? '#05df72' : '#94a3b8'
                                }}
                              >
                                <input
                                  type="checkbox"
                                  checked={refAllowAllCustom}
                                  onChange={(e) => setRefAllowAllCustom(e.target.checked)}
                                  style={{ accentColor: '#05df72' }}
                                />
                                All Custom Apps
                              </label>
                            )}
                            {!(refAllowAllCustom && (isRootOwner || Boolean(currentUser?.permissions?.allow_custom_apps))) &&
                              registeredApps
                                .filter((a) => {
                                  if (!a || !a.name || isCanonicalPrimaryApp(a.name) || isCanonicalPrimaryApp(a.id)) return false
                                  return isRootOwner || isUserAllowedForApp(currentUser, a.name, securityPolicy, registeredApps)
                                })
                                .map((app) => {
                                  const checked = refSelectedApps.some((s) => s.toLowerCase() === app.name.toLowerCase())
                                  return (
                                    <label
                                      key={app.id || app.name}
                                      style={{
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        gap: '6px',
                                        padding: '6px 10px',
                                        borderRadius: '8px',
                                        fontSize: '11.5px',
                                        fontWeight: 700,
                                        cursor: 'pointer',
                                        background: checked ? 'var(--accent-soft)' : 'rgba(255,255,255,0.04)',
                                        border: checked ? '1px solid var(--accent-rim)' : '1px solid rgba(255,255,255,0.08)',
                                        color: checked ? 'var(--accent-bright)' : '#94a3b8'
                                      }}
                                    >
                                      <input
                                        type="checkbox"
                                        checked={checked}
                                        onChange={(e) => {
                                          if (e.target.checked) {
                                            setRefSelectedApps((prev) => [...prev, app.name])
                                          } else {
                                            setRefSelectedApps((prev) =>
                                              prev.filter((s) => s.toLowerCase() !== app.name.toLowerCase())
                                            )
                                          }
                                        }}
                                        style={{ accentColor: 'var(--accent-core)' }}
                                      />
                                      {app.icon || '🎮'} {app.name}
                                    </label>
                                  )
                                })}
                          </div>

                          <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center' }}>
                            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '11.5px', color: '#cbd5e1', cursor: 'pointer' }}>
                              <input
                                type="checkbox"
                                checked={refCanGenerate}
                                onChange={(e) => setRefCanGenerate(e.target.checked)}
                                style={{ accentColor: '#05df72' }}
                              />
                              Can Generate Keys
                            </label>
                            <RymonSelect
                              value={refTrialMode}
                              onChange={(e) => setRefTrialMode(e.target.value as 'inherit' | 'allow' | 'deny')}
                              style={{ ...styles.selectInput, width: 'auto', padding: '5px 10px', fontSize: '11.5px' }}
                            >
                              <option value="inherit">Trial (2H): Inherit Role</option>
                              <option value="allow">Trial (2H): Allow</option>
                              <option value="deny">Trial (2H): Deny</option>
                            </RymonSelect>
                          </div>
                        </div>
                      )}

                      <button
                        type="submit"
                        disabled={refCreating}
                        className="sg-cta-glow"
                        style={{ ...styles.submitBtn, marginTop: '12px' }}
                      >
                        {refCreating ? 'Creating...' : `Create ${refSubDays}D Invite`}
                      </button>
                    </form>
                  </div>

                  {/* Card 2: Active Codes Table */}
                  <div className="sg-management-card" style={styles.managementCard}>
                    <div style={styles.cardHeader}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%' }}>
                        <div>
                          <h3 style={{ margin: 0, fontSize: '15px', fontWeight: 700, color: '#f8fafc' }}>Active Codes ({referralList.length})</h3>
                        </div>
                        <button
                          onClick={() => fetchReferralCodes(currentUser).then(setReferralList)}
                          style={{ ...styles.chipBtn, fontSize: '11px', display: 'inline-flex', alignItems: 'center', gap: '5px' }}
                        >
                          <IconRefresh size={12} /> Refresh
                        </button>
                      </div>
                    </div>

                    {referralList.length === 0 ? (
                      <div style={{ ...styles.tableCard, marginTop: '16px', padding: '28px 16px', textAlign: 'center', color: '#64748b', fontSize: '12.5px' }}>
                        No active invite codes. Generate one to onboard real staff.
                      </div>
                    ) : isCompactViewport ? (
                        <div className="sg-mobile-key-cards" style={{ marginTop: '16px' }}>
                          {referralList.map((ref) => {
                            const isAdminRole = ref.target_role === 'admin'
                            const is60d = ref.subscription_days === 60
                            const appBadge = formatUserAppAccessBadge(
                              { role: ref.target_role, permissions: ref.default_permissions || undefined },
                              registeredApps,
                              securityPolicy
                            )
                            return (
                              <div key={`m_${ref.id}`} className="sg-mobile-key-card sg-spotlight-card">
                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', marginBottom: '10px' }}>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                                    <span className="sg-mono-num" style={{ fontFamily: 'var(--mono-font)', fontWeight: 800, color: 'var(--accent-bright)', fontSize: '13.5px', wordBreak: 'break-all' }}>
                                      {ref.code}
                                    </span>
                                    <button
                                      onClick={() => handleCopyReferral(ref.code)}
                                      style={styles.miniCopyBtn}
                                      title="Copy code"
                                    >
                                      {copiedRefCode === ref.code ? '✓' : '📋'}
                                    </button>
                                  </div>
                                  <span style={{
                                    fontSize: '10.5px',
                                    fontWeight: 800,
                                    padding: '3px 8px',
                                    borderRadius: '6px',
                                    flexShrink: 0,
                                    background: ref.is_active ? 'rgba(5, 223, 114, 0.14)' : 'rgba(239, 68, 68, 0.14)',
                                    color: ref.is_active ? '#05df72' : '#ef4444',
                                    border: `1px solid ${ref.is_active ? 'rgba(5, 223, 114, 0.35)' : 'rgba(239, 68, 68, 0.35)'}`
                                  }}>
                                    ● {ref.is_active ? 'ACTIVE' : 'DEPLETED'}
                                  </span>
                                </div>

                                <div className="sg-kv-grid-2col" style={{ gap: '8px', marginBottom: '10px' }}>
                                  <div style={{ background: 'rgba(255,255,255,0.03)', padding: '8px 10px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.06)' }}>
                                    <div style={{ fontSize: '10px', color: '#64748b', fontWeight: 700, textTransform: 'uppercase' }}>Role &amp; Apps</div>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap', marginTop: '4px' }}>
                                      <span style={{
                                        ...styles.planBadge,
                                        background: isAdminRole ? 'rgba(5, 223, 114, 0.15)' : 'var(--accent-soft)',
                                        borderColor: isAdminRole ? 'rgba(5, 223, 114, 0.35)' : 'var(--accent-rim)',
                                        color: isAdminRole ? '#05df72' : 'var(--accent-bright)'
                                      }}>
                                        {ref.target_role.toUpperCase()}
                                      </span>
                                      <span style={{
                                        fontSize: '10px',
                                        fontWeight: 800,
                                        padding: '2px 6px',
                                        borderRadius: '6px',
                                        background: is60d ? 'rgba(168, 85, 247, 0.2)' : 'var(--accent-soft)',
                                        color: is60d ? '#c084fc' : 'var(--accent-bright)',
                                        border: is60d ? '1px solid rgba(168, 85, 247, 0.4)' : '1px solid var(--accent-rim)'
                                      }}>
                                        {is60d ? '60D SUB' : '30D SUB'}
                                      </span>
                                      <span style={{ fontSize: '10px', fontWeight: 700, color: '#cbd5e1' }}>
                                        {appBadge.label}
                                      </span>
                                    </div>
                                  </div>
                                  <div style={{ background: 'rgba(255,255,255,0.03)', padding: '8px 10px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.06)' }}>
                                    <div style={{ fontSize: '10px', color: '#64748b', fontWeight: 700, textTransform: 'uppercase' }}>Balance &amp; Uses</div>
                                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: '4px', gap: '4px' }}>
                                      <span style={{ color: '#05df72', fontWeight: 800, fontSize: '13px' }}>
                                        ₹{ref.initial_balance.toLocaleString('en-IN')}
                                      </span>
                                      <span style={{ color: '#cbd5e1', fontSize: '11.5px', fontWeight: 700 }}>
                                        {ref.times_used} / {ref.max_uses} uses
                                      </span>
                                    </div>
                                  </div>
                                </div>

                                <div style={{ display: 'flex', gap: '8px' }}>
                                  <button
                                    onClick={() => handleCopyReferral(ref.code)}
                                    style={{
                                      ...styles.chipBtn,
                                      flex: 1,
                                      padding: '8px 12px',
                                      fontSize: '11.5px',
                                      fontWeight: 700,
                                      background: 'var(--accent-soft)',
                                      border: '1px solid var(--accent-rim)',
                                      color: 'var(--accent-bright)'
                                    }}
                                  >
                                    {copiedRefCode === ref.code ? '✓ Copied Invite' : '📋 Copy Invite Code'}
                                  </button>
                                  <button
                                    onClick={() => handleDeleteReferral(ref.id, ref.code)}
                                    style={{
                                      ...styles.actionIconBtn,
                                      padding: '8px 14px',
                                      color: '#ef4444',
                                      borderColor: 'rgba(239, 68, 68, 0.35)',
                                      background: 'rgba(239, 68, 68, 0.1)'
                                    }}
                                    title="Revoke / Delete Code"
                                  >
                                    🗑️ Revoke
                                  </button>
                                </div>
                              </div>
                            )
                          })}
                        </div>
                    ) : (
                        <div className="sg-table-card sg-desktop-key-table" style={{ marginTop: '16px', overflowX: 'auto', width: '100%', maxWidth: '100%', minWidth: 0 }}>
                          <table className="sg-data-table" style={styles.dataTable}>
                            <thead>
                              <tr>
                                <th style={styles.th}>INVITE CODE</th>
                                <th style={styles.th}>ROLE &amp; APPS</th>
                                <th style={styles.th}>STARTING BAL</th>
                                <th style={styles.th}>USES</th>
                                <th style={styles.th}>STATUS</th>
                                <th style={styles.th}>ACTION</th>
                              </tr>
                            </thead>
                            <tbody>
                              {referralList.map((ref) => {
                                const appBadge = formatUserAppAccessBadge(
                                  { role: ref.target_role, permissions: ref.default_permissions || undefined },
                                  registeredApps,
                                  securityPolicy
                                )
                                return (
                                <tr key={ref.id} style={styles.tr}>
                                  <td style={styles.td}>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                      <span className="sg-mono-num" style={{ fontFamily: 'var(--mono-font)', fontWeight: 700, color: 'var(--accent-bright)', fontSize: '13px' }}>
                                        {ref.code}
                                      </span>
                                      <button
                                        onClick={() => handleCopyReferral(ref.code)}
                                        style={styles.miniCopyBtn}
                                        title="Copy code"
                                      >
                                        {copiedRefCode === ref.code ? '✓' : '📋'}
                                      </button>
                                    </div>
                                  </td>
                                  <td style={styles.td}>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                      <span style={{
                                        ...styles.planBadge,
                                        background: ref.target_role === 'admin' ? 'rgba(5, 223, 114, 0.15)' : 'var(--accent-soft)',
                                        borderColor: ref.target_role === 'admin' ? 'rgba(5, 223, 114, 0.35)' : 'var(--accent-rim)',
                                        color: ref.target_role === 'admin' ? '#05df72' : 'var(--accent-bright)'
                                      }}>
                                        {ref.target_role.toUpperCase()}
                                      </span>
                                      <span style={{
                                        fontSize: '10px',
                                        fontWeight: 800,
                                        padding: '2px 6px',
                                        borderRadius: '6px',
                                        background: ref.subscription_days === 60 ? 'rgba(168, 85, 247, 0.2)' : 'var(--accent-soft)',
                                        color: ref.subscription_days === 60 ? '#c084fc' : 'var(--accent-bright)',
                                        border: ref.subscription_days === 60 ? '1px solid rgba(168, 85, 247, 0.4)' : '1px solid var(--accent-rim)'
                                      }}>
                                        {ref.subscription_days === 60 ? '60D SUB' : '30D SUB'}
                                      </span>
                                      <span style={{
                                        fontSize: '10px',
                                        fontWeight: 700,
                                        padding: '2px 6px',
                                        borderRadius: '6px',
                                        background: 'rgba(148, 163, 184, 0.12)',
                                        color: '#cbd5e1',
                                        border: '1px solid rgba(148, 163, 184, 0.25)'
                                      }}>
                                        {appBadge.label}
                                      </span>
                                    </div>
                                  </td>
                                  <td style={styles.td}>
                                    <span style={{ color: '#05df72', fontWeight: 700 }}>
                                      ₹{ref.initial_balance.toLocaleString('en-IN')}
                                    </span>
                                  </td>
                                  <td style={styles.td}>
                                    <span style={{ color: '#cbd5e1', fontSize: '12px' }}>
                                      {ref.times_used} / {ref.max_uses}
                                    </span>
                                  </td>
                                  <td style={styles.td}>
                                    <span style={{
                                      fontSize: '11px',
                                      fontWeight: 700,
                                      color: ref.is_active ? '#05df72' : '#ef4444'
                                    }}>
                                      ● {ref.is_active ? 'ACTIVE' : 'DEPLETED'}
                                    </span>
                                  </td>
                                  <td style={styles.td}>
                                    <button
                                      onClick={() => handleDeleteReferral(ref.id, ref.code)}
                                      style={{ ...styles.actionIconBtn, color: '#ef4444' }}
                                      title="Revoke / Delete Code"
                                    >
                                      🗑️
                                    </button>
                                  </td>
                                </tr>
                                )
                              })}
                            </tbody>
                          </table>
                        </div>
                    )}

                    <div style={{ marginTop: '20px', padding: '12px 16px', background: 'var(--accent-soft)', border: '1px solid var(--accent-rim)', borderRadius: '10px', fontSize: '12px', color: 'var(--text-soft)' }}>
                      💡 <strong style={{ color: 'var(--accent-bright)' }}>How New Staff Onboard:</strong> Give this invite code to your reseller or admin. When they open this site, they click <strong>"Register with Invite Code"</strong> on the login screen, enter their own desired username, password, email, and the invite code. Their account is created immediately with a <strong>30-Day or 60-Day subscription</strong> and starting wallet balance!
                    </div>
                  </div>
                </div>
              </div>
            )}

            {activeTab === 'connect-api' && isRootOwner && (() => {
              const isCustomTypeMode = isRegisteringConnectApp;
              const connectAppRecord = isCustomTypeMode
                ? undefined
                : findRegisteredAppEntry(registeredApps, connectSelectedApp);
              const effectiveConnectAppName = isCustomTypeMode
                ? (connectCustomAppName.trim() || 'Tool X')
                : (connectAppRecord?.name || connectSelectedApp || PRIMARY_APP_NAME);
              const currentSecret = getAppSecret(effectiveConnectAppName, registeredApps);
              const ownerUsername = currentUser?.username || 'debajoyti';
              const effectiveVersionPolicy = resolveEffectiveAppVersionPolicy(connectAppRecord, committedSecurityPolicy);
              const effectiveAppVersion = effectiveVersionPolicy.version;

              // Code snippets
              const cppSnippet = `/*
 * KeyAuth C++ Client (Drop-in Header & Example)
 * Application: ${effectiveConnectAppName}
 * Version:     ${effectiveAppVersion}
 * Owner ID:    ${ownerUsername}
 * Gateway:     https://greenvest.shop/connect
 */

#include <iostream>
#include <string>
#include <curl/curl.h>

namespace KeyAuth {
    struct Response {
        bool success = false;
        bool update_required = false;
        bool force_update = false;
        std::string message;
        std::string expiry;
    };

    class Api {
    private:
        std::string name;
        std::string ownerid;
        std::string secret;
        std::string version;
        std::string gateway = "https://greenvest.shop/connect";

        static size_t WriteCallback(void* contents, size_t size, size_t nmemb, void* userp) {
            ((std::string*)userp)->append((char*)contents, size * nmemb);
            return size * nmemb;
        }

        struct JsonVerdict {
            bool has_status = false, status = false;
            bool has_success = false, success = false;
            bool has_valid = false, valid = false;
            bool force_update = false;
            bool update_required = false;
        };

        struct StrictJsonParser {
            const std::string& s;
            size_t p = 0;

            void skipWs() {
                while (p < s.size() && (s[p] == ' ' || s[p] == '\\t' || s[p] == '\\n' || s[p] == '\\r')) ++p;
            }
            bool parseStr(std::string& out) {
                if (p >= s.size() || s[p] != '"') return false;
                ++p;
                out.clear();
                while (p < s.size()) {
                    char c = s[p++];
                    if (c == '"') return true;
                    if ((unsigned char)c < 0x20) return false;
                    if (c == '\\\\') {
                        if (p >= s.size()) return false;
                        char e = s[p++];
                        if (e == 'u') {
                            for (int i = 0; i < 4; ++i) {
                                if (p >= s.size() || !((s[p] >= '0' && s[p] <= '9') || (s[p] >= 'a' && s[p] <= 'f') || (s[p] >= 'A' && s[p] <= 'F'))) return false;
                                ++p;
                            }
                        } else if (e != '"' && e != '\\\\' && e != '/' && e != 'b' && e != 'f' && e != 'n' && e != 'r' && e != 't') {
                            return false;
                        }
                        out.push_back(e);
                    } else {
                        out.push_back(c);
                    }
                }
                return false;
            }
            bool parseBool(bool& val) {
                if (s.compare(p, 4, "true") == 0) { p += 4; val = true; return true; }
                if (s.compare(p, 5, "false") == 0) { p += 5; val = false; return true; }
                return false;
            }
            bool skipPrim() {
                if (s.compare(p, 4, "null") == 0) { p += 4; return true; }
                bool b = false;
                if (parseBool(b)) return true;
                size_t start = p;
                if (p < s.size() && s[p] == '-') ++p;
                if (p >= s.size() || s[p] < '0' || s[p] > '9') return false;
                while (p < s.size() && s[p] >= '0' && s[p] <= '9') ++p;
                if (p < s.size() && s[p] == '.') {
                    ++p;
                    if (p >= s.size() || s[p] < '0' || s[p] > '9') return false;
                    while (p < s.size() && s[p] >= '0' && s[p] <= '9') ++p;
                }
                if (p < s.size() && (s[p] == 'e' || s[p] == 'E')) {
                    ++p;
                    if (p < s.size() && (s[p] == '+' || s[p] == '-')) ++p;
                    if (p >= s.size() || s[p] < '0' || s[p] > '9') return false;
                    while (p < s.size() && s[p] >= '0' && s[p] <= '9') ++p;
                }
                return p > start;
            }
            bool skipAny() {
                skipWs();
                if (p >= s.size()) return false;
                if (s[p] == '"') { std::string tmp; return parseStr(tmp); }
                if (s[p] == '{') return parseObj(nullptr, false);
                if (s[p] == '[') {
                    ++p; skipWs();
                    if (p < s.size() && s[p] == ']') { ++p; return true; }
                    while (true) {
                        if (!skipAny()) return false;
                        skipWs();
                        if (p < s.size() && s[p] == ',') { ++p; continue; }
                        if (p < s.size() && s[p] == ']') { ++p; return true; }
                        return false;
                    }
                }
                return skipPrim();
            }
            bool parseObj(JsonVerdict* v, bool isRoot, bool isData = false) {
                if (p >= s.size() || s[p] != '{') return false;
                ++p; skipWs();
                if (p < s.size() && s[p] == '}') { ++p; return true; }
                while (true) {
                    skipWs();
                    std::string k;
                    if (!parseStr(k)) return false;
                    skipWs();
                    if (p >= s.size() || s[p] != ':') return false;
                    ++p; skipWs();
                    if (v && (isRoot || isData)) {
                        if (s[p] == 't' || s[p] == 'f') {
                            bool b = false;
                            if (!parseBool(b)) return false;
                            if (isRoot && k == "status") { v->has_status = true; v->status = b; }
                            else if (isRoot && k == "success") { v->has_success = true; v->success = b; }
                            else if (isRoot && k == "valid") { v->has_valid = true; v->valid = b; }
                            else if (k == "force_update") { if (b) v->force_update = true; }
                            else if (k == "update_required") { if (b) v->update_required = true; }
                        } else if (isRoot && k == "data" && p < s.size() && s[p] == '{') {
                            if (!parseObj(v, false, true)) return false;
                        } else if (!skipAny()) return false;
                    } else if (!skipAny()) {
                        return false;
                    }
                    skipWs();
                    if (p < s.size() && s[p] == ',') { ++p; continue; }
                    if (p < s.size() && s[p] == '}') { ++p; return true; }
                    return false;
                }
            }
        };

        static bool parseVerdictJson(const std::string& json, JsonVerdict& out) {
            StrictJsonParser parser{json, 0};
            parser.skipWs();
            if (!parser.parseObj(&out, true)) return false;
            parser.skipWs();
            return parser.p == json.size();
        }

        bool postJson(const std::string& jsonBody, std::string& outRes, long& outHttpCode) {
            outHttpCode = 0;
            CURL* curl = curl_easy_init();
            if (!curl) {
                response.success = false;
                response.message = "Failed to initialize CURL";
                return false;
            }
            struct curl_slist* headers = NULL;
            headers = curl_slist_append(headers, "Content-Type: application/json");

            curl_easy_setopt(curl, CURLOPT_URL, gateway.c_str());
            curl_easy_setopt(curl, CURLOPT_HTTPHEADER, headers);
            curl_easy_setopt(curl, CURLOPT_POSTFIELDS, jsonBody.c_str());
            curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, WriteCallback);
            curl_easy_setopt(curl, CURLOPT_WRITEDATA, &outRes);
            curl_easy_setopt(curl, CURLOPT_TIMEOUT, 10L);

            CURLcode res = curl_easy_perform(curl);
            if (res == CURLE_OK) {
                curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &outHttpCode);
            }
            curl_slist_free_all(headers);
            curl_easy_cleanup(curl);
            return res == CURLE_OK;
        }

    public:
        Response response;

        Api(std::string name, std::string ownerid, std::string secret, std::string version)
            : name(name), ownerid(ownerid), secret(secret), version(version) {}

        void init() {
            // Optional edge-only version & maintenance check (0 Supabase DB queries)
            checkVersion();
        }

        bool checkVersion() {
            std::string resStr;
            long httpCode = 0;
            std::string jsonBody = "{\\"mode\\":\\"version\\",\\"app\\":\\"" + name + "\\",\\"secret\\":\\"" + secret + "\\",\\"version\\":\\"" + version + "\\"}";
            if (!postJson(jsonBody, resStr, httpCode)) {
                response.success = false;
                response.message = "Network error during edge check";
                return false;
            }
            JsonVerdict v;
            if (!parseVerdictJson(resStr, v)) {
                response.success = false;
                response.message = "Invalid JSON gateway response";
                return false;
            }
            response.update_required = v.update_required;
            response.force_update = v.force_update;
            bool okFlag = (v.has_status && v.status) || (v.has_success && v.success) || (v.has_valid && v.valid);
            response.success = (httpCode >= 200 && httpCode < 300) && okFlag && !v.force_update;
            response.message = response.success ? "Version OK" : resStr;
            return response.success;
        }

        void license(const std::string& key, const std::string& hwid = "DEVICE-SIM-ANDROID-9981") {
            std::string resStr;
            long httpCode = 0;
            std::string jsonBody = "{\\"user_key\\":\\"" + key + "\\",\\"serial\\":\\"" + hwid + "\\",\\"app\\":\\"" + name + "\\",\\"secret\\":\\"" + secret + "\\",\\"version\\":\\"" + version + "\\"}";
            if (!postJson(jsonBody, resStr, httpCode)) {
                response.success = false;
                response.message = "Gateway request failed";
                return;
            }
            JsonVerdict v;
            if (!parseVerdictJson(resStr, v)) {
                response.success = false;
                response.message = "Invalid JSON gateway response";
                return;
            }
            response.update_required = v.update_required;
            response.force_update = v.force_update;
            bool okFlag = (v.has_status && v.status) || (v.has_success && v.success) || (v.has_valid && v.valid);
            if ((httpCode >= 200 && httpCode < 300) && okFlag && !v.force_update) {
                response.success = true;
                response.message = "Authenticated successfully!";
            } else {
                response.success = false;
                response.message = resStr;
            }
        }
    };
}

// =================== USAGE IN YOUR APK / DAEMON ===================
int main() {
    // 1. Initialize with your App Credentials & Current Build Version
    KeyAuth::Api KeyAuthApp(
        "${effectiveConnectAppName}",
        "${ownerUsername}",
        "${currentSecret}",
        "${effectiveAppVersion}"
    );

    if (!KeyAuthApp.checkVersion()) {
        std::cout << "[-] App update or maintenance required: " << KeyAuthApp.response.message << "\\n";
        exit(0);
    }

    // 2. Authenticate User Key
    KeyAuthApp.license("YOUR_LICENSE_KEY", "DEVICE_HWID");

    if (KeyAuthApp.response.success) {
        std::cout << "[+] Access Granted to ${effectiveConnectAppName}!\\n";
        // Poll KeyAuthApp.checkVersion() every ~60-120s in a background thread (0 Supabase DB load!)
    } else {
        std::cout << "[-] Access Denied: " << KeyAuthApp.response.message << "\\n";
        exit(0);
    }
    return 0;
}`;

              const csharpSnippet = `/*
 * KeyAuth C# (.NET / WinForms / WPF / Unity) Client
 * Application: ${effectiveConnectAppName}
 * Version:     ${effectiveAppVersion}
 * Owner ID:    ${ownerUsername}
 * Gateway:     https://greenvest.shop/connect
 */

using System;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using System.Security.Cryptography;
using System.Management; // Add Reference: System.Management

namespace KeyAuth
{
    public class Response
    {
        public bool Success { get; set; }
        public string Message { get; set; }
        public string Expiry { get; set; }
        public string Announcement { get; set; }
        public bool UpdateRequired { get; set; }
        public bool ForceUpdate { get; set; }
        public string DownloadUrl { get; set; }
    }

    public class Api
    {
        public string Name { get; }
        public string OwnerId { get; }
        public string Secret { get; }
        public string Version { get; }
        private readonly string _gatewayUrl = "https://greenvest.shop/connect";
        private static readonly HttpClient _http = new HttpClient { Timeout = TimeSpan.FromSeconds(10) };

        public Response Response { get; private set; } = new Response();

        public Api(string name, string ownerId, string secret, string version)
        {
            Name = name;
            OwnerId = ownerId;
            Secret = secret;
            Version = version;
        }

        // Automatic Hardware ID (Motherboard UUID + CPU ID)
        public static string GetHWID()
        {
            try
            {
                string cpuId = "";
                string mbUuid = "";

                using (var mc = new ManagementClass("Win32_Processor"))
                foreach (ManagementObject mo in mc.GetInstances())
                {
                    cpuId = mo.Properties["ProcessorId"]?.Value?.ToString() ?? "";
                    break;
                }

                using (var mc = new ManagementClass("Win32_ComputerSystemProduct"))
                foreach (ManagementObject mo in mc.GetInstances())
                {
                    mbUuid = mo.Properties["UUID"]?.Value?.ToString() ?? "";
                    break;
                }

                using (var sha = SHA256.Create())
                {
                    byte[] bytes = sha.ComputeHash(Encoding.UTF8.GetBytes(cpuId + "#" + mbUuid));
                    return BitConverter.ToString(bytes).Replace("-", "").ToLower();
                }
            }
            catch
            {
                return Environment.MachineName + "-" + Environment.UserName;
            }
        }

        private async Task<bool> SendRequest(object payload)
        {
            Response = new Response();
            try
            {
                var content = new StringContent(JsonSerializer.Serialize(payload), Encoding.UTF8, "application/json");
                var res = await _http.PostAsync(_gatewayUrl, content);
                string json = await res.Content.ReadAsStringAsync();

                using var doc = JsonDocument.Parse(json);
                var root = doc.RootElement;

                bool isStatus = root.TryGetProperty("status", out var s) && s.GetBoolean();
                bool isSuccess = root.TryGetProperty("success", out var sc) && sc.GetBoolean();
                bool isValid = root.TryGetProperty("valid", out var v) && v.GetBoolean();
                bool rootForce = root.TryGetProperty("force_update", out var rfu) && rfu.GetBoolean();
                bool rootUpdate = root.TryGetProperty("update_required", out var rur) && rur.GetBoolean();

                Response.ForceUpdate = rootForce;
                Response.UpdateRequired = rootUpdate;
                Response.Message = root.TryGetProperty("message", out var m) ? m.GetString() :
                                  (root.TryGetProperty("reason", out var r) ? r.GetString() : "Unknown");

                if (root.TryGetProperty("data", out var data) && data.ValueKind == JsonValueKind.Object)
                {
                    Response.Expiry = data.TryGetProperty("expiry", out var ex) ? ex.GetString() : "";
                    Response.Announcement = data.TryGetProperty("announcement", out var an) ? an.GetString() : "";
                    Response.UpdateRequired = (data.TryGetProperty("update_required", out var ur) && ur.GetBoolean()) || rootUpdate;
                    Response.ForceUpdate = (data.TryGetProperty("force_update", out var fu) && fu.GetBoolean()) || rootForce;
                    Response.DownloadUrl = data.TryGetProperty("download_url", out var dl) ? dl.GetString() : "";
                }

                Response.Success = res.IsSuccessStatusCode && (isStatus || isSuccess || isValid) && !Response.ForceUpdate;
                return Response.Success;
            }
            catch (Exception ex)
            {
                Response.Success = false;
                Response.Message = "Connection failed: " + ex.Message;
                return false;
            }
        }

        // Zero-Supabase Edge Check (~120s TTL) for active session version/killswitch checks
        public Task<bool> CheckVersion() => SendRequest(new
        {
            mode = "version",
            app = Name,
            secret = Secret,
            version = Version
        });

        public Task<bool> License(string key, string hwid = null)
        {
            hwid = string.IsNullOrEmpty(hwid) ? GetHWID() : hwid;
            return SendRequest(new
            {
                user_key = key,
                serial = hwid,
                app = Name,
                secret = Secret,
                version = Version
            });
        }
    }
}

// =================== USAGE IN YOUR APPLICATION ===================
/*
var auth = new KeyAuth.Api(
    "${effectiveConnectAppName}",
    "${ownerUsername}",
    "${currentSecret}",
    "${effectiveAppVersion}"
);

bool ok = await auth.License("YOUR_LICENSE_KEY");
if (ok)
{
    Console.WriteLine("[+] Welcome! License valid until: " + auth.Response.Expiry);
    if (!string.IsNullOrEmpty(auth.Response.Announcement))
    {
        Console.WriteLine("[📢 Broadcast]: " + auth.Response.Announcement);
    }
    if (auth.Response.UpdateRequired)
    {
        Console.WriteLine("[!] Update Available: " + auth.Response.DownloadUrl);
    }
    // Optional background timer (0 DB calls): if (!await auth.CheckVersion()) Environment.Exit(0);
}
else
{
    Console.WriteLine("[-] Access Denied: " + auth.Response.Message + (auth.Response.ForceUpdate ? " -> " + auth.Response.DownloadUrl : ""));
}
*/`;

              const javaSnippet = `// Safe Streamer - KeyAuth Android Java Client
package com.rymon.keyauth;

import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

public class KeyAuth {
    public String name;
    public String ownerid;
    public String secret;
    public String version;
    private String gatewayUrl = "https://greenvest.shop/connect";

    public static class ResponseData {
        public boolean success;
        public boolean gatewayResponded;
        public boolean retryableError;
        public boolean maintenance;
        public boolean updateRequired;
        public boolean forceUpdate;
        public String message;
        public String expiresAt;
        public String downloadUrl;
    }

    public ResponseData response = new ResponseData();

    public KeyAuth(String name, String ownerid, String secret, String version) {
        this.name = name;
        this.ownerid = ownerid;
        this.secret = secret;
        this.version = version;
    }

    public void init() {
        // Ready for auth
    }

    private boolean post(JSONObject body) {
        HttpURLConnection conn = null;
        response.gatewayResponded = false;
        response.retryableError = false;
        response.maintenance = false;
        response.updateRequired = false;
        response.forceUpdate = false;
        try {
            URL url = new URL(gatewayUrl);
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(12000);
            conn.setRequestProperty("Content-Type", "application/json");

            try (OutputStream os = conn.getOutputStream()) {
                os.write(body.toString().getBytes(StandardCharsets.UTF_8));
            }

            int code = conn.getResponseCode();
            InputStream stream = (code >= 200 && code < 300) ? conn.getInputStream() : conn.getErrorStream();
            if (stream == null) {
                throw new IOException("Empty response (HTTP " + code + ")");
            }
            StringBuilder sb = new StringBuilder();
            try (BufferedReader br = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
                String line;
                while ((line = br.readLine()) != null) sb.append(line);
            }

            JSONObject res = new JSONObject(sb.toString());
            JSONObject data = res.optJSONObject("data");
            response.gatewayResponded = true;
            response.maintenance = res.optBoolean("maintenance", false) || (data != null && data.optBoolean("maintenance", false));
            response.updateRequired = res.optBoolean("update_required", false) || (data != null && data.optBoolean("update_required", false));
            response.forceUpdate = res.optBoolean("force_update", false) || (data != null && data.optBoolean("force_update", false));
            boolean hasOkFlag = res.optBoolean("status", false) || res.optBoolean("success", false) || res.optBoolean("valid", false);
            boolean ok = (code >= 200 && code < 300) && hasOkFlag && !response.forceUpdate;
            response.retryableError = !ok && code >= 500 && !response.maintenance && !response.forceUpdate;
            response.success = ok;
            response.downloadUrl = data != null ? data.optString("download_url", "") : "";
            response.message = ok ? "OK" : res.optString("reason", "Verification Failed");
            response.expiresAt = data != null ? data.optString("EXP", "") : res.optString("expires_at", "");
            return response.success;
        } catch (Exception e) {
            response.gatewayResponded = false;
            response.retryableError = true;
            response.success = false;
            response.message = e.getMessage();
            return false;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    // Edge-only version & maintenance check (0 Supabase DB calls)
    public boolean checkVersion() {
        try {
            JSONObject body = new JSONObject();
            body.put("mode", "version");
            body.put("app", this.name);
            body.put("secret", this.secret);
            body.put("version", this.version);
            return post(body);
        } catch (Exception e) {
            response.success = false;
            response.message = e.getMessage();
            return false;
        }
    }

    public boolean license(String key, String hwid) {
        try {
            JSONObject body = new JSONObject();
            body.put("user_key", key);
            body.put("serial", hwid);
            body.put("app", this.name);
            body.put("secret", this.secret);
            body.put("version", this.version);
            return post(body);
        } catch (Exception e) {
            response.success = false;
            response.message = e.getMessage();
            return false;
        }
    }
}

// =================== USAGE IN YOUR ANDROID ACTIVITY ===================
/*
KeyAuth KeyAuthApp = new KeyAuth(
    "${effectiveConnectAppName}",
    "${ownerUsername}",
    "${currentSecret}",
    "${effectiveAppVersion}"
);

KeyAuthApp.init();

if (!KeyAuthApp.checkVersion()) {
    if (KeyAuthApp.response.retryableError || !KeyAuthApp.response.gatewayResponded) {
        // Transient network or gateway 5xx error: keep Activity open for retry
        Toast.makeText(this, "Service temporarily unavailable (retry): " + KeyAuthApp.response.message, Toast.LENGTH_LONG).show();
        return;
    }
    Toast.makeText(this, "Update or Maintenance: " + KeyAuthApp.response.message, Toast.LENGTH_LONG).show();
    finish();
    return;
}

boolean isAuth = KeyAuthApp.license(userKey, deviceHwid);
if (isAuth) {
    Toast.makeText(this, "Access Granted to ${effectiveConnectAppName}!", Toast.LENGTH_SHORT).show();
    startActivity(new Intent(this, MainActivity.class));
} else if (KeyAuthApp.response.retryableError || !KeyAuthApp.response.gatewayResponded) {
    // Transient network or gateway 5xx error: keep Activity open for retry
    Toast.makeText(this, "Service temporarily unavailable (retry): " + KeyAuthApp.response.message, Toast.LENGTH_LONG).show();
} else {
    Toast.makeText(this, "Denied: " + KeyAuthApp.response.message, Toast.LENGTH_LONG).show();
    finish();
}
*/`;

              const pythonSnippet = `# Safe Streamer - KeyAuth Python Client
import requests

class KeyAuth:
    def __init__(self, name, ownerid, secret, version):
        self.name = name
        self.ownerid = ownerid
        self.secret = secret
        self.version = version
        self.gateway = "https://greenvest.shop/connect"

    def check_version(self):
        # Zero-Supabase Edge Check (~120s cache TTL)
        r = requests.post(self.gateway, json={
            "mode": "version",
            "app": self.name,
            "secret": self.secret,
            "version": self.version
        }, timeout=10)
        payload = r.json()
        if not r.ok and isinstance(payload, dict):
            payload["status"] = False
            payload["success"] = False
            payload["valid"] = False
        return payload

    def license(self, key, hwid="PC_DEFAULT_HWID"):
        payload = {
            "user_key": key,
            "serial": hwid,
            "app": self.name,
            "secret": self.secret,
            "version": self.version
        }
        r = requests.post(self.gateway, json=payload, timeout=10)
        res_json = r.json()
        if not r.ok and isinstance(res_json, dict):
            res_json["status"] = False
            res_json["success"] = False
            res_json["valid"] = False
        return res_json

# 1. Initialize KeyAuth Client
KeyAuthApp = KeyAuth(
    name="${effectiveConnectAppName}",
    ownerid="${ownerUsername}",
    secret="${currentSecret}",
    version="${effectiveAppVersion}"
)

# 2. Authenticate Key
res = KeyAuthApp.license("YOUR_LICENSE_KEY", "DEVICE_HWID")
print("KeyAuth Response:", res)
data_obj = res.get("data") or {}
force_upd = bool(res.get("force_update") or data_obj.get("force_update"))
if (res.get("status") or res.get("success") or res.get("valid")) and not force_upd:
    print("[+] Successfully Authenticated to ${effectiveConnectAppName}!")
    if data_obj.get("update_required"):
        print("[!] Optional update:", data_obj.get("download_url", ""))
else:
    print("[-] Access Denied:", res.get("reason"))`;

              const curlSnippet = `# 1) Full License Authentication
curl -X POST "https://greenvest.shop/connect" \\
  -H "Content-Type: application/json" \\
  -d '{
    "user_key": "YOUR_LICENSE_KEY",
    "serial": "DEVICE_HWID_OR_ANDROID_ID",
    "app": "${effectiveConnectAppName}",
    "secret": "${currentSecret}",
    "version": "${effectiveAppVersion}"
  }'

# 2) Edge-Only Version & Killswitch Check (0 Supabase DB calls)
curl -X POST "https://greenvest.shop/connect" \\
  -H "Content-Type: application/json" \\
  -d '{
    "mode": "version",
    "app": "${effectiveConnectAppName}",
    "secret": "${currentSecret}",
    "version": "${effectiveAppVersion}"
  }'`;

              return (
                <div className="sg-view-container" style={styles.viewContainer}>
                  {/* Top Header */}
                  <div className="sg-banner-row" style={styles.bannerRow}>
                    <div>
                      <h2 style={styles.pageTitle}>KeyAuth Connect &amp; SDK</h2>
                    </div>
                    <div style={styles.badgeCluster}>
                      <span style={{ ...styles.cyanMiniBadge, background: 'rgba(5, 223, 114, 0.15)', color: '#05df72', border: '1px solid rgba(5, 223, 114, 0.4)' }}>ROOT OWNER</span>
                    </div>
                  </div>

                  {/* 1. Target Application Selector & Live Credentials Card */}
                  <div className="sg-management-card sg-spotlight-card" style={{ ...styles.managementCard, marginBottom: '24px', border: '1px solid var(--accent-rim)' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '16px', borderBottom: '1px solid rgba(255, 255, 255, 0.08)', paddingBottom: '16px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                        <div style={{ ...styles.actionIconCircle, background: 'var(--accent-soft)', color: 'var(--accent-bright)', fontSize: '18px' }}>
                          🔑
                        </div>
                        <div>
                          <h3 style={{ margin: 0, fontSize: '18px', color: '#f8fafc', fontWeight: 800 }}>
                            KeyAuth Application Credentials
                          </h3>
                        </div>
                      </div>

                      {/* App Switcher Buttons */}
                      <div style={{ display: 'flex', gap: '8px', background: 'rgba(5, 3, 11, 0.72)', padding: '5px', borderRadius: '12px', border: '1px solid rgba(255, 255, 255, 0.1)', flexWrap: 'wrap', alignItems: 'center' }}>
                        {(() => {
                          const primaryAppRow = registeredApps.find(isCanonicalPrimaryAppRow)
                          const primaryAppKey = primaryAppRow?.id || primaryAppRow?.name || PRIMARY_APP_NAME
                          const isPrimarySelected = !isRegisteringConnectApp && (
                            connectAppRecord ? isCanonicalPrimaryAppRow(connectAppRecord) : isCanonicalPrimaryApp(connectSelectedApp)
                          )
                          return (
                            <button
                              type="button"
                              onClick={() => {
                                connectRegFormRevRef.current += 1
                                setIsRegisteringConnectApp(false)
                                setConnectConflictPending(false)
                                setConnectSelectedApp(primaryAppKey)
                                localStorage.setItem('rymon_connect_selected_app', primaryAppKey)
                              }}
                              style={{
                                ...styles.chipBtn,
                                background: isPrimarySelected ? 'linear-gradient(135deg, #05df72 0%, #047857 100%)' : 'transparent',
                                color: isPrimarySelected ? '#07090e' : '#cbd5e1',
                                border: 'none',
                                fontWeight: 800,
                                padding: '6px 14px'
                              }}
                            >
                              🎮 external kernal
                            </button>
                          )
                        })()}

                        {registeredApps
                          .filter((a) => a && a.name && !isCanonicalPrimaryAppRow(a))
                          .map((app) => {
                            const appKey = app.id || app.name
                            const isSelected = !isRegisteringConnectApp && (connectAppRecord ? connectAppRecord === app : connectSelectedApp.toLowerCase() === app.name.toLowerCase());
                            return (
                              <button
                                key={appKey}
                                type="button"
                                onClick={() => {
                                  connectRegFormRevRef.current += 1
                                  setIsRegisteringConnectApp(false)
                                  setConnectConflictPending(false)
                                  setConnectSelectedApp(appKey)
                                  localStorage.setItem('rymon_connect_selected_app', appKey)
                                }}
                                style={{
                                  ...styles.chipBtn,
                                  background: isSelected ? 'linear-gradient(135deg, var(--accent-bright) 0%, var(--accent-core) 100%)' : 'transparent',
                                  color: isSelected ? 'var(--btn-ink)' : '#cbd5e1',
                                  border: 'none',
                                  fontWeight: 800,
                                  padding: '6px 14px'
                                }}
                              >
                                {app.icon || '🎮'} {app.name}
                              </button>
                            );
                          })}

                        <button
                          type="button"
                          onClick={() => {
                            connectRegFormRevRef.current += 1
                            setIsRegisteringConnectApp(true)
                            setConnectConflictPending(false)
                          }}
                          style={{
                            ...styles.chipBtn,
                            background: isRegisteringConnectApp ? 'linear-gradient(135deg, #a855f7 0%, #7e22ce 100%)' : 'transparent',
                            color: isRegisteringConnectApp ? '#ffffff' : '#cbd5e1',
                            border: 'none',
                            fontWeight: 800,
                            padding: '6px 14px'
                          }}
                        >
                          ➕ Type New Custom App...
                        </button>
                      </div>
                    </div>

                    {/* Owner Action: Remove Registered App if currently selected */}
                    {isOwner && !isRegisteringConnectApp && !isCanonicalPrimaryAppRow(connectAppRecord) && !isCanonicalPrimaryApp(effectiveConnectAppName) && (
                      <div style={{ marginTop: '12px', display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: '8px' }}>
                        <span style={{ fontSize: '12px', color: '#94a3b8' }}>
                          Target Application: <strong style={{ color: 'var(--accent-bright)' }}>{effectiveConnectAppName}</strong>
                        </span>
                        <button
                          type="button"
                          onClick={async () => {
                            const targetApp = connectAppRecord
                            if (targetApp) {
                              await handleDeleteApp(targetApp)
                            } else if (window.confirm(`Are you sure you want to remove "${effectiveConnectAppName}" from registered applications?`)) {
                              const deletingNameLower = effectiveConnectAppName.trim().toLowerCase()
                              const opScope = getCurrentSessionScopeId()
                              try {
                                const { apps: updated, commitVersion } = await deleteRegisteredAppWithResult(effectiveConnectAppName, opScope)
                                commitRegisteredAppsFromWrite(updated, commitVersion, opScope)
                                if (!isRegistrySessionActive(opScope)) return
                                if (connectSelectedAppRef.current.trim().toLowerCase() === deletingNameLower) {
                                  setConnectSelectedApp((prev) => (prev.trim().toLowerCase() === deletingNameLower ? PRIMARY_APP_NAME : prev))
                                  try {
                                    localStorage.setItem('rymon_connect_selected_app', PRIMARY_APP_NAME)
                                  } catch {}
                                }
                                showToast(`Removed "${effectiveConnectAppName}"`)
                              } catch (err: unknown) {
                                if (isRegistrySessionActive(opScope)) {
                                  showToast(`❌ ${err instanceof Error ? err.message : 'Failed to remove app'}`)
                                }
                              }
                            }
                          }}
                          style={{
                            background: 'rgba(239, 68, 68, 0.15)',
                            border: '1px solid rgba(239, 68, 68, 0.4)',
                            color: '#ef4444',
                            fontSize: '11px',
                            fontWeight: 700,
                            padding: '4px 10px',
                            borderRadius: '6px',
                            cursor: 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '4px'
                          }}
                          title="Owner Action: Delete this registered app"
                        >
                          🗑️ Remove &quot;{connectSelectedApp}&quot;
                        </button>
                      </div>
                    )}

                    {/* Custom App Name + Initial Version Row (Shown when registering new app) */}
                    {isRegisteringConnectApp && (
                      <div
                        className="sg-card-box"
                        style={{
                          marginTop: '16px',
                          padding: '16px 18px',
                          background: 'var(--accent-soft)',
                          borderRadius: '14px',
                          border: '1px solid var(--accent-rim)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '12px'
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                          <div style={{ fontSize: '12px', fontWeight: 800, color: 'var(--accent-bright)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                            ➕ Register New Isolated Application
                          </div>
                          <span style={{ fontSize: '11px', color: '#cbd5e1', background: 'rgba(5, 3, 11, 0.72)', border: '1px solid rgba(255, 255, 255, 0.12)', padding: '3px 10px', borderRadius: '999px' }}>
                            Starts clean at v{connectCustomAppVersion.trim() || '1.0.0'} • {connectCustomAppMode.toUpperCase()}
                          </span>
                        </div>

                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(180px, 100%), 1fr))', gap: '10px', alignItems: 'end' }}>
                          <div>
                            <label htmlFor="connect-custom-app-name" style={styles.formLabel}>APP NAME *</label>
                            <input
                              id="connect-custom-app-name"
                              type="text"
                              value={connectCustomAppName}
                              onChange={(e) => {
                                connectRegFormRevRef.current += 1
                                setConnectCustomAppName(e.target.value)
                              }}
                              placeholder="e.g. Tool X, BGMI Mod, Private Loader"
                              style={{
                                ...styles.keyInput,
                                width: '100%',
                                background: 'rgba(5, 3, 11, 0.85)',
                                border: '1px solid var(--accent-core)',
                                color: '#f8fafc',
                                fontWeight: 700
                              }}
                            />
                          </div>

                          <div>
                            <label htmlFor="connect-custom-app-version" style={styles.formLabel}>INITIAL VERSION *</label>
                            <input
                              id="connect-custom-app-version"
                              type="text"
                              value={connectCustomAppVersion}
                              onChange={(e) => {
                                connectRegFormRevRef.current += 1
                                setConnectCustomAppVersion(e.target.value)
                              }}
                              placeholder="1.0.0"
                              className="sg-mono-num"
                              style={{
                                ...styles.keyInput,
                                width: '100%',
                                fontFamily: 'var(--mono-font)',
                                background: 'rgba(5, 3, 11, 0.85)',
                                border: '1px solid var(--accent-rim)',
                                color: '#05df72',
                                fontWeight: 700
                              }}
                            />
                          </div>

                          <div>
                            <label htmlFor="connect-custom-app-mode" style={styles.formLabel}>VERSION GATE</label>
                            <RymonSelect
                              id="connect-custom-app-mode"
                              value={connectCustomAppMode}
                              onChange={(e) => {
                                connectRegFormRevRef.current += 1
                                setConnectCustomAppMode(e.target.value as 'strict' | 'optional')
                              }}
                              style={{ ...styles.selectInput, width: '100%' }}
                            >
                              <option value="strict">Strict (Block older builds)</option>
                              <option value="optional">Optional (Allow older builds)</option>
                            </RymonSelect>
                          </div>

                          <button
                            type="button"
                            onClick={async () => {
                              const trimmed = connectCustomAppName.trim()
                              if (!trimmed) {
                                showToast('Please type an app name first.')
                                return
                              }
                              const cleanVer = connectCustomAppVersion.trim() || '1.0.0'
                              if (!isComparableSemVer(cleanVer)) {
                                showToast('❌ Invalid Version format (use e.g. 1.0.0 or 1.1.1)')
                                return
                              }
                              const regRevAtStart = connectRegFormRevRef.current
                              const opScope = getCurrentSessionScopeId()
                              try {
                                const { apps: updated, commitVersion, app: storedApp, alreadyExists } = await addRegisteredAppWithResult(
                                  {
                                    name: trimmed,
                                    platform: 'Android Mobile',
                                    icon: '🎮',
                                    version: cleanVer,
                                    min_version: cleanVer,
                                    version_mode: connectCustomAppMode,
                                    force_update: connectCustomAppMode !== 'optional',
                                    description: 'Isolated KeyAuth Application'
                                  },
                                  opScope
                                )
                                commitRegisteredAppsFromWrite(updated, commitVersion, opScope)
                                if (!isRegistrySessionActive(opScope)) return
                                const storedPolicy = resolveEffectiveAppVersionPolicy(
                                  storedApp,
                                  committedSecurityPolicyRef.current
                                )
                                if (connectRegFormRevRef.current === regRevAtStart) {
                                  const nextSelectionKey = storedApp.id || storedApp.name
                                  setIsRegisteringConnectApp(false)
                                  setConnectSelectedApp(nextSelectionKey)
                                  setConnectCustomAppVersion('1.0.0')
                                  setConnectCustomAppMode('strict')
                                  try {
                                    localStorage.setItem('rymon_connect_selected_app', nextSelectionKey)
                                  } catch {}
                                }
                                showToast(
                                  alreadyExists
                                    ? `ℹ️ "${storedApp.name}" already exists (v${storedPolicy.version} • ${storedPolicy.versionMode.toUpperCase()})`
                                    : `✅ Registered "${storedApp.name}" (v${storedPolicy.version} • ${storedPolicy.versionMode.toUpperCase()})!`
                                )
                              } catch (err: unknown) {
                                if (isRegistrySessionActive(opScope)) {
                                  const msg = err instanceof Error ? err.message : 'Failed to register app'
                                  showToast(`❌ ${msg}`)
                                }
                              }
                            }}
                            className="sg-cta-glow"
                            style={{
                              ...styles.submitBtn,
                              marginTop: 0,
                              padding: '10px 16px',
                              fontWeight: 800,
                              whiteSpace: 'nowrap'
                            }}
                          >
                            💾 Save &amp; Activate
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Live App Version Control Deck (Works for external kernal & every custom app) */}
                    {!isRegisteringConnectApp && (
                      <div
                        className="sg-card-box"
                        style={{
                          marginTop: '16px',
                          padding: '16px 18px',
                          borderRadius: '14px',
                          background: 'rgba(5, 3, 11, 0.78)',
                          border: '1px solid var(--accent-rim)',
                          boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.1)'
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px', marginBottom: '12px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                            <span style={{ fontSize: '12px', fontWeight: 800, color: '#f8fafc', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                              🛡️ Live Version Lock · {effectiveConnectAppName}
                            </span>
                            <span
                              className="sg-mono-num"
                              style={{
                                fontSize: '10.5px',
                                fontWeight: 800,
                                padding: '3px 9px',
                                borderRadius: '999px',
                                background:
                                  effectiveVersionPolicy.versionMode === 'strict'
                                    ? 'rgba(239, 68, 68, 0.14)'
                                    : effectiveVersionPolicy.versionMode === 'minimum'
                                    ? 'rgba(245, 158, 11, 0.14)'
                                    : 'rgba(16, 185, 129, 0.14)',
                                border: `1px solid ${
                                  effectiveVersionPolicy.versionMode === 'strict'
                                    ? 'rgba(239, 68, 68, 0.42)'
                                    : effectiveVersionPolicy.versionMode === 'minimum'
                                    ? 'rgba(245, 158, 11, 0.42)'
                                    : 'rgba(16, 185, 129, 0.4)'
                                }`,
                                color:
                                  effectiveVersionPolicy.versionMode === 'strict'
                                    ? '#fca5a5'
                                    : effectiveVersionPolicy.versionMode === 'minimum'
                                    ? '#fde047'
                                    : '#6ee7b7'
                              }}
                            >
                              {effectiveVersionPolicy.versionMode === 'strict'
                                ? `🔒 STRICT v${effectiveAppVersion}+ (OLDER BLOCKED)`
                                : effectiveVersionPolicy.versionMode === 'minimum'
                                ? `🟡 MIN v${effectiveVersionPolicy.minVersion}+ (LATEST v${effectiveAppVersion})`
                                : `🟢 OPTIONAL (NO VERSION BLOCK • LATEST v${effectiveAppVersion})`}
                            </span>
                          </div>
                          <span style={{ fontSize: '11px', color: '#94a3b8' }}>
                            Update version here → older builds stop connecting automatically (~120s edge / instant RPC)
                          </span>
                        </div>

                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(170px, 100%), 1fr))', gap: '10px', alignItems: 'end' }}>
                          <div>
                            <label htmlFor="connect-version-active" style={styles.formLabel}>ACTIVE VERSION</label>
                            <input
                              id="connect-version-active"
                              type="text"
                              value={connectDraftVersion}
                              onChange={(e) => setConnectDraftVersion(e.target.value)}
                              placeholder="1.0.0"
                              className="sg-mono-num"
                              style={{ ...styles.keyInput, width: '100%', fontFamily: 'var(--mono-font)', color: '#05df72', fontWeight: 700 }}
                            />
                          </div>

                          <div>
                            <label htmlFor="connect-version-rule" style={styles.formLabel}>ENFORCEMENT RULE</label>
                            <RymonSelect
                              id="connect-version-rule"
                              value={connectDraftMode}
                              onChange={(e) => setConnectDraftMode(e.target.value as KeyAuthVersionMode)}
                              style={{ ...styles.selectInput, width: '100%' }}
                            >
                              <option value="strict">🔒 Strict (vLatest+ Required, Block Old)</option>
                              <option value="minimum">🟡 Minimum (vMin+ Required)</option>
                              <option value="optional">🟢 Optional (No Version Block)</option>
                            </RymonSelect>
                          </div>

                          {connectDraftMode === 'minimum' && (
                            <div>
                              <label htmlFor="connect-version-min" style={styles.formLabel}>MIN ALLOWED VERSION</label>
                              <input
                                id="connect-version-min"
                                type="text"
                                value={connectDraftMinVersion}
                                onChange={(e) => setConnectDraftMinVersion(e.target.value)}
                                placeholder="1.0.0"
                                className="sg-mono-num"
                                style={{ ...styles.keyInput, width: '100%', fontFamily: 'var(--mono-font)' }}
                              />
                            </div>
                          )}

                          <div>
                            <label htmlFor="connect-version-download-url" style={styles.formLabel}>UPDATE DOWNLOAD URL (OPTIONAL)</label>
                            <input
                              id="connect-version-download-url"
                              type="url"
                              value={connectDraftDownloadUrl}
                              onChange={(e) => setConnectDraftDownloadUrl(e.target.value)}
                              placeholder="https://greenvest.shop/download"
                              style={{ ...styles.keyInput, width: '100%' }}
                            />
                          </div>

                          <button
                            type="button"
                            onClick={handleSaveConnectAppVersion}
                            disabled={connectVersionSaving}
                            className="sg-cta-glow"
                            style={{
                              ...styles.submitBtn,
                              marginTop: 0,
                              padding: '10px 16px',
                              fontWeight: 800,
                              opacity: connectVersionSaving ? 0.6 : 1,
                              cursor: connectVersionSaving ? 'not-allowed' : 'pointer',
                              whiteSpace: 'nowrap'
                            }}
                          >
                            {connectVersionSaving ? 'Publishing...' : `🚀 Update to v${connectDraftVersion.trim() || '1.0.0'}`}
                          </button>
                          {connectConflictPending && (
                            <button
                              type="button"
                              onClick={() => {
                                const liveRow = findRegisteredAppEntry(registeredApps, connectSelectedApp)
                                const liveEff = resolveEffectiveAppVersionPolicy(liveRow, committedSecurityPolicy)
                                const liveDl = String(liveRow?.download_url || '').trim()
                                const liveExplicit = Boolean(liveRow?.version_mode) || typeof liveRow?.force_update === 'boolean'
                                connectBaselineRef.current = {
                                  app: liveRow?.name || effectiveConnectAppName,
                                  version: liveEff.version,
                                  minVersion: liveEff.minVersion,
                                  versionMode: liveEff.versionMode,
                                  snapshotMode: liveRow && isCanonicalPrimaryAppRow(liveRow) && !liveExplicit ? 'inherit' : liveEff.versionMode,
                                  downloadUrl: liveDl
                                }
                                setConnectDraftVersion(liveEff.version)
                                setConnectDraftMinVersion(liveEff.minVersion)
                                setConnectDraftMode(liveEff.versionMode)
                                setConnectDraftDownloadUrl(liveDl)
                                setConnectConflictPending(false)
                                showToast(`↩️ Reloaded live v${liveEff.version} (${liveEff.versionMode.toUpperCase()}) settings.`)
                              }}
                              style={{
                                ...styles.chipBtn,
                                padding: '9px 12px',
                                fontSize: '11.5px',
                                fontWeight: 700,
                                color: '#fde68a',
                                borderColor: 'rgba(245, 158, 11, 0.45)',
                                background: 'rgba(245, 158, 11, 0.12)',
                                whiteSpace: 'nowrap'
                              }}
                            >
                              ↩️ Discard Draft
                            </button>
                          )}
                        </div>

                        {pendingPolicyMirrorRetry && (
                          <div
                            style={{
                              marginTop: '12px',
                              padding: '10px 14px',
                              borderRadius: '10px',
                              background: 'rgba(245, 158, 11, 0.12)',
                              border: '1px solid rgba(245, 158, 11, 0.4)',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              flexWrap: 'wrap',
                              gap: '10px'
                            }}
                          >
                            <div style={{ fontSize: '11.5px', color: '#fde68a', fontWeight: 600, flex: 1, minWidth: '200px' }}>
                              {pendingPolicyMirrorRetry.failedGlobalBaseline
                                ? `Saved external kernal v${pendingPolicyMirrorRetry.version}, but Global Security Policy mirror needs confirmation (${pendingPolicyMirrorRetry.error}).`
                                : `Saved external kernal v${pendingPolicyMirrorRetry.version}, but Global Security Policy baseline could not be verified (${pendingPolicyMirrorRetry.error}).`}
                            </div>
                            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                              <button
                                type="button"
                                disabled={editAppLoading}
                                onClick={() => handleRetryGlobalPolicyMirror(false)}
                                style={{
                                  ...styles.chipBtn,
                                  padding: '7px 14px',
                                  background: 'rgba(245, 158, 11, 0.22)',
                                  border: '1px solid rgba(245, 158, 11, 0.5)',
                                  color: '#fbbf24',
                                  fontWeight: 800,
                                  fontSize: '11px',
                                  cursor: editAppLoading ? 'not-allowed' : 'pointer'
                                }}
                              >
                                {editAppLoading
                                  ? 'SYNCING MIRROR...'
                                  : pendingPolicyMirrorRetry.failedGlobalBaseline
                                    ? 'CONFIRM & MIRROR TO GLOBAL POLICY'
                                    : 'REVIEW GLOBAL POLICY & RECONCILE'}
                              </button>
                              <button
                                type="button"
                                disabled={editAppLoading}
                                onClick={() => {
                                  setPendingPolicyMirrorRetry(null)
                                }}
                                style={{
                                  ...styles.chipBtn,
                                  padding: '7px 10px',
                                  fontSize: '11px',
                                  color: '#cbd5e1'
                                }}
                                title="Dismiss pending global mirror sync"
                              >
                                Dismiss
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Live Credentials, Enforcement Strip, Drop-in SDKs & Sandbox (Only after Save & Activate) */}
                    {isRegisteringConnectApp ? (
                      <div
                        className="sg-card-box sg-spotlight-card"
                        style={{
                          marginTop: '18px',
                          padding: '22px',
                          borderRadius: '14px',
                          border: '1px dashed var(--accent-rim)',
                          background: 'rgba(5, 3, 11, 0.72)',
                          textAlign: 'center',
                          color: '#cbd5e1',
                          fontSize: '13px',
                          lineHeight: '1.6'
                        }}
                      >
                        🔐 Enter your application name, initial version (e.g. <code>1.0.0</code>), and gate mode above, then click <strong>💾 Save &amp; Activate</strong> to generate its live App Secret, SDK code snippets, and Edge Test Sandbox.
                      </div>
                    ) : (
                      <>
                    {/* 4 Credential Mini Cards */}
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(205px, 100%), 1fr))', gap: '12px', marginTop: '16px' }}>
                      {/* Name */}
                      <div style={{ background: 'rgba(5, 3, 11, 0.78)', padding: '12px 14px', borderRadius: '12px', border: '1px solid rgba(255, 255, 255, 0.1)', borderTop: '1px solid rgba(255, 255, 255, 0.18)', boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.08)' }}>
                        <div style={{ fontSize: '10.5px', color: '#64748b', fontWeight: 800, textTransform: 'uppercase' }}>
                          APPLICATION NAME (<code>name</code>)
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: '4px' }}>
                          <span className="sg-mono-num" style={{ fontFamily: 'var(--mono-font)', fontSize: '13px', color: '#05df72', fontWeight: 700 }}>
                            "{effectiveConnectAppName}"
                          </span>
                          <button
                            onClick={() => {
                              void copyWithFeedback(effectiveConnectAppName, 'Copied App Name')
                            }}
                            style={styles.miniCopyBtn}
                            title="Copy Name"
                          >
                            📋
                          </button>
                        </div>
                      </div>

                      {/* Owner ID */}
                      <div style={{ background: 'rgba(5, 3, 11, 0.78)', padding: '12px 14px', borderRadius: '12px', border: '1px solid rgba(255, 255, 255, 0.1)', borderTop: '1px solid rgba(255, 255, 255, 0.18)', boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.08)' }}>
                        <div style={{ fontSize: '10.5px', color: '#64748b', fontWeight: 800, textTransform: 'uppercase' }}>
                          OWNER ID (<code>ownerid</code>)
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: '4px' }}>
                          <span className="sg-mono-num" style={{ fontFamily: 'var(--mono-font)', fontSize: '13px', color: 'var(--accent-bright)', fontWeight: 700 }}>
                            "{ownerUsername}"
                          </span>
                          <button
                            onClick={() => {
                              void copyWithFeedback(ownerUsername, 'Copied Owner ID')
                            }}
                            style={styles.miniCopyBtn}
                            title="Copy Owner ID"
                          >
                            📋
                          </button>
                        </div>
                      </div>

                      {/* App Secret */}
                      <div style={{ background: 'rgba(5, 3, 11, 0.78)', padding: '12px 14px', borderRadius: '12px', border: '1px solid rgba(255, 255, 255, 0.1)', borderTop: '1px solid rgba(255, 255, 255, 0.18)', boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.08)' }}>
                        <div style={{ fontSize: '10.5px', color: '#64748b', fontWeight: 800, textTransform: 'uppercase' }}>
                          APP SECRET (<code>secret</code>)
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: '4px' }}>
                          <span style={{ fontFamily: 'var(--mono-font)', fontSize: '12px', color: '#ffb700', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '140px' }} title={currentSecret}>
                            {currentSecret.substring(0, 16)}...
                          </span>
                          <button
                            onClick={() => {
                              void copyWithFeedback(currentSecret, 'Copied App Secret')
                            }}
                            style={styles.miniCopyBtn}
                            title="Copy Secret"
                          >
                            📋
                          </button>
                        </div>
                      </div>

                      {/* Version & Gateway */}
                      <div style={{ background: 'rgba(5, 3, 11, 0.78)', padding: '12px 14px', borderRadius: '12px', border: '1px solid rgba(255, 255, 255, 0.1)', borderTop: '1px solid rgba(255, 255, 255, 0.18)', boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.08)' }}>
                        <div style={{ fontSize: '10.5px', color: '#64748b', fontWeight: 800, textTransform: 'uppercase' }}>
                          VERSION &amp; GATEWAY
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: '4px' }}>
                          <span className="sg-mono-num" style={{ fontFamily: 'var(--mono-font)', fontSize: '12px', color: '#cbd5e1' }}>
                            v{effectiveAppVersion} ({effectiveVersionPolicy.versionMode}) · greenvest.shop
                          </span>
                          <button
                            onClick={() => {
                              void copyWithFeedback('https://greenvest.shop/connect', 'Copied Gateway URL')
                            }}
                            style={styles.miniCopyBtn}
                            title="Copy Gateway URL"
                          >
                            📋
                          </button>
                        </div>
                      </div>
                    </div>

                    {/* Quick Copy KeyAuth::Api(...) One-Liner Box */}
                    <div
                      className="sg-card-box"
                      style={{
                        marginTop: '16px',
                        background: 'rgba(5, 3, 11, 0.88)',
                        border: '1px solid rgba(5, 223, 114, 0.34)',
                        borderTop: '1px solid rgba(5, 223, 114, 0.5)',
                        borderRadius: '12px',
                        padding: '12px 16px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        flexWrap: 'wrap',
                        gap: '12px'
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flex: 1, minWidth: 0 }}>
                        <span style={{ fontSize: '14px' }}>⚡</span>
                        <code style={{ fontFamily: 'Consolas, monospace', fontSize: '12.5px', color: '#05df72', wordBreak: 'break-all' }}>
                          KeyAuth::Api("{effectiveConnectAppName}", "{ownerUsername}", "{currentSecret.substring(0, 16)}...", "{effectiveAppVersion}");
                        </code>
                      </div>
                      <button
                        onClick={() => {
                          const code = `KeyAuth::Api(\n    "${effectiveConnectAppName}",\n    "${ownerUsername}",\n    "${currentSecret}",\n    "${effectiveAppVersion}"\n);`
                          void copyWithFeedback(code, 'Copied KeyAuth::Api(...) Initialization Code!')
                        }}
                        style={{
                          ...styles.chipBtn,
                          background: 'linear-gradient(135deg, #05df72 0%, #047857 100%)',
                          color: '#07090e',
                          fontWeight: 800,
                          fontSize: '11.5px',
                          padding: '6px 14px',
                          border: 'none',
                          cursor: 'pointer'
                        }}
                      >
                        📋 Copy KeyAuth::Api(...) Block
                      </button>
                    </div>
                      </>
                    )}
                  </div>

                  {!isRegisteringConnectApp && (
                    <>
                  {/* 2. Sleek Active Enforcement Strip (Replaces old legacy banner) */}
                  <div
                    className="sg-card-box sg-spotlight-card"
                    style={{
                      marginBottom: '22px',
                      padding: '12px 16px',
                      borderRadius: '14px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      flexWrap: 'wrap',
                      gap: '10px'
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: '12px', color: '#cbd5e1' }}>
                      <span style={{ ...styles.cyanMiniBadge, marginLeft: 0 }}>
                        🔐 Strict Secret + App Isolation ({effectiveConnectAppName})
                      </span>
                      <span style={{ ...styles.cyanMiniBadge, marginLeft: 0, background: 'rgba(5, 223, 114, 0.12)', borderColor: 'rgba(5, 223, 114, 0.35)', color: '#05df72' }}>
                        ⚡ 0-DB Edge Version Check
                      </span>
                      <span style={{ fontSize: '11.5px', color: '#94a3b8' }}>
                        Keys are scoped per app and every build must match active version rules.
                      </span>
                    </div>
                  </div>

                  {/* 3. Main Two-Column Layout: Drop-in Code & Test Sandbox */}
                  <div className="sg-dual-grid" style={{ display: 'grid', gridTemplateColumns: '1.2fr 1fr', gap: '24px', alignItems: 'start' }}>
                    {/* Left Column: Drop-in KeyAuth Client Code */}
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '24px' }}>
                      <div className="sg-management-card" style={styles.managementCard}>
                        <div style={styles.cardHeader}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                            <div style={{ ...styles.actionIconCircle, background: 'rgba(5, 223, 114, 0.15)', color: '#05df72' }}>
                              💻
                            </div>
                            <div>
                              <h3 style={{ margin: 0, fontSize: '18px', color: '#f8fafc' }}>
                                Drop-in KeyAuth Client Classes ({effectiveConnectAppName})
                              </h3>
                              <div style={{ fontSize: '13px', color: '#94a3b8', marginTop: '2px' }}>
                                Ready-to-compile client classes with <code>KeyAuth::Api</code> and <code>KeyAuth.license()</code>
                              </div>
                            </div>
                          </div>
                        </div>

                        {/* Code Snippet Tabs */}
                        <div style={{ display: 'flex', gap: '8px', marginTop: '16px', borderBottom: '1px solid rgba(255, 255, 255, 0.08)', paddingBottom: '10px', flexWrap: 'wrap' }}>
                          <button
                            type="button"
                            onClick={() => setCodeSnippetTab('cpp')}
                            style={{
                              ...styles.chipBtn,
                              background: codeSnippetTab === 'cpp' ? 'var(--accent-soft)' : 'rgba(5, 3, 11, 0.65)',
                              color: codeSnippetTab === 'cpp' ? 'var(--accent-bright)' : '#94a3b8',
                              border: codeSnippetTab === 'cpp' ? '1px solid var(--accent-rim)' : '1px solid rgba(255, 255, 255, 0.08)',
                              fontWeight: 700
                            }}
                          >
                            ⚡ C / C++ (Android JNI &amp; Daemon)
                          </button>
                          <button
                            type="button"
                            onClick={() => setCodeSnippetTab('csharp')}
                            style={{
                              ...styles.chipBtn,
                              background: codeSnippetTab === 'csharp' ? 'rgba(56, 189, 248, 0.2)' : 'rgba(5, 3, 11, 0.65)',
                              color: codeSnippetTab === 'csharp' ? '#38bdf8' : '#94a3b8',
                              border: codeSnippetTab === 'csharp' ? '1px solid #38bdf8' : '1px solid rgba(255, 255, 255, 0.08)',
                              fontWeight: 700
                            }}
                          >
                            🔷 C# (.NET / Unity / WPF)
                          </button>

                          <button
                            type="button"
                            onClick={() => setCodeSnippetTab('java')}
                            style={{
                              ...styles.chipBtn,
                              background: codeSnippetTab === 'java' ? 'rgba(5, 223, 114, 0.2)' : 'rgba(5, 3, 11, 0.65)',
                              color: codeSnippetTab === 'java' ? '#05df72' : '#94a3b8',
                              border: codeSnippetTab === 'java' ? '1px solid #05df72' : '1px solid rgba(255, 255, 255, 0.08)',
                              fontWeight: 700
                            }}
                          >
                            📱 Android (Java / Kotlin APK)
                          </button>
                          <button
                            type="button"
                            onClick={() => setCodeSnippetTab('python')}
                            style={{
                              ...styles.chipBtn,
                              background: codeSnippetTab === 'python' ? 'rgba(168, 85, 247, 0.2)' : 'rgba(5, 3, 11, 0.65)',
                              color: codeSnippetTab === 'python' ? '#c084fc' : '#94a3b8',
                              border: codeSnippetTab === 'python' ? '1px solid #c084fc' : '1px solid rgba(255, 255, 255, 0.08)',
                              fontWeight: 700
                            }}
                          >
                            🐍 Python
                          </button>
                          <button
                            type="button"
                            onClick={() => setCodeSnippetTab('curl')}
                            style={{
                              ...styles.chipBtn,
                              background: codeSnippetTab === 'curl' ? 'rgba(255, 183, 0, 0.2)' : 'rgba(5, 3, 11, 0.65)',
                              color: codeSnippetTab === 'curl' ? '#ffb700' : '#94a3b8',
                              border: codeSnippetTab === 'curl' ? '1px solid #ffb700' : '1px solid rgba(255, 255, 255, 0.08)',
                              fontWeight: 700
                            }}
                          >
                            🌐 cURL / REST
                          </button>
                        </div>

                        {/* Snippet Code Container */}
                        <div style={{ marginTop: '12px', position: 'relative' }}>
                          <button
                            onClick={() => {
                              let textToCopy = cppSnippet
                              if (codeSnippetTab === 'csharp') textToCopy = csharpSnippet
                              else if (codeSnippetTab === 'java') textToCopy = javaSnippet
                              else if (codeSnippetTab === 'python') textToCopy = pythonSnippet
                              else if (codeSnippetTab === 'curl') textToCopy = curlSnippet
                              void copyWithFeedback(textToCopy, `Copied ${codeSnippetTab.toUpperCase()} KeyAuth Code`)
                            }}
                            style={{
                              position: 'absolute',
                              top: '10px',
                              right: '10px',
                              background: 'rgba(11, 8, 19, 0.92)',
                              border: '1px solid var(--accent-rim)',
                              borderRadius: '8px',
                              color: 'var(--accent-bright)',
                              fontSize: '11px',
                              padding: '5px 12px',
                              cursor: 'pointer',
                              fontWeight: 700,
                              zIndex: 2
                            }}
                          >
                            📋 Copy Code
                          </button>

                          <pre style={{
                            background: '#04060a',
                            border: '1px solid rgba(30, 41, 59, 0.8)',
                            borderRadius: '10px',
                            padding: '16px',
                            fontSize: '11.5px',
                            fontFamily: 'Consolas, monospace',
                            color: '#cbd5e1',
                            overflowX: 'auto',
                            lineHeight: '1.5',
                            maxHeight: '440px'
                          }}>
                            {codeSnippetTab === 'cpp' && cppSnippet}
                            {codeSnippetTab === 'csharp' && csharpSnippet}
                            {codeSnippetTab === 'java' && javaSnippet}
                            {codeSnippetTab === 'python' && pythonSnippet}
                            {codeSnippetTab === 'curl' && curlSnippet}
                          </pre>
                        </div>
                      </div>
                    </div>

                    {/* Right Column: Live KeyAuth Test Sandbox */}
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '24px' }}>
                      <div className="sg-management-card" style={styles.managementCard}>
                        <div style={styles.cardHeader}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                            <div style={{ ...styles.actionIconCircle, background: 'rgba(255, 183, 0, 0.15)', color: '#ffb700' }}>
                              🧪
                            </div>
                            <div>
                              <h3 style={{ margin: 0, fontSize: '18px', color: '#f8fafc' }}>
                                Live KeyAuth Verification Sandbox
                              </h3>
                              <div style={{ fontSize: '13px', color: '#94a3b8', marginTop: '2px' }}>
                                Test <code>KeyAuth.license()</code> live against edge gateway for <strong>{effectiveConnectAppName}</strong>
                              </div>
                            </div>
                          </div>
                        </div>

                        <div style={{ marginTop: '20px' }}>
                          {/* Active App Target Indicator */}
                          <div style={{ padding: '9px 12px', background: 'var(--accent-soft)', borderRadius: '10px', border: '1px solid var(--accent-rim)', marginBottom: '14px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <span style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 800 }}>TARGET APP:</span>
                            <span className="sg-mono-num" style={{ fontFamily: 'var(--mono-font)', fontSize: '12px', color: 'var(--accent-bright)', fontWeight: 700 }}>
                              {effectiveConnectAppName}
                            </span>
                          </div>

                          {/* Key Input */}
                          <div style={styles.formGroup}>
                            <label htmlFor="connect-sandbox-key" style={styles.formLabel}>LICENSE KEY TO TEST</label>
                            <div style={{ display: 'flex', gap: '8px' }}>
                              <input
                                id="connect-sandbox-key"
                                type="text"
                                value={testConnectKey}
                                onChange={(e) => setTestConnectKey(e.target.value.toUpperCase())}
                                placeholder="Enter key e.g. RYMON-FF-XXXX-XXXX"
                                style={{ ...styles.keyInput, flex: 1 }}
                              />
                              {keysList.length > 0 && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    const matching = keysList.find(k =>
                                      String(k?.game || PRIMARY_APP_NAME).trim().toLowerCase() === effectiveConnectAppName.toLowerCase()
                                    );
                                    const keyToPick = matching || keysList[0];
                                    setTestConnectKey(keyToPick.license_key);
                                    showToast(`Picked key (${keyToPick.game}): ${keyToPick.license_key.substring(0, 10)}...`);
                                  }}
                                  style={{ ...styles.chipBtn, fontSize: '11px', whiteSpace: 'nowrap' }}
                                  title="Pick key matching current app selection"
                                >
                                  Pick Key
                                </button>
                              )}
                            </div>
                          </div>

                          {/* HWID & Client Version Inputs */}
                          <div className="sg-form-grid-2col" style={{ display: 'grid', gridTemplateColumns: '1.3fr 1fr', gap: '10px' }}>
                            <div style={styles.formGroup}>
                              <label htmlFor="connect-sandbox-hwid" style={styles.formLabel}>DEVICE HARDWARE ID (HWID / SERIAL)</label>
                              <input
                                id="connect-sandbox-hwid"
                                type="text"
                                value={testConnectHwid}
                                onChange={(e) => setTestConnectHwid(e.target.value)}
                                placeholder="e.g. DEVICE-SIM-ANDROID-9981"
                                style={styles.keyInput}
                              />
                            </div>
                            <div style={styles.formGroup}>
                              {(() => {
                                const rejectThreshold = effectiveVersionPolicy.forceUpdate
                                  ? effectiveVersionPolicy.enforcedVersion
                                  : effectiveAppVersion
                                const sampleOld = computeOlderSemVerSample(rejectThreshold)
                                return (
                                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', marginBottom: '6px', flexWrap: 'wrap' }}>
                                    <label htmlFor="connect-sandbox-version" style={{ ...styles.formLabel, marginBottom: 0 }}>
                                      CLIENT VERSION {effectiveVersionPolicy.forceUpdate ? '*' : '(OPTIONAL)'}
                                    </label>
                                    <div style={{ display: 'flex', gap: '4px' }}>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          testConnectIsAutoRef.current = true
                                          setTestConnectVersion(effectiveAppVersion)
                                        }}
                                        style={{ ...styles.chipBtn, padding: '2px 7px', minHeight: '22px', fontSize: '10px', color: '#05df72', borderColor: 'rgba(5, 223, 114, 0.35)' }}
                                      >
                                        v{effectiveAppVersion}
                                      </button>
                                      <button
                                        type="button"
                                        disabled={!sampleOld}
                                        onClick={() => {
                                          if (sampleOld) {
                                            testConnectIsAutoRef.current = false
                                            setTestConnectVersion(sampleOld)
                                          }
                                        }}
                                        title={
                                          sampleOld
                                            ? `Set v${sampleOld} (below active threshold v${rejectThreshold})`
                                            : `No lower numeric version exists below v${rejectThreshold}`
                                        }
                                        style={{
                                          ...styles.chipBtn,
                                          padding: '2px 7px',
                                          minHeight: '22px',
                                          fontSize: '10px',
                                          color: sampleOld ? '#fca5a5' : '#64748b',
                                          borderColor: sampleOld ? 'rgba(239, 68, 68, 0.35)' : 'rgba(100, 116, 139, 0.25)',
                                          opacity: sampleOld ? 1 : 0.55,
                                          cursor: sampleOld ? 'pointer' : 'not-allowed'
                                        }}
                                      >
                                        {sampleOld ? `Test Old (v${sampleOld})` : 'No Lower Ver'}
                                      </button>
                                    </div>
                                  </div>
                                )
                              })()}
                              <input
                                id="connect-sandbox-version"
                                type="text"
                                value={testConnectVersion}
                                onChange={(e) => {
                                  testConnectIsAutoRef.current = false
                                  setTestConnectVersion(e.target.value)
                                }}
                                placeholder={effectiveAppVersion}
                                style={styles.keyInput}
                              />
                            </div>
                          </div>

                          {/* Submit Test Buttons */}
                          <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', marginTop: '8px' }}>
                            <button
                              type="button"
                              onClick={() => handleTestConnectApi(false)}
                              disabled={testConnectLoading}
                              className="sg-cta-glow"
                              style={{
                                ...styles.submitBtn,
                                flex: 1,
                                minWidth: '200px',
                                fontWeight: 800
                              }}
                            >
                              {testConnectLoading ? 'CONNECTING & VERIFYING...' : `🚀 TEST KEYAUTH LOGIN (${effectiveConnectAppName})`}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleTestConnectApi(true)}
                              disabled={testConnectLoading}
                              style={{
                                ...styles.chipBtn,
                                padding: '10px 14px',
                                borderRadius: '10px',
                                background: 'var(--accent-soft)',
                                border: '1px solid var(--accent-rim)',
                                color: 'var(--accent-bright)',
                                fontWeight: 800,
                                fontSize: '11.5px',
                                cursor: 'pointer'
                              }}
                              title="Runs POST mode=version purely against Cloudflare Edge cache (0 Supabase DB queries)"
                            >
                              ⚡ Edge Version Check (0 DB)
                            </button>
                          </div>

                          {/* Live Response Terminal */}
                          <div style={{ marginTop: '20px' }}>
                            <div style={{ fontSize: '11px', color: '#64748b', fontWeight: 700, marginBottom: '6px' }}>
                              LIVE KEYAUTH RESPONSE TERMINAL:
                            </div>
                            <div style={{
                              background: 'rgba(5, 3, 11, 0.88)',
                              border: '1px solid var(--accent-rim)',
                              borderRadius: '12px',
                              padding: '14px',
                              fontFamily: 'var(--mono-font)',
                              fontSize: '11.5px',
                              color: 'var(--accent-bright)',
                              minHeight: '140px',
                              maxHeight: '260px',
                              overflowY: 'auto',
                              whiteSpace: 'pre-wrap'
                            }}>
                              {testConnectResult || `// Select an app, enter your key, and click "TEST KEYAUTH LOGIN" to simulate APK verification...`}
                            </div>
                          </div>
                        </div>
                      </div>

                      {/* Protocol Contract Card */}
                      <div className="sg-card-box" style={{ padding: '16px 18px', background: 'var(--glass-bg)', borderRadius: '14px', border: '1px solid rgba(255, 255, 255, 0.1)', fontSize: '12px' }}>
                        <div style={{ color: '#f8fafc', fontWeight: 700, marginBottom: '8px', fontSize: '13px' }}>
                          📋 Gateway Request &amp; Response Contract
                        </div>
                        <div style={{ color: '#94a3b8', lineHeight: '1.7' }}>
                          • <strong>Gateway URL:</strong> <code>https://greenvest.shop/connect</code> (Cloudflare Edge Proxy)<br />
                          • <strong>Required Header:</strong> <code>Content-Type: application/json</code><br />
                          • <strong>Required Fields:</strong>{' '}
                          <code>
                            {effectiveVersionPolicy.versionMode === 'optional'
                              ? `{"user_key": "...", "serial": "...", "app": "${effectiveConnectAppName}", "secret": "${currentSecret.substring(0, 12)}..."}`
                              : `{"user_key": "...", "serial": "...", "app": "${effectiveConnectAppName}", "secret": "${currentSecret.substring(0, 12)}...", "version": "${effectiveAppVersion}"}`}
                          </code>
                          {effectiveVersionPolicy.versionMode === 'optional' && (
                            <> (optional <code>"version": "{effectiveAppVersion}"</code>)</>
                          )}
                          <br />
                          • <strong>Version Threshold:</strong>{' '}
                          {effectiveVersionPolicy.versionMode === 'strict'
                            ? `Strict — requires v${effectiveAppVersion} or newer (older or missing versions are blocked).`
                            : effectiveVersionPolicy.versionMode === 'minimum'
                            ? `Minimum — requires v${effectiveVersionPolicy.minVersion} or newer (latest v${effectiveAppVersion}).`
                            : `Optional — version is not required; older builds still connect with an optional update hint.`}
                          <br />
                          • <strong>Response Fields:</strong><br />
                          &nbsp;&nbsp;&nbsp;&nbsp;<code>status</code> (boolean): Key authenticity, secret &amp; device match<br />
                          &nbsp;&nbsp;&nbsp;&nbsp;<code>is_paused</code> (boolean): Reseller pause status<br />
                          &nbsp;&nbsp;&nbsp;&nbsp;<code>expires_at</code> (ISO 8601 string): Exact expiration timestamp<br />
                          &nbsp;&nbsp;&nbsp;&nbsp;<code>game / app</code> (string): Target game/app name<br />
                          &nbsp;&nbsp;&nbsp;&nbsp;<code>reason</code> (string): Error reason if rejected (e.g. <em>App Mismatch!</em> or <em>Invalid App Secret!</em>)
                        </div>
                      </div>
                    </div>
                  </div>
                    </>
                  )}
                </div>
              );
            })()}            {/* 12B. APP MANAGER (MULTI-APP ECOSYSTEM & PURE KEYAUTH) */}
            {activeTab === 'apps' && isRootOwner && (
              <div className="sg-view-container" style={styles.viewContainer}>
                {/* Header Banner */}
                <div className="sg-banner-row" style={styles.bannerRow}>
                  <div>
                    <h2 style={styles.pageTitle}>Applications ({registeredApps.length})</h2>
                  </div>
                </div>

                {/* Metrics Grid */}
                <div className="sg-stat-grid sg-apps-stat-grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '16px', marginBottom: '24px' }}>
                  <div className="sg-management-card sg-spotlight-card" style={{ ...styles.managementCard, padding: '16px 20px' }}>
                    <div style={{ fontSize: '11px', color: '#64748b', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                      TOTAL APPLICATIONS
                    </div>
                    <div className="sg-mono-num" style={{ fontSize: '26px', fontWeight: 900, color: 'var(--accent-bright)', marginTop: '6px' }}>
                      {registeredApps.length}
                    </div>
                    <div style={{ fontSize: '11.5px', color: '#94a3b8', marginTop: '4px' }}>
                      Configured App Profiles
                    </div>
                  </div>

                  <div className="sg-management-card sg-spotlight-card" style={{ ...styles.managementCard, padding: '16px 20px' }}>
                    <div style={{ fontSize: '11px', color: '#64748b', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                      ACTIVE LICENSES
                    </div>
                    <div className="sg-mono-num" style={{ fontSize: '26px', fontWeight: 900, color: '#05df72', marginTop: '6px' }}>
                      {stats.active}
                    </div>
                    <div style={{ fontSize: '11.5px', color: '#94a3b8', marginTop: '4px' }}>
                      Currently Valid &amp; Running
                    </div>
                  </div>

                  <div className="sg-management-card sg-spotlight-card" style={{ ...styles.managementCard, padding: '16px 20px' }}>
                    <div style={{ fontSize: '11px', color: '#64748b', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                      DEVICE HWID PAIRINGS
                    </div>
                    <div className="sg-mono-num" style={{ fontSize: '26px', fontWeight: 900, color: 'var(--accent-core)', marginTop: '6px' }}>
                      {stats.hwidBound}
                    </div>
                    <div style={{ fontSize: '11.5px', color: '#94a3b8', marginTop: '4px' }}>
                      Hardware Signatures Locked
                    </div>
                  </div>

                  <div className="sg-management-card sg-spotlight-card" style={{ ...styles.managementCard, padding: '16px 20px' }}>
                    <div style={{ fontSize: '11px', color: '#64748b', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                      API GATEWAY
                    </div>
                    <div className="sg-mono-num" style={{ fontSize: '13px', fontWeight: 800, color: 'var(--accent-bright)', marginTop: '8px', wordBreak: 'break-all' }}>
                      greenvest.shop/connect
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        void copyWithFeedback('https://greenvest.shop/connect', 'Copied https://greenvest.shop/connect to clipboard!')
                      }}
                      style={{ ...styles.chipBtn, fontSize: '11px', marginTop: '8px', padding: '4px 10px', width: 'fit-content', minHeight: '30px' }}
                    >
                      Copy Endpoint
                    </button>
                  </div>
                </div>

                {/* Main 2-Column Grid */}
                <div className="sg-dual-grid" style={{ display: 'grid', gridTemplateColumns: '1.3fr 1fr', gap: '24px', alignItems: 'start' }}>
                  {/* Left Column: Configured Apps List */}
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                    <div className="sg-management-card" style={styles.managementCard}>
                      <div style={styles.cardHeader}>
                        <div>
                          <h3 style={{ margin: 0, fontSize: '18px', color: '#f8fafc' }}>
                            Configured Applications
                          </h3>
                        </div>
                      </div>

                      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginTop: '16px' }}>
                        {registeredApps.map((app) => {
                          const isProtectedPrimaryApp = isCanonicalPrimaryAppRow(app)
                          const isFf = isProtectedPrimaryApp
                          const appKeys = keysList.filter((k) => (k.game || '').toLowerCase() === String(app?.name || '').toLowerCase())
                          const activeAppKeys = appKeys.filter(
                            (k) => !isLicenseEffectivelyPaused(k) && k.status === 'ACTIVE' && !isLicenseEffectivelyExpired(k)
                          ).length
                          const appVerPolicy = resolveEffectiveAppVersionPolicy(app, committedSecurityPolicy)
                          const appCardKey = String(app.id || app.name)
                          const isFlipped = Boolean(flippedAppIds[appCardKey])
                          const appSecret = isOwner ? String(app?.secret || getAppSecret(app.name, registeredApps) || '').trim() : ''
                          const curlPayloadJson = appSecret
                            ? JSON.stringify({
                                mode: 'version',
                                app: app.name,
                                secret: appSecret,
                                version: appVerPolicy.version
                              })
                            : ''
                          const shellQuotedPayload = curlPayloadJson
                            ? `'${curlPayloadJson.replace(/'/g, `'\\''`)}'`
                            : ''
                          const quickCurlCmd = shellQuotedPayload
                            ? `curl -X POST "https://greenvest.shop/connect" -H "Content-Type: application/json" -d ${shellQuotedPayload}`
                            : ''

                          return (
                            <div key={appCardKey} className="sg-flip-perspective">
                              <div className={`sg-flip-card ${isFlipped ? 'is-flipped' : ''}`}>
                                {/* FRONT FACE: App Overview, Version Mode & Actions */}
                                <div
                                  className="sg-flip-face sg-flip-front sg-spotlight-card"
                                  aria-hidden={isFlipped}
                                  inert={isFlipped}
                                  style={{
                                    padding: '16px 18px',
                                    background: 'rgba(13, 17, 25, 0.94)',
                                    border:
                                      app.status === 'INACTIVE'
                                        ? '1px solid rgba(100, 116, 139, 0.25)'
                                        : isFf
                                          ? '1px solid rgba(16, 185, 129, 0.28)'
                                          : '1px solid rgba(255, 255, 255, 0.08)',
                                    boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.06)',
                                    borderRadius: '12px',
                                    display: 'flex',
                                    flexDirection: 'column',
                                    gap: '12px'
                                  }}
                                >
                                  {/* Top Row: Info */}
                                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '8px' }}>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                                      <span style={{ fontSize: '26px', width: '40px', height: '40px', borderRadius: '10px', background: 'rgba(255, 255, 255, 0.04)', border: '1px solid rgba(255, 255, 255, 0.08)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                                        {app.icon || (isFf ? '🔥' : '🔑')}
                                      </span>
                                      <div>
                                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                                          <span style={{ fontSize: '16px', fontWeight: 700, color: '#f8fafc' }}>
                                            {app.name}
                                          </span>
                                          {(() => {
                                            const st = String(app.status || 'ACTIVE').toUpperCase()
                                            const isMaint = st === 'MAINTENANCE'
                                            const isDisabled = st === 'INACTIVE'
                                            return (
                                              <span style={{
                                                ...styles.cyanMiniBadge,
                                                marginLeft: 0,
                                                background: isMaint
                                                  ? 'rgba(239, 68, 68, 0.14)'
                                                  : isDisabled
                                                    ? 'rgba(100, 116, 139, 0.16)'
                                                    : 'rgba(16, 185, 129, 0.12)',
                                                color: isMaint ? '#f87171' : isDisabled ? '#94a3b8' : '#34d399',
                                                border: `1px solid ${
                                                  isMaint
                                                    ? 'rgba(239, 68, 68, 0.35)'
                                                    : isDisabled
                                                      ? 'rgba(148, 163, 184, 0.3)'
                                                      : 'rgba(16, 185, 129, 0.3)'
                                                }`
                                              }}>
                                                {isMaint ? 'MAINTENANCE' : isDisabled ? 'DISABLED' : 'ONLINE'}
                                              </span>
                                            )
                                          })()}
                                          <span style={{
                                            fontSize: '11px',
                                            fontWeight: 700,
                                            color: '#cbd5e1',
                                            background: 'rgba(255, 255, 255, 0.05)',
                                            border: '1px solid rgba(255, 255, 255, 0.1)',
                                            padding: '2px 8px',
                                            borderRadius: '4px',
                                            fontVariantNumeric: 'tabular-nums'
                                          }}>
                                            v{appVerPolicy.version}
                                          </span>
                                          <span style={{
                                            fontSize: '10.5px',
                                            fontWeight: 700,
                                            color: appVerPolicy.versionMode === 'strict' ? '#f87171' : appVerPolicy.versionMode === 'minimum' ? '#fbbf24' : '#34d399',
                                            background: appVerPolicy.versionMode === 'strict' ? 'rgba(239, 68, 68, 0.1)' : appVerPolicy.versionMode === 'minimum' ? 'rgba(245, 158, 11, 0.1)' : 'rgba(16, 185, 129, 0.1)',
                                            border: `1px solid ${appVerPolicy.versionMode === 'strict' ? 'rgba(239, 68, 68, 0.28)' : appVerPolicy.versionMode === 'minimum' ? 'rgba(245, 158, 11, 0.28)' : 'rgba(16, 185, 129, 0.25)'}`,
                                            padding: '2px 8px',
                                            borderRadius: '4px',
                                            fontVariantNumeric: 'tabular-nums'
                                          }}>
                                            {appVerPolicy.versionMode === 'strict'
                                              ? `STRICT LOCK v${appVerPolicy.version}+`
                                              : appVerPolicy.versionMode === 'minimum'
                                                ? `MIN v${appVerPolicy.minVersion}+`
                                                : 'OPTIONAL'}
                                          </span>
                                          <span style={{ fontSize: '11px', color: '#64748b', background: 'rgba(255, 255, 255, 0.03)', border: '1px solid rgba(255, 255, 255, 0.06)', padding: '2px 8px', borderRadius: '4px' }}>
                                            {app.platform || 'Android Mobile'}
                                          </span>
                                        </div>
                                        {app.package_name && (
                                          <div style={{ fontFamily: 'monospace', fontSize: '11.5px', color: '#94a3b8', marginTop: '4px' }}>
                                            {app.package_name}
                                          </div>
                                        )}
                                        {app.description && (
                                          <div style={{ fontSize: '12px', color: '#64748b', marginTop: '2px' }}>
                                            {app.description}
                                          </div>
                                        )}
                                        {app.announcement && (
                                          <div style={{
                                            marginTop: '6px',
                                            padding: '6px 10px',
                                            borderRadius: '6px',
                                            background: 'rgba(245, 158, 11, 0.08)',
                                            border: '1px solid rgba(245, 158, 11, 0.25)',
                                            color: '#fbbf24',
                                            fontSize: '11.5px',
                                            fontWeight: 600
                                          }}>
                                            Broadcast: {app.announcement}
                                          </div>
                                        )}
                                        {app.download_url && (
                                          <div style={{ marginTop: '4px', fontSize: '11px', color: '#94a3b8', overflowWrap: 'anywhere', wordBreak: 'break-all' }}>
                                            Download:{' '}
                                            {/^https?:\/\//i.test(app.download_url.trim()) ? (
                                              <a href={app.download_url.trim()} target="_blank" rel="noopener noreferrer" style={{ color: '#cbd5e1', textDecoration: 'underline', overflowWrap: 'anywhere', wordBreak: 'break-all' }}>{app.download_url}</a>
                                            ) : (
                                              <span style={{ color: '#cbd5e1', overflowWrap: 'anywhere', wordBreak: 'break-all' }}>{app.download_url}</span>
                                            )}
                                          </div>
                                        )}
                                      </div>
                                    </div>

                                    {/* Key Counts */}
                                    <div style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                                      <div style={{ fontSize: '14px', fontWeight: 700, color: '#f8fafc' }}>
                                        {appKeys.length} {appKeys.length === 1 ? 'Key' : 'Keys'}
                                      </div>
                                      <div style={{ fontSize: '11px', color: '#34d399' }}>
                                        {activeAppKeys} Active
                                      </div>
                                    </div>
                                  </div>

                                  {/* Action Buttons */}
                                  <div className="sg-app-action-row" style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', paddingTop: '10px', borderTop: '1px solid rgba(255, 255, 255, 0.06)' }}>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setGenGame(app.name)
                                        setIsCustomAppMode(false)
                                        handleSelectTab('generate')
                                      }}
                                      style={{
                                        padding: '7px 14px',
                                        borderRadius: '9px',
                                        fontSize: '11.5px',
                                        fontWeight: 800,
                                        cursor: 'pointer',
                                        background: 'linear-gradient(135deg, var(--accent-bright) 0%, var(--accent-core) 100%)',
                                        color: 'var(--btn-ink)',
                                        border: '1px solid var(--accent-rim)',
                                        boxShadow: '0 6px 18px -6px var(--accent-glow), inset 0 1px 0 rgba(255, 255, 255, 0.42)',
                                        display: 'flex',
                                        alignItems: 'center',
                                        gap: '5px'
                                      }}
                                    >
                                      + Generate Key
                                    </button>

                                    <button
                                      type="button"
                                      onClick={() => {
                                        setKeyStatusFilter('ALL')
                                        setKeyCreatorFilter('ALL')
                                        setSearchKeyQuery('')
                                        setKeyGameFilter(encodeGameFilter(app.name))
                                        handleSelectTab('keys')
                                      }}
                                      style={{
                                        padding: '6px 12px',
                                        borderRadius: '7px',
                                        fontSize: '11.5px',
                                        fontWeight: 600,
                                        cursor: 'pointer',
                                        background: 'rgba(255, 255, 255, 0.04)',
                                        color: '#e2e8f0',
                                        border: '1px solid rgba(255, 255, 255, 0.1)',
                                        display: 'flex',
                                        alignItems: 'center',
                                        gap: '5px'
                                      }}
                                    >
                                      Keys ({appKeys.length})
                                    </button>

                                    <button
                                      type="button"
                                      onClick={async () => {
                                        if (killswitchOpRef.current.has(appCardKey)) return
                                        killswitchOpRef.current.add(appCardKey)
                                        const isPausedState = app.status === 'MAINTENANCE' || app.status === 'INACTIVE'
                                        const nextSt = isPausedState ? 'ACTIVE' : 'MAINTENANCE'
                                        const opScope = getCurrentSessionScopeId()
                                        try {
                                          const { apps: updated, commitVersion } = await updateRegisteredAppWithResult(
                                            app.id || app.name,
                                            { status: nextSt },
                                            false,
                                            opScope
                                          )
                                          commitRegisteredAppsFromWrite(updated, commitVersion, opScope)
                                          if (isRegistrySessionActive(opScope)) {
                                            showToast(nextSt === 'MAINTENANCE' ? `🛑 ${app.name} placed in MAINTENANCE (logins blocked)!` : `🟢 ${app.name} is now ONLINE!`)
                                          }
                                        } catch (err: unknown) {
                                          if (isRegistrySessionActive(opScope)) {
                                            const msg = err instanceof Error ? err.message : 'Error updating status'
                                            showToast(`❌ ${msg}`)
                                            const readStartVersion = getRegisteredAppsCommitVersion()
                                            const readSnapshotBaseline = registrySnapshotAppliedSeqRef.current
                                            const refreshed = await fetchRegisteredApps(true).catch(() => getLocalRegisteredApps())
                                            commitRegisteredAppsFromRead(
                                              refreshed,
                                              readStartVersion,
                                              readSnapshotBaseline,
                                              opScope
                                            )
                                          }
                                        } finally {
                                          killswitchOpRef.current.delete(appCardKey)
                                        }
                                      }}
                                      style={{
                                        padding: '6px 12px',
                                        borderRadius: '7px',
                                        fontSize: '11.5px',
                                        fontWeight: 700,
                                        cursor: 'pointer',
                                        background: (app.status === 'MAINTENANCE' || app.status === 'INACTIVE') ? 'rgba(16, 185, 129, 0.12)' : 'rgba(239, 68, 68, 0.12)',
                                        border: `1px solid ${(app.status === 'MAINTENANCE' || app.status === 'INACTIVE') ? 'rgba(16, 185, 129, 0.35)' : 'rgba(239, 68, 68, 0.35)'}`,
                                        color: (app.status === 'MAINTENANCE' || app.status === 'INACTIVE') ? '#34d399' : '#f87171'
                                      }}
                                      title="Toggle maintenance mode to pause/resume all client logins"
                                    >
                                      {(app.status === 'MAINTENANCE' || app.status === 'INACTIVE') ? 'Resume Online' : 'Killswitch'}
                                    </button>

                                    <button
                                      type="button"
                                      onClick={() => {
                                        applyEditorStateFromRow(app, committedSecurityPolicyRef.current)
                                      }}
                                      style={{
                                        padding: '6px 12px',
                                        borderRadius: '7px',
                                        fontSize: '11.5px',
                                        fontWeight: 600,
                                        cursor: 'pointer',
                                        background: 'rgba(255, 255, 255, 0.05)',
                                        border: '1px solid rgba(255, 255, 255, 0.12)',
                                        color: '#f8fafc'
                                      }}
                                    >
                                      Edit Config
                                    </button>

                                    <button
                                      type="button"
                                      ref={(el) => {
                                        appFlipBtnRefs.current[appCardKey] = el
                                      }}
                                      onClick={() => {
                                        setFlippedAppIds((prev) => ({
                                          ...prev,
                                          [appCardKey]: true
                                        }))
                                        requestAnimationFrame(() => appBackBtnRefs.current[appCardKey]?.focus())
                                      }}
                                      style={{
                                        padding: '6px 12px',
                                        borderRadius: '7px',
                                        fontSize: '11.5px',
                                        fontWeight: 600,
                                        cursor: 'pointer',
                                        background: 'rgba(245, 158, 11, 0.1)',
                                        color: '#fbbf24',
                                        border: '1px solid rgba(245, 158, 11, 0.28)',
                                        display: 'flex',
                                        alignItems: 'center',
                                        gap: '5px'
                                      }}
                                      title="Flip card to view App Secret & Edge Check endpoint"
                                    >
                                      Credentials ↻
                                    </button>

                                    <button
                                      type="button"
                                      onClick={() => handleOpenAppSdkSection(app)}
                                      style={{
                                        padding: '6px 12px',
                                        borderRadius: '7px',
                                        fontSize: '11.5px',
                                        fontWeight: 600,
                                        cursor: 'pointer',
                                        background: 'rgba(255, 255, 255, 0.04)',
                                        color: '#cbd5e1',
                                        border: '1px solid rgba(255, 255, 255, 0.1)',
                                        display: 'flex',
                                        alignItems: 'center',
                                        gap: '5px'
                                      }}
                                    >
                                      Full SDK
                                    </button>

                                    {!isProtectedPrimaryApp && (
                                      <button
                                        type="button"
                                        onClick={() => handleDeleteApp(app)}
                                        disabled={appsLoading}
                                        style={{
                                          padding: '6px 12px',
                                          borderRadius: '7px',
                                          fontSize: '11.5px',
                                          fontWeight: 600,
                                          cursor: 'pointer',
                                          background: 'rgba(239, 68, 68, 0.08)',
                                          color: '#f87171',
                                          border: '1px solid rgba(239, 68, 68, 0.25)',
                                          marginLeft: 'auto'
                                        }}
                                        title={`Delete ${app.name} from registered apps`}
                                      >
                                        Remove
                                      </button>
                                    )}
                                  </div>
                                </div>

                                {/* BACK FACE: 180-deg Credentials, Secret & Edge Quick Check */}
                                <div
                                  className="sg-flip-face sg-flip-back"
                                  aria-hidden={!isFlipped}
                                  inert={!isFlipped}
                                  style={{
                                    padding: '16px 18px',
                                    background: 'rgba(9, 7, 16, 0.96)',
                                    border: '1px solid var(--accent-rim)',
                                    boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.14)',
                                    borderRadius: '14px',
                                    display: 'flex',
                                    flexDirection: 'column',
                                    justifyContent: 'space-between',
                                    gap: '12px'
                                  }}
                                >
                                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                                    <div>
                                      <div style={{ fontSize: '10.5px', fontWeight: 700, letterSpacing: '0.08em', color: 'var(--accent-bright)', textTransform: 'uppercase' }}>
                                        Application Credentials · {app.name}
                                      </div>
                                      <div style={{ fontSize: '12px', color: '#94a3b8', marginTop: '2px', fontVariantNumeric: 'tabular-nums' }}>
                                        Policy: {appVerPolicy.versionMode.toUpperCase()} · Latest v{appVerPolicy.version}
                                        {appVerPolicy.versionMode === 'minimum' ? ` · Min v${appVerPolicy.minVersion}` : ''}
                                      </div>
                                    </div>
                                    <button
                                      type="button"
                                      ref={(el) => {
                                        appBackBtnRefs.current[appCardKey] = el
                                      }}
                                      onClick={() => {
                                        setFlippedAppIds((prev) => ({
                                          ...prev,
                                          [appCardKey]: false
                                        }))
                                        requestAnimationFrame(() => appFlipBtnRefs.current[appCardKey]?.focus())
                                      }}
                                      style={{
                                        padding: '6px 12px',
                                        borderRadius: '7px',
                                        fontSize: '11.5px',
                                        fontWeight: 600,
                                        cursor: 'pointer',
                                        background: 'rgba(255, 255, 255, 0.06)',
                                        border: '1px solid rgba(255, 255, 255, 0.14)',
                                        color: '#f8fafc'
                                      }}
                                    >
                                      ← Overview
                                    </button>
                                  </div>

                                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '10px', minWidth: 0 }}>
                                    <div style={{ padding: '10px 12px', borderRadius: '8px', background: '#06080c', border: '1px solid rgba(255, 255, 255, 0.08)', minWidth: 0 }}>
                                      <div style={{ fontSize: '10px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', marginBottom: '4px' }}>
                                        App Secret
                                      </div>
                                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', minWidth: 0 }}>
                                        <code style={{ fontSize: '11.5px', color: appSecret ? '#e2e8f0' : '#94a3b8', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-all', minWidth: 0 }}>
                                          {appSecret || 'Unavailable (Sign in as Owner or refresh)'}
                                        </code>
                                        {appSecret && (
                                          <button
                                            type="button"
                                            onClick={() => {
                                              void copyWithFeedback(appSecret, `Copied secret for ${app.name}`)
                                            }}
                                            style={{ ...styles.chipBtn, minHeight: '28px', padding: '3px 9px', color: 'var(--accent-bright)', borderColor: 'var(--accent-rim)', flexShrink: 0 }}
                                          >
                                            Copy
                                          </button>
                                        )}
                                      </div>
                                    </div>

                                    <div style={{ padding: '10px 12px', borderRadius: '8px', background: 'rgba(5, 3, 11, 0.8)', border: '1px solid rgba(255, 255, 255, 0.08)', minWidth: 0 }}>
                                      <div style={{ fontSize: '10px', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', marginBottom: '4px' }}>
                                        Edge Gateway Endpoint
                                      </div>
                                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', minWidth: 0 }}>
                                        <code style={{ fontSize: '11.5px', color: '#34d399', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-all', minWidth: 0 }}>
                                          https://greenvest.shop/connect
                                        </code>
                                        <button
                                          type="button"
                                          onClick={() => {
                                            void copyWithFeedback('https://greenvest.shop/connect', 'Copied gateway URL')
                                          }}
                                          style={{ ...styles.chipBtn, minHeight: '28px', padding: '3px 9px', flexShrink: 0 }}
                                        >
                                          Copy
                                        </button>
                                      </div>
                                    </div>
                                  </div>

                                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', paddingTop: '8px', borderTop: '1px solid rgba(255, 255, 255, 0.06)' }}>
                                    {quickCurlCmd && (
                                      <>
                                        <button
                                          type="button"
                                          onClick={() => {
                                            void copyWithFeedback(quickCurlCmd, `Copied edge version cURL for ${app.name}`, () =>
                                              setRevealedCurlCardKeys((prev) => ({ ...prev, [appCardKey]: true }))
                                            )
                                          }}
                                          style={{
                                            padding: '6px 12px',
                                            borderRadius: '8px',
                                            fontSize: '11.5px',
                                            fontWeight: 600,
                                            cursor: 'pointer',
                                            background: 'var(--accent-soft)',
                                            border: '1px solid var(--accent-rim)',
                                            color: 'var(--accent-bright)'
                                          }}
                                        >
                                          Copy Edge Check cURL
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() =>
                                            setRevealedCurlCardKeys((prev) => ({ ...prev, [appCardKey]: !prev[appCardKey] }))
                                          }
                                          style={{
                                            padding: '6px 10px',
                                            borderRadius: '7px',
                                            fontSize: '11.5px',
                                            fontWeight: 600,
                                            cursor: 'pointer',
                                            background: 'rgba(255, 255, 255, 0.04)',
                                            border: '1px solid rgba(255, 255, 255, 0.1)',
                                            color: '#94a3b8'
                                          }}
                                        >
                                          {revealedCurlCardKeys[appCardKey] ? 'Hide cURL' : 'View cURL'}
                                        </button>
                                      </>
                                    )}
                                    {app.download_url && (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          void copyWithFeedback(app.download_url || '', `Copied download link for ${app.name}`, () =>
                                            setRevealedDownloadCardKeys((prev) => ({ ...prev, [appCardKey]: true }))
                                          )
                                        }}
                                        style={{
                                          padding: '6px 12px',
                                          borderRadius: '7px',
                                          fontSize: '11.5px',
                                          fontWeight: 600,
                                          cursor: 'pointer',
                                          background: 'rgba(255, 255, 255, 0.05)',
                                          border: '1px solid rgba(255, 255, 255, 0.12)',
                                          color: '#e2e8f0'
                                        }}
                                      >
                                        Copy Download Link
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => handleOpenAppSdkSection(app)}
                                      style={{
                                        padding: '6px 12px',
                                        borderRadius: '7px',
                                        fontSize: '11.5px',
                                        fontWeight: 600,
                                        cursor: 'pointer',
                                        background: 'rgba(255, 255, 255, 0.05)',
                                        border: '1px solid rgba(255, 255, 255, 0.12)',
                                        color: '#e2e8f0',
                                        marginLeft: 'auto'
                                      }}
                                    >
                                      Open Full SDK Snippets →
                                    </button>
                                  </div>
                                  {revealedDownloadCardKeys[appCardKey] && app.download_url && (
                                    <div style={{ padding: '8px 10px', borderRadius: '8px', background: '#06080c', border: '1px solid rgba(255, 255, 255, 0.08)', minWidth: 0 }}>
                                      <div style={{ fontSize: '10px', fontWeight: 700, color: '#64748b', marginBottom: '4px' }}>
                                        DOWNLOAD URL (SELECTABLE LINK)
                                      </div>
                                      <code style={{ display: 'block', fontSize: '11px', color: '#cbd5e1', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-all', userSelect: 'all' }}>
                                        {app.download_url}
                                      </code>
                                    </div>
                                  )}
                                  {revealedCurlCardKeys[appCardKey] && quickCurlCmd && (
                                    <div style={{ padding: '8px 10px', borderRadius: '8px', background: '#06080c', border: '1px solid rgba(255, 255, 255, 0.08)', minWidth: 0 }}>
                                      <div style={{ fontSize: '10px', fontWeight: 700, color: '#64748b', marginBottom: '4px' }}>
                                        EDGE VERSION CHECK (SELECTABLE COMMAND)
                                      </div>
                                      <code style={{ display: 'block', fontSize: '11px', color: '#cbd5e1', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-all', userSelect: 'all' }}>
                                        {quickCurlCmd}
                                      </code>
                                    </div>
                                  )}
                                </div>
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  </div>

                  {/* Right Column: Register New Application & Rules */}
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '24px' }}>
                    {/* Register New Application Card */}
                    <div className="sg-management-card" style={styles.managementCard}>
                      <div style={styles.cardHeader}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                          <span style={{ fontSize: '22px' }}>➕</span>
                          <div>
                            <h3 style={{ margin: 0, fontSize: '18px', color: '#f8fafc' }}>
                              Register New App / Game
                            </h3>
                            <div style={{ fontSize: '12px', color: '#94a3b8', marginTop: '2px' }}>
                              Add any custom app name (Tool X, Private Mod, Custom App, etc.)
                            </div>
                          </div>
                        </div>
                      </div>

                      <form onSubmit={handleAddNewApp} style={{ marginTop: '16px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
                        <div style={styles.formGroup}>
                          <label htmlFor="new-app-name" style={styles.formLabel}>App Name</label>
                          <input
                            id="new-app-name"
                            type="text"
                            value={newAppName}
                            onChange={(e) => setNewAppName(e.target.value)}
                            placeholder="e.g. Tool X, Private Mod, Custom App..."
                            style={styles.keyInput}
                            required
                          />
                        </div>

                        <div style={styles.formGroup}>
                          <label htmlFor="new-app-package" style={styles.formLabel}>Package ID</label>
                          <input
                            id="new-app-package"
                            type="text"
                            value={newAppPackage}
                            onChange={(e) => setNewAppPackage(e.target.value)}
                            placeholder="e.g. com.custom.mod or custom.tool.app"
                            style={styles.keyInput}
                          />
                        </div>

                        <div className="sg-form-grid-2col" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                          <div style={styles.formGroup}>
                            <label htmlFor="new-app-version" style={styles.formLabel}>Initial Version</label>
                            <input
                              id="new-app-version"
                              type="text"
                              value={newAppVersion}
                              onChange={(e) => setNewAppVersion(e.target.value)}
                              placeholder="1.0.0"
                              className="sg-mono-num"
                              style={{ ...styles.keyInput, fontFamily: 'var(--mono-font)', color: '#05df72', fontWeight: 700 }}
                              required
                            />
                          </div>
                          <div style={styles.formGroup}>
                            <label htmlFor="new-app-version-mode" style={styles.formLabel}>Version Mode</label>
                            <RymonSelect
                              id="new-app-version-mode"
                              value={newAppVersionMode}
                              onChange={(e) => setNewAppVersionMode(e.target.value as 'strict' | 'optional')}
                              style={styles.selectInput}
                            >
                              <option value="strict">Strict (Block older builds)</option>
                              <option value="optional">Optional (Allow older builds)</option>
                            </RymonSelect>
                          </div>
                        </div>

                        <div style={styles.formGroup}>
                          <label htmlFor="new-app-platform" style={styles.formLabel}>Platform</label>
                          <RymonSelect
                            id="new-app-platform"
                            value={newAppPlatform}
                            onChange={(e) => setNewAppPlatform(e.target.value)}
                            style={styles.selectInput}
                          >
                            <option value="Android Mobile (APK / SO)">Android Mobile (APK / SO)</option>
                            <option value="PC Windows x64 (EXE / DLL)">PC Windows x64 (EXE / DLL)</option>
                            <option value="iOS (IPA)">iOS (IPA)</option>
                            <option value="Cross-Platform / Script">Cross-Platform / Script</option>
                          </RymonSelect>
                        </div>

                        <div style={styles.formGroup}>
                          <label style={styles.formLabel}>APP ICON</label>
                          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                            {['🔑', '🎮', '🎯', '🎖️', '⚡', '🛡️', '📦', '💻', '🔥'].map((emoji) => (
                              <button
                                key={emoji}
                                type="button"
                                onClick={() => setNewAppIcon(emoji)}
                                style={{
                                  padding: '8px 12px',
                                  borderRadius: '10px',
                                  fontSize: '18px',
                                  cursor: 'pointer',
                                  background: newAppIcon === emoji ? 'var(--accent-soft)' : 'rgba(5, 3, 11, 0.72)',
                                  border: newAppIcon === emoji ? '1px solid var(--accent-core)' : '1px solid rgba(255, 255, 255, 0.1)',
                                  boxShadow: newAppIcon === emoji ? '0 4px 14px -4px var(--accent-glow)' : 'none'
                                }}
                              >
                                {emoji}
                              </button>
                            ))}
                          </div>
                        </div>

                        <div style={styles.formGroup}>
                          <label htmlFor="new-app-desc" style={styles.formLabel}>Description</label>
                          <input
                            id="new-app-desc"
                            type="text"
                            value={newAppDesc}
                            onChange={(e) => setNewAppDesc(e.target.value)}
                            placeholder="e.g. Private Windows memory scanner & key gate"
                            style={styles.keyInput}
                          />
                        </div>

                        {appActionError && (
                          <div style={{ padding: '8px 12px', borderRadius: '8px', background: 'rgba(239, 68, 68, 0.15)', border: '1px solid #ef4444', color: '#f87171', fontSize: '12px' }}>
                            ⚠️ {appActionError}
                          </div>
                        )}

                        {appActionSuccess && (
                          <div style={{ padding: '8px 12px', borderRadius: '8px', background: 'rgba(5, 223, 114, 0.15)', border: '1px solid #05df72', color: '#05df72', fontSize: '12px' }}>
                            ✅ {appActionSuccess}
                          </div>
                        )}

                        <button
                          type="submit"
                          disabled={appsLoading}
                          className="sg-cta-glow"
                          style={{
                            ...styles.submitBtn,
                            marginTop: '4px',
                            fontWeight: 800,
                            padding: '12px 20px',
                            cursor: appsLoading ? 'not-allowed' : 'pointer'
                          }}
                        >
                          {appsLoading ? 'Registering...' : 'Register Application'}
                        </button>
                      </form>
                    </div>

                    {/* Security & Isolation Summary Card */}
                    <div className="sg-management-card" style={{ ...styles.managementCard, padding: '16px 18px' }}>
                      <div style={{ fontSize: '13px', fontWeight: 700, color: '#f8fafc', marginBottom: '6px' }}>
                        App Isolation
                      </div>
                      <div style={{ fontSize: '12px', color: '#8b9bb0', lineHeight: '1.6' }}>
                        Keys are scoped strictly to their assigned app. HWID locking, version checks, and role limits apply independently per application.
                      </div>
                    </div>
                  </div>
                </div>

                {/* Integration Code Generator Card */}
                <div className="sg-management-card" style={{ ...styles.managementCard, marginTop: '24px' }}>
                  <div style={styles.cardHeader}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%', flexWrap: 'wrap', gap: '12px' }}>
                      <div>
                        <h3
                          ref={sdkSectionHeadingRef}
                          tabIndex={-1}
                          style={{ margin: 0, fontSize: '16px', fontWeight: 700, color: '#f8fafc', outline: 'none' }}
                        >
                          SDK Snippets
                        </h3>
                        <div style={{ fontSize: '12px', color: '#8b9bb0', marginTop: '2px' }}>
                          {selectedSnippetApp?.name || PRIMARY_APP_NAME} · greenvest.shop/connect
                        </div>
                      </div>

                      {/* Language Tabs */}
                      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                        {(['curl', 'java', 'cpp', 'csharp', 'python'] as const).map((lang) => (
                          <button
                            key={lang}
                            type="button"
                            onClick={() => setSnippetLanguage(lang)}
                            style={{
                              padding: '6px 14px',
                              borderRadius: '9px',
                              fontSize: '11.5px',
                              fontWeight: 800,
                              cursor: 'pointer',
                              background: snippetLanguage === lang ? 'var(--accent-soft)' : 'rgba(5, 3, 11, 0.72)',
                              border: snippetLanguage === lang ? '1px solid var(--accent-rim)' : '1px solid rgba(255, 255, 255, 0.1)',
                              color: snippetLanguage === lang ? 'var(--accent-bright)' : '#94a3b8'
                            }}
                          >
                            {lang.toUpperCase()}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>

                  {(() => {
                    const snippetAppRecord =
                      selectedSnippetApp ||
                      registeredApps.find(isCanonicalPrimaryAppRow) ||
                      null
                    const targetAppName = snippetAppRecord?.name || PRIMARY_APP_NAME
                    const targetSecret = getAppSecret(targetAppName, registeredApps)
                    const targetAppVersion = resolveEffectiveAppVersionPolicy(snippetAppRecord, committedSecurityPolicy).version
                    const snippetMap: Record<'curl' | 'java' | 'cpp' | 'csharp' | 'python', string> = {
                      curl: `# Full KeyAuth Login
curl -X POST https://greenvest.shop/connect \\
  -H "Content-Type: application/json" \\
  -d '{
    "user_key": "YOUR-LICENSE-KEY",
    "serial": "DEVICE-HWID",
    "app": "${targetAppName}",
    "secret": "${targetSecret}",
    "version": "${targetAppVersion}"
  }'

# Edge-Only Version & Maintenance Check (0 Supabase DB queries)
curl -X POST https://greenvest.shop/connect \\
  -H "Content-Type: application/json" \\
  -d '{
    "mode": "version",
    "app": "${targetAppName}",
    "secret": "${targetSecret}",
    "version": "${targetAppVersion}"
  }'`,
                      java: `// ==============================================================
// Android Java KeyAuth Verification for "${targetAppName}" (v${targetAppVersion})
// ==============================================================
JSONObject payload = new JSONObject();
payload.put("user_key", licenseKey);
payload.put("serial", androidId);
payload.put("app", "${targetAppName}");
payload.put("secret", "${targetSecret}");
payload.put("version", "${targetAppVersion}"); // Optional heartbeat: put("mode", "version") for 0 DB calls!

URL url = new URL("https://greenvest.shop/connect");
HttpURLConnection conn = (HttpURLConnection) url.openConnection();
conn.setRequestMethod("POST");
conn.setRequestProperty("Content-Type", "application/json");
conn.setDoOutput(true);
conn.setConnectTimeout(8000);

try (OutputStream os = conn.getOutputStream()) {
    os.write(payload.toString().getBytes(StandardCharsets.UTF_8));
}

// Read response JSON
int code = conn.getResponseCode();
InputStream stream = (code >= 200 && code < 300) ? conn.getInputStream() : conn.getErrorStream();
StringBuilder sb = new StringBuilder();
if (stream != null) {
    try (BufferedReader br = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
        String line;
        while ((line = br.readLine()) != null) sb.append(line);
    }
}
JSONObject json = new JSONObject(sb.length() > 0 ? sb.toString() : "{}");
JSONObject data = json.optJSONObject("data");
boolean forceUpd = json.optBoolean("force_update", false) || (data != null && data.optBoolean("force_update", false));
if (code >= 200 && code < 300 && (json.optBoolean("status", false) || json.optBoolean("success", false) || json.optBoolean("valid", false)) && !forceUpd) {
    String exp = data != null ? data.optString("EXP") : "";
    boolean optUpdate = data != null && data.optBoolean("update_required", false);
    // Access Granted! Valid until: exp (optional update flag: optUpdate)
} else {
    String reason = json.optString("reason", "License Invalid");
    String downloadUrl = data != null ? data.optString("download_url", "") : "";
    // Denied / Outdated Version -> exit app or open downloadUrl
}`,
                      cpp: `// ==============================================================
// C++ Native KeyAuth Verification for "${targetAppName}" (v${targetAppVersion})
// ==============================================================
#include <string>
#include <curl/curl.h>

std::string appVer = "${targetAppVersion}";
std::string payload = "{\\"user_key\\":\\"" + key + "\\",\\"serial\\":\\"" + hwid + "\\",\\"app\\":\\"${targetAppName}\\",\\"secret\\":\\"${targetSecret}\\",\\"version\\":\\"" + appVer + "\\"}";
// Zero-Supabase running check: "{\\"mode\\":\\"version\\",\\"app\\":\\"${targetAppName}\\",\\"secret\\":\\"${targetSecret}\\",\\"version\\":\\"" + appVer + "\\"}"

CURL* curl = curl_easy_init();
if (curl) {
    struct curl_slist* headers = NULL;
    headers = curl_slist_append(headers, "Content-Type: application/json");

    curl_easy_setopt(curl, CURLOPT_URL, "https://greenvest.shop/connect");
    curl_easy_setopt(curl, CURLOPT_HTTPHEADER, headers);
    curl_easy_setopt(curl, CURLOPT_POSTFIELDS, payload.c_str());

    CURLcode res = curl_easy_perform(curl);
    // Parse JSON: if "status":true && !"force_update":true -> allow; otherwise read "reason" & "download_url"
    curl_slist_free_all(headers);
    curl_easy_cleanup(curl);
}`,
                      csharp: `// ==============================================================
// C# / Unity KeyAuth Verification for "${targetAppName}" (v${targetAppVersion})
// ==============================================================
using UnityEngine;
using UnityEngine.Networking;
using System.Collections;

[System.Serializable] class KeyAuthData {
    public string EXP;
    public string download_url;
    public bool update_required;
    public bool force_update;
}

[System.Serializable] class KeyAuthRes {
    public bool status;
    public bool success;
    public bool valid;
    public bool force_update;
    public string reason;
    public KeyAuthData data;
}

IEnumerator VerifyLicense(string key, string hwid) {
    string jsonPayload = "{\\"user_key\\":\\"" + key + "\\",\\"serial\\":\\"" + hwid + "\\",\\"app\\":\\"${targetAppName}\\",\\"secret\\":\\"${targetSecret}\\",\\"version\\":\\"${targetAppVersion}\\"}";
    // For active sessions, poll {"mode":"version","app":"${targetAppName}","secret":"${targetSecret}","version":"${targetAppVersion}"} (0 DB calls!)
    byte[] bodyRaw = System.Text.Encoding.UTF8.GetBytes(jsonPayload);

    using (UnityWebRequest req = new UnityWebRequest("https://greenvest.shop/connect", "POST")) {
        req.uploadHandler = new UploadHandlerRaw(bodyRaw);
        req.downloadHandler = new DownloadHandlerBuffer();
        req.SetRequestHeader("Content-Type", "application/json");

        yield return req.SendWebRequest();
        if (req.result == UnityWebRequest.Result.Success) {
            KeyAuthRes res = JsonUtility.FromJson<KeyAuthRes>(req.downloadHandler.text);
            bool forceUpd = res != null && (res.force_update || (res.data != null && res.data.force_update));
            bool ok = res != null && (res.status || res.success || res.valid) && !forceUpd;
            Debug.Log(ok ? "Access Granted (EXP: " + (res.data != null ? res.data.EXP : "") + ")" : "Blocked / Update Required: " + (res != null ? res.reason : req.downloadHandler.text));
        } else {
            Debug.LogError("Gateway Error: " + req.error);
        }
    }
}`,
                      python: `import requests

# KeyAuth Check for ${targetAppName} (v${targetAppVersion})
response = requests.post("https://greenvest.shop/connect", json={
    "user_key": "YOUR-LICENSE-KEY",
    "serial": "DEVICE-HWID-001",
    "app": "${targetAppName}",
    "secret": "${targetSecret}",
    "version": "${targetAppVersion}"
}, timeout=10)

data = response.json()
data_obj = data.get("data") or {}
force_upd = bool(data.get("force_update") or data_obj.get("force_update"))
if response.ok and (data.get("status") or data.get("success") or data.get("valid")) and not force_upd:
    print("License Valid! App:", data_obj.get("app", "${targetAppName}"), "Expires:", data_obj.get("EXP", data.get("expires_at", "")))
    # Poll {"mode": "version", "app": "${targetAppName}", "secret": "${targetSecret}", "version": "${targetAppVersion}"} to detect forced updates (0 DB calls!)
else:
    print("Blocked! Reason:", data.get("reason"), "Update URL:", data_obj.get("download_url", ""))`
                    }
                    const activeSnippetCode = snippetMap[snippetLanguage]

                    return (
                      <div style={{ marginTop: '16px' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                          <span style={{ fontSize: '11px', color: '#64748b', fontWeight: 800 }}>
                            READY-TO-RUN CLIENT CODE ({snippetLanguage.toUpperCase()}):
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              void copyWithFeedback(activeSnippetCode, `Copied ${snippetLanguage.toUpperCase()} snippet for ${targetAppName}!`)
                            }}
                            style={{ ...styles.chipBtn, fontSize: '11px', padding: '4px 12px' }}
                          >
                            📋 Copy Code Snippet
                          </button>
                        </div>

                        <pre style={{
                          margin: 0,
                          padding: '16px',
                          background: 'rgba(5, 3, 11, 0.88)',
                          border: '1px solid var(--accent-rim)',
                          borderRadius: '12px',
                          fontFamily: 'var(--mono-font)',
                          fontSize: '12px',
                          color: 'var(--accent-bright)',
                          overflowX: 'auto',
                          lineHeight: '1.6'
                        }}>
                          {activeSnippetCode}
                        </pre>
                      </div>
                    )
                  })()}
                </div>
              </div>
            )}


            {/* 13. KEYAUTH STANDALONE — LICENSE STATUS & HARDWARE PORTAL */}
            {activeTab === 'license' && (() => {
              const targetLic = currentKey ? keysList.find((k) => k.license_key.toUpperCase() === currentKey.toUpperCase()) : null
              const isPaused = Boolean(targetLic?.is_paused || targetLic?.status === 'PAUSED')
              const isExpired = targetLic?.status === 'EXPIRED'
              const isWaiting = targetLic?.status === 'WAITING'
              const isActive = !isPaused && !isExpired && !isWaiting
              const boundHwid = targetLic?.device_hwid || ''
              const clientLimit = securityPolicy.client_hwid_limit_per_day ?? 1
              const portalAppRecord = registeredApps.find(
                (a) => String(a?.name || '').trim().toLowerCase() === String(targetLic?.game || PRIMARY_APP_NAME).trim().toLowerCase()
              ) || null
              const portalAppVersion = resolveEffectiveAppVersionPolicy(portalAppRecord, committedSecurityPolicy).version

              return (
                <div className="sg-view-container" style={styles.viewContainer}>
                  {/* Header Banner */}
                  <div className="sg-banner-row" style={styles.bannerRow}>
                    <div>
                      <h2 style={styles.pageTitle}>License Portal</h2>
                      <div style={{ fontSize: '12.5px', color: '#8b9bb0', marginTop: '2px' }}>
                        Status, expiry, and device binding.
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                      <span style={{
                        padding: '5px 11px',
                        borderRadius: '999px',
                        background: isPaused ? 'rgba(255, 183, 0, 0.12)' : isExpired ? 'rgba(239, 68, 68, 0.12)' : isWaiting ? 'rgba(234, 179, 8, 0.12)' : 'rgba(5, 223, 114, 0.12)',
                        border: `1px solid ${isPaused ? 'rgba(255, 183, 0, 0.45)' : isExpired ? 'rgba(239, 68, 68, 0.45)' : isWaiting ? 'rgba(234, 179, 8, 0.45)' : 'rgba(5, 223, 114, 0.45)'}`,
                        color: isPaused ? '#ffb700' : isExpired ? '#f87171' : isWaiting ? '#eab308' : '#05df72',
                        fontSize: '11px',
                        fontWeight: 700,
                        letterSpacing: '0.05em'
                      }}>
                        {isPaused ? 'PAUSED' : isExpired ? 'EXPIRED' : isWaiting ? 'UNUSED' : 'ACTIVE'}
                      </span>
                    </div>
                  </div>

                  {/* Main Grid: License Details & Hardware Management */}
                  <div className="sg-dual-grid" style={{ ...styles.dualGrid, marginBottom: '24px' }}>
                    {/* Card 1: License Information */}
                    <div className="sg-card-box" style={styles.cardBox}>
                      <div style={styles.cardHeader}>
                        <h4 style={{ margin: 0, fontSize: '14px', fontWeight: 800, color: '#f8fafc', display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <IconKey size={16} color="#05df72" /> License Key Credentials
                        </h4>
                      </div>
                      <div className="sg-card-inner-pad" style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
                        <div>
                          <div style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 700, textTransform: 'uppercase', marginBottom: '6px' }}>
                            Current License Key
                          </div>
                          <div style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            flexWrap: 'wrap',
                            gap: '8px',
                            padding: '12px 14px',
                            background: 'rgba(5, 3, 11, 0.78)',
                            borderRadius: '12px',
                            border: '1px solid rgba(255, 255, 255, 0.11)'
                          }}>
                            <code style={{ fontSize: '14px', color: 'var(--accent-bright)', fontFamily: 'var(--mono-font)', fontVariantNumeric: 'tabular-nums', fontWeight: 800, letterSpacing: '1px', wordBreak: 'break-all' }}>
                              {currentKey || 'NO-KEY-LOADED'}
                            </code>
                            <button
                              type="button"
                              onClick={() => {
                                if (currentKey) {
                                  void copyWithFeedback(currentKey, '📋 License key copied to clipboard!')
                                }
                              }}
                              style={{
                                padding: '4px 10px',
                                borderRadius: '6px',
                                background: 'var(--accent-soft)',
                                border: '1px solid var(--accent-rim)',
                                color: 'var(--accent-bright)',
                                fontSize: '11px',
                                fontWeight: 800,
                                cursor: 'pointer'
                              }}
                            >
                              COPY
                            </button>
                          </div>
                        </div>

                        <div className="sg-kv-grid-2col" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                          <div style={{ padding: '12px', background: 'rgba(5, 3, 11, 0.72)', borderRadius: '10px', border: '1px solid rgba(255, 255, 255, 0.08)' }}>
                            <div style={{ fontSize: '10.5px', color: '#64748b', fontWeight: 700, textTransform: 'uppercase' }}>Plan Duration</div>
                            <div style={{ fontSize: '13.5px', color: '#f8fafc', fontWeight: 800, marginTop: '4px' }}>
                              {targetLic?.plan_duration || '30 Days'}
                            </div>
                          </div>
                          <div style={{ padding: '12px', background: 'rgba(5, 3, 11, 0.72)', borderRadius: '10px', border: '1px solid rgba(255, 255, 255, 0.08)' }}>
                            <div style={{ fontSize: '10.5px', color: '#64748b', fontWeight: 700, textTransform: 'uppercase' }}>Time Remaining</div>
                            <div className="sg-mono-num" style={{ fontSize: '13.5px', color: isActive ? '#05df72' : '#94a3b8', fontWeight: 800, marginTop: '4px' }}>
                              <ExpiryCountdownValue
                                expiryDate={targetLic?.expires_at ? new Date(targetLic.expires_at) : expiryDate}
                                isWaiting={Boolean(!(targetLic?.expires_at || expiryDate) && (targetLic?.status === 'WAITING' || keysList[0]?.status === 'WAITING'))}
                                isPaused={isPaused}
                                pausedAt={targetLic?.paused_at}
                              />
                            </div>
                          </div>
                        </div>

                        <div className="sg-form-grid-2col" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                          <div style={{ padding: '12px', background: 'rgba(5, 3, 11, 0.72)', borderRadius: '10px', border: '1px solid rgba(255, 255, 255, 0.08)' }}>
                            <div style={{ fontSize: '10.5px', color: '#64748b', fontWeight: 700, textTransform: 'uppercase' }}>Expires At</div>
                            <div className="sg-mono-num" style={{ fontSize: '12px', color: '#f8fafc', fontWeight: 700, marginTop: '4px' }}>
                              {targetLic?.expires_at ? new Date(targetLic.expires_at).toLocaleString() : 'Not activated yet'}
                            </div>
                          </div>
                          <div style={{ padding: '12px', background: 'rgba(5, 3, 11, 0.72)', borderRadius: '10px', border: '1px solid rgba(255, 255, 255, 0.08)' }}>
                            <div style={{ fontSize: '10.5px', color: '#64748b', fontWeight: 700, textTransform: 'uppercase' }}>Application</div>
                            <div style={{ fontSize: '12px', color: 'var(--accent-bright)', fontWeight: 800, marginTop: '4px' }}>
                              {targetLic?.game || 'Universal Client'}
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Card 2: Hardware ID (HWID) Binding & Self-Reset */}
                    <div className="sg-card-box" style={styles.cardBox}>
                      <div style={styles.cardHeader}>
                        <h4 style={{ margin: 0, fontSize: '14px', fontWeight: 800, color: '#f8fafc', display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <IconKey size={16} color="var(--accent-core)" /> Hardware ID (HWID) Binding
                        </h4>
                      </div>
                      <div className="sg-card-inner-pad" style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
                        <div>
                          <div style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 700, textTransform: 'uppercase', marginBottom: '6px' }}>
                            Bound Device Serial
                          </div>
                          <div style={{
                            padding: '12px 14px',
                            background: 'rgba(5, 3, 11, 0.78)',
                            borderRadius: '10px',
                            border: '1px solid rgba(255, 255, 255, 0.1)',
                            wordBreak: 'break-all'
                          }}>
                            {boundHwid ? (
                              <code style={{ fontSize: '13px', color: '#f8fafc', fontWeight: 700 }}>
                                💻 {boundHwid}
                              </code>
                            ) : (
                              <span style={{ fontSize: '12.5px', color: '#eab308', fontWeight: 700 }}>
                                ⏳ Unbound — Ready to bind to the next device that authenticates
                              </span>
                            )}
                          </div>
                        </div>

                        <div style={{ fontSize: '12px', color: '#94a3b8', lineHeight: '1.5' }}>
                          Each license is locked to 1 unique hardware identifier. Resetting HWID allows you to transfer your license to a new phone or computer.
                        </div>

                        <div
                          className="sg-flex-wrap-mobile"
                          style={{
                            padding: '12px 14px',
                            background: 'var(--accent-soft)',
                            borderRadius: '12px',
                            border: '1px solid var(--accent-rim)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            flexWrap: 'wrap',
                            gap: '10px'
                          }}
                        >
                          <div>
                            <div style={{ fontSize: '12px', fontWeight: 800, color: '#f8fafc' }}>
                              Reset Hardware Binding
                            </div>
                            <div style={{ fontSize: '11px', color: '#94a3b8' }}>
                              Daily Limit: {clientLimit > 0 ? `${clientLimit} reset/day` : 'Admin Only'}
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={selfResetBusy || !currentKey}
                            onClick={() => handleCustomerSelfResetHwid(currentKey)}
                            className="sg-cta-glow"
                            style={{
                              padding: '9px 16px',
                              minHeight: '38px',
                              borderRadius: '10px',
                              background: selfResetBusy ? '#334155' : 'linear-gradient(135deg, var(--accent-bright) 0%, var(--accent-core) 100%)',
                              border: selfResetBusy ? '1px solid rgba(255,255,255,0.1)' : '1px solid var(--accent-rim)',
                              boxShadow: selfResetBusy ? 'none' : '0 8px 20px -6px var(--accent-glow), inset 0 1px 0 rgba(255, 255, 255, 0.4)',
                              color: selfResetBusy ? '#cbd5e1' : 'var(--btn-ink)',
                              fontSize: '12px',
                              fontWeight: 800,
                              cursor: selfResetBusy ? 'not-allowed' : 'pointer'
                            }}
                          >
                            {selfResetBusy ? 'RESETTING...' : 'RESET HWID'}
                          </button>
                        </div>

                        {selfResetMsg && (
                          <div style={{
                            padding: '10px 14px',
                            borderRadius: '8px',
                            background: selfResetMsg.includes('✅') || selfResetMsg.includes('Reset') ? 'rgba(5, 223, 114, 0.1)' : 'rgba(239, 68, 68, 0.1)',
                            border: `1px solid ${selfResetMsg.includes('✅') || selfResetMsg.includes('Reset') ? 'rgba(5, 223, 114, 0.3)' : 'rgba(239, 68, 68, 0.3)'}`,
                            color: selfResetMsg.includes('✅') || selfResetMsg.includes('Reset') ? '#05df72' : '#ef4444',
                            fontSize: '12px',
                            fontWeight: 700
                          }}>
                            {selfResetMsg}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Card 3: Connect API Integration Instructions */}
                  <div className="sg-card-box" style={{ ...styles.cardBox, marginBottom: '24px' }}>
                    <div style={styles.cardHeader}>
                      <h4 style={{ margin: 0, fontSize: '14px', fontWeight: 800, color: '#f8fafc', display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <IconApi size={16} color="#05df72" /> Client Authentication Endpoint (KeyAuth Edge Gateway)
                      </h4>
                    </div>
                    <div className="sg-card-inner-pad" style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
                      <div style={{ fontSize: '12.5px', color: '#94a3b8' }}>
                        Authenticate your software (C++, C#, Python, Java/Android, or AutoIt loaders) by sending an HTTP POST to the official KeyAuth edge gateway:
                      </div>
                      <div
                        className="sg-flex-wrap-mobile"
                        style={{
                          padding: '12px 14px',
                          background: 'rgba(5, 3, 11, 0.8)',
                          borderRadius: '10px',
                          border: '1px solid rgba(5, 223, 114, 0.28)',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          flexWrap: 'wrap',
                          gap: '8px'
                        }}
                      >
                        <code style={{ fontSize: '13px', color: '#05df72', fontWeight: 800, wordBreak: 'break-all' }}>
                          POST https://greenvest.shop/connect
                        </code>
                        <span style={{ fontSize: '11px', color: '#64748b', fontWeight: 700 }}>
                          HTTPS / JSON &amp; URL-ENCODED
                        </span>
                      </div>
                      <div style={{
                        padding: '12px 14px',
                        background: 'rgba(5, 3, 11, 0.85)',
                        borderRadius: '10px',
                        fontFamily: 'var(--mono-font)',
                        fontSize: '11.5px',
                        color: '#cbd5e1',
                        lineHeight: '1.6',
                        overflowX: 'auto',
                        wordBreak: 'break-word'
                      }}>
                        <span style={{ color: '#64748b' }}>// Required JSON POST Parameters (version optional unless enforced):</span><br />
                        <span style={{ color: '#94a3b8' }}>"user_key"</span>: <span style={{ color: '#34d399' }}>"{currentKey || 'YOUR_LICENSE_KEY'}"</span>,<br />
                        <span style={{ color: '#94a3b8' }}>"serial"</span>: <span style={{ color: '#34d399' }}>"DEVICE_UNIQUE_HWID_OR_SERIAL"</span>,<br />
                        <span style={{ color: '#94a3b8' }}>"app"</span>: <span style={{ color: '#34d399' }}>"{targetLic?.game || PRIMARY_APP_NAME}"</span>,<br />
                        <span style={{ color: '#94a3b8' }}>"secret"</span>: <span style={{ color: '#34d399' }}>"{isRootOwner ? getAppSecret(targetLic?.game || PRIMARY_APP_NAME, registeredApps) : 'YOUR_APP_SECRET'}"</span>,<br />
                        <span style={{ color: '#94a3b8' }}>"version"</span>: <span style={{ color: '#fbbf24' }}>"{portalAppVersion}"</span>
                      </div>
                    </div>
                  </div>
                </div>
              )
            })()}
          </main>
        </div>
      )}

      {/* ── BULK EXTEND ALL KEYS MODAL ────────────────────────────────────────── */}
      {showBulkExtendModal && (() => {
        const creatorFilter = getEffectiveBulkCreatorFilter(bulkExtendCreatorOverride)
        const activeTargets = keysList.filter((k) => {
          if (!canBulkExtendKeyByDays(k, bulkExtendDays)) return false
          if (creatorFilter && (k.creator_username || '').toLowerCase() !== creatorFilter.toLowerCase()) return false
          return true
        })
        const totalCost = isOwner
          ? 0
          : activeTargets.reduce(
              (sum, k) =>
                sum +
                calculateExtensionCost(
                  bulkExtendDays,
                  currentUser?.username,
                  k.devices_max || 1,
                  currentUser?.role,
                  k.plan_duration,
                  k.game
                ),
              0
            )
        const currentBal = walletBalance ?? currentUser?.balance ?? 0
        const isInsufficient = !isOwner && currentBal < totalCost
        const remainingBal = Math.max(0, currentBal - totalCost)
        const closeExtendModal = () => {
          if (bulkExtendBusy) return
          setShowBulkExtendModal(false)
          setBulkExtendCreatorOverride(null)
        }

        return (
          <div className="sg-modal-overlay" style={styles.modalOverlay} onClick={closeExtendModal}>
            <div
              className="sg-modal-card"
              style={{
                ...styles.modalCard,
                maxWidth: '520px',
                width: '92%',
                textAlign: 'left',
                padding: '24px'
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '18px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <div style={{ ...styles.actionIconCircle, background: 'rgba(168, 85, 247, 0.2)', color: '#c084fc' }}>
                    <IconPlus size={18} color="#c084fc" />
                  </div>
                  <div>
                    <h3 style={{ margin: 0, fontSize: '18px', fontWeight: 800, color: '#f8fafc' }}>
                      {creatorFilter ? `Extend @${creatorFilter} Active Keys` : 'Extend All Active Keys'}
                    </h3>
                    <div style={{ fontSize: '11px', color: '#94a3b8', marginTop: '2px' }}>
                      Add duration across {activeTargets.length} activated key(s){creatorFilter ? ` owned by @${creatorFilter}` : ''} with plans &gt; 3d (skips unused &amp; &lt;=3d)
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={closeExtendModal}
                  style={styles.modalCloseBtn}
                  aria-label="Close bulk extend modal"
                >
                  ✕
                </button>
              </div>

              <div style={styles.formGroup}>
                <label style={styles.formLabel}>
                  SELECT DURATION TO ADD (MAX 30 DAYS CAP) <span style={{ color: '#ef4444' }}>*</span>
                </label>
                <RymonSelect
                  value={bulkExtendDays}
                  onChange={(e) => setBulkExtendDays(Math.min(30, Math.max(1, parseInt(e.target.value) || 1)))}
                  style={styles.selectInput}
                  disabled={bulkExtendBusy}
                >
                  <option value={1}>1 Day (+1d per key)</option>
                  <option value={3}>3 Days (+3d per key)</option>
                  <option value={7}>7 Days (+7d per key)</option>
                  <option value={15}>15 Days (+15d per key)</option>
                  <option value={30}>30 Days (Max Cap)</option>
                </RymonSelect>
              </div>

              <div
                style={{
                  marginTop: '16px',
                  padding: '14px',
                  borderRadius: '12px',
                  background: 'rgba(5, 3, 11, 0.72)',
                  border: isOwner
                    ? '1px solid var(--accent-rim)'
                    : isInsufficient
                    ? '1px solid rgba(239, 68, 68, 0.45)'
                    : '1px solid rgba(5, 223, 114, 0.35)'
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '8px', fontSize: '12px' }}>
                  <span style={{ color: '#94a3b8' }}>Target Keys:</span>
                  <span style={{ fontWeight: 700, color: '#f8fafc' }}>{activeTargets.length} active key(s)</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '8px', fontSize: '12px' }}>
                  <span style={{ color: '#94a3b8' }}>Duration per Key:</span>
                  <span style={{ fontWeight: 700, color: '#c084fc' }}>+{bulkExtendDays} Day(s)</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '8px', fontSize: '12px' }}>
                  <span style={{ color: '#94a3b8' }}>Total Extension Cost:</span>
                  <span className="sg-mono-num" style={{ fontWeight: 800, color: isOwner ? '#fde047' : isInsufficient ? '#ef4444' : 'var(--accent-bright)' }}>
                    {isOwner ? '👑 ₹0 (FREE UNLIMITED)' : `₹${totalCost.toLocaleString('en-IN')}`}
                  </span>
                </div>
                {!isOwner && (
                  <>
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '8px', fontSize: '12px' }}>
                      <span style={{ color: '#94a3b8' }}>Your Current Wallet:</span>
                      <span className="sg-mono-num" style={{ fontWeight: 700, color: '#f8fafc' }}>₹{currentBal.toLocaleString('en-IN')}</span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', paddingTop: '8px', borderTop: '1px solid rgba(148, 163, 184, 0.15)', fontSize: '12px' }}>
                      <span style={{ color: '#94a3b8' }}>Remaining Wallet Balance:</span>
                      <span className="sg-mono-num" style={{ fontWeight: 800, color: isInsufficient ? '#ef4444' : '#05df72' }}>
                        {isInsufficient ? `Insufficient by ₹${(totalCost - currentBal).toLocaleString('en-IN')}` : `₹${remainingBal.toLocaleString('en-IN')}`}
                      </span>
                    </div>
                  </>
                )}
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '12px', marginTop: '22px' }}>
                <button
                  type="button"
                  onClick={closeExtendModal}
                  disabled={bulkExtendBusy}
                  style={styles.modalCancelBtn}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() =>
                    handleBulkExtendAllKeys(
                      bulkExtendDays,
                      true,
                      {
                        targetKeys: activeTargets.map((k) => k.license_key),
                        maxCost: totalCost
                      },
                      creatorFilter
                    )
                  }
                  disabled={bulkExtendBusy || activeTargets.length === 0 || isInsufficient}
                  className="sg-cta-glow"
                  style={{
                    ...styles.submitBtn,
                    width: 'auto',
                    minHeight: '42px',
                    padding: '10px 18px',
                    background: isInsufficient ? 'rgba(239, 68, 68, 0.25)' : 'linear-gradient(135deg, var(--accent-bright) 0%, var(--accent-core) 100%)',
                    border: isInsufficient ? '1px solid rgba(239, 68, 68, 0.45)' : '1px solid var(--accent-rim)',
                    color: isInsufficient ? '#fca5a5' : 'var(--btn-ink)',
                    fontWeight: 800,
                    cursor: isInsufficient || activeTargets.length === 0 ? 'not-allowed' : 'pointer'
                  }}
                >
                  {bulkExtendBusy
                    ? 'EXTENDING KEYS...'
                    : isInsufficient
                    ? 'INSUFFICIENT BALANCE'
                    : isOwner
                    ? `Extend ${activeTargets.length} Keys Now (FREE)`
                    : `Confirm & Deduct ₹${totalCost.toLocaleString('en-IN')}`}
                </button>
              </div>
            </div>
          </div>
        )
      })()}

              {/* ── EDIT APP PROFILE & KILLSWITCH MODAL ─────────────────────────── */}
        {editingApp && (
          <div className="sg-modal-overlay" style={styles.modalOverlay} onClick={() => !editAppLoading && setEditingApp(null)}>
            <div
              className="sg-modal-card"
              style={{
                ...styles.modalCard,
                maxWidth: '480px',
                width: '92%',
                textAlign: 'left',
                padding: '24px'
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '18px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <span style={{ fontSize: '24px' }}>{editingApp.icon || '⚙️'}</span>
                  <div>
                    <h3 style={{ margin: 0, fontSize: '18px', color: '#f8fafc', fontWeight: 800 }}>
                      Configure {editingApp.name}
                    </h3>
                    <div style={{ fontSize: '11px', color: '#64748b' }}>App Versioning &amp; Live Killswitch</div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setEditingApp(null)
                  }}
                  disabled={editAppLoading}
                  style={styles.modalCloseBtn}
                >
                  ✕
                </button>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                <div>
                  <label style={styles.formLabel}>STATUS &amp; KILLSWITCH</label>
                  <RymonSelect
                    value={editAppStatus}
                    onChange={(e) => setEditAppStatus(e.target.value as any)}
                    style={{ ...styles.selectInput, width: '100%' }}
                  >
                    <option value="ACTIVE">🟢 ONLINE (Accept all valid logins)</option>
                    <option value="MAINTENANCE">🛑 MAINTENANCE (Emergency Killswitch - Block all logins)</option>
                    <option value="INACTIVE">⚪ DISABLED</option>
                  </RymonSelect>
                </div>

                <div>
                  <label style={styles.formLabel}>KEYAUTH VERSION POLICY (PER-APP ISOLATED)</label>
                  <RymonSelect
                    value={editAppVersionMode}
                    onChange={(e) => setEditAppVersionMode(e.target.value as KeyAuthVersionMode | 'inherit')}
                    style={{ ...styles.selectInput, width: '100%' }}
                  >
                    {isCanonicalPrimaryAppRow(editingApp) && (
                      <option value="inherit">🔄 Inherit Global Security Policy (Settings Tab)</option>
                    )}
                    <option value="optional">🟢 Allow Old + New (Optional Update Only)</option>
                    <option value="minimum">🟡 Allow Range &gt;= Min Version (Run Old + New Together)</option>
                    <option value="strict">🔴 Strict Latest Only (Block All Older Builds)</option>
                  </RymonSelect>
                  <div style={{ fontSize: '10.5px', color: '#64748b', marginTop: '3px' }}>
                    {editAppVersionMode === 'inherit'
                      ? `Follows Global Security Policy (${securityPolicy.apk_force_update ? `Min v${securityPolicy.apk_min_version || securityPolicy.apk_latest_version}` : 'Optional'}, Latest v${securityPolicy.apk_latest_version}).`
                      : editAppVersionMode === 'strict'
                        ? 'Blocks every client below Latest Version (0 Supabase RPC calls per blocked attempt).'
                        : editAppVersionMode === 'minimum'
                          ? 'Lets clients between Min Version and Latest Version run cleanly while blocking older builds.'
                          : 'All builds connect without blocking; older clients only get update_required: true as a hint.'}
                  </div>
                </div>

                <div className="sg-form-grid-2col" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                  <div>
                    <label style={styles.formLabel}>LATEST VERSION</label>
                    <input
                      type="text"
                      value={editAppVersionMode === 'inherit' ? securityPolicy.apk_latest_version : editAppVersion}
                      onChange={(e) => setEditAppVersion(e.target.value)}
                      disabled={editAppVersionMode === 'inherit'}
                      placeholder="1.0.0"
                      style={{ ...styles.keyInput, width: '100%', opacity: editAppVersionMode === 'inherit' ? 0.6 : 1 }}
                    />
                  </div>
                  <div>
                    <label style={styles.formLabel}>MIN ALLOWED VERSION</label>
                    <input
                      type="text"
                      value={
                        editAppVersionMode === 'inherit'
                          ? (securityPolicy.apk_force_update
                              ? (securityPolicy.apk_min_version || securityPolicy.apk_latest_version)
                              : securityPolicy.apk_latest_version)
                          : editAppVersionMode === 'strict'
                            ? editAppVersion
                            : editAppMinVersion
                      }
                      onChange={(e) => setEditAppMinVersion(e.target.value)}
                      disabled={editAppVersionMode === 'strict' || editAppVersionMode === 'inherit'}
                      placeholder={editAppVersion || '1.0.0'}
                      style={{ ...styles.keyInput, width: '100%', opacity: editAppVersionMode === 'strict' || editAppVersionMode === 'inherit' ? 0.6 : 1 }}
                    />
                  </div>
                </div>

                <div>
                  <label style={styles.formLabel}>MANDATORY UPDATE DOWNLOAD URL</label>
                  <input
                    type="url"
                    value={editAppDownloadUrl}
                    onChange={(e) => setEditAppDownloadUrl(e.target.value)}
                    placeholder="https://example.com/update-loader.exe"
                    style={{ ...styles.keyInput, width: '100%' }}
                  />
                  <div style={{ fontSize: '10.5px', color: '#64748b', marginTop: '3px' }}>
                    Returned when an outdated KeyAuth client connects or polls mode=&quot;version&quot; (~120s edge cache propagation).
                  </div>
                </div>

                <div>
                  <label style={styles.formLabel}>BROADCAST ANNOUNCEMENT BANNER</label>
                  <textarea
                    value={editAppAnnouncement}
                    onChange={(e) => setEditAppAnnouncement(e.target.value)}
                    placeholder="e.g. Servers updated! Enjoy new features in v1.2"
                    rows={2}
                    style={{ ...styles.textarea, width: '100%' }}
                  />
                  <div style={{ fontSize: '10.5px', color: '#64748b', marginTop: '3px' }}>
                    Displayed live inside client loaders upon authentication.
                  </div>
                </div>
              </div>

              {pendingPolicyMirrorRetry && isCanonicalPrimaryAppRow(editingApp) && (
                <div
                  style={{
                    marginTop: '14px',
                    padding: '12px 14px',
                    borderRadius: '10px',
                    background: 'rgba(245, 158, 11, 0.1)',
                    border: '1px solid rgba(245, 158, 11, 0.35)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '10px'
                  }}
                >
                  <div style={{ fontSize: '12px', color: '#fde68a', fontWeight: 600 }}>
                    {pendingPolicyMirrorRetry.failedGlobalBaseline
                      ? `App settings saved (v${pendingPolicyMirrorRetry.version}, min v${pendingPolicyMirrorRetry.min_version}), but Global Security Policy mirror needs confirmation (${pendingPolicyMirrorRetry.error}). Confirming below will mirror only the version policy without overwriting concurrent app status changes.`
                      : `App settings saved, but Global Security Policy baseline could not be verified (${pendingPolicyMirrorRetry.error}). Click REVIEW GLOBAL POLICY & RECONCILE below to fetch and inspect the live global policy first.`}
                  </div>
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                    <button
                      type="button"
                      disabled={editAppLoading}
                      onClick={() => handleRetryGlobalPolicyMirror(true)}
                      style={{
                        alignSelf: 'flex-start',
                        padding: '8px 14px',
                        borderRadius: '8px',
                        background: 'rgba(245, 158, 11, 0.2)',
                        border: '1px solid rgba(245, 158, 11, 0.45)',
                        color: '#fbbf24',
                        fontWeight: 700,
                        fontSize: '11.5px',
                        cursor: 'pointer'
                      }}
                    >
                      {editAppLoading
                        ? 'SYNCING MIRROR...'
                        : pendingPolicyMirrorRetry.failedGlobalBaseline
                          ? 'CONFIRM & MIRROR TO GLOBAL POLICY'
                          : 'REVIEW GLOBAL POLICY & RECONCILE'}
                    </button>
                    <button
                      type="button"
                      disabled={editAppLoading}
                      onClick={() => {
                        setPendingPolicyMirrorRetry(null)
                      }}
                      style={styles.modalCancelBtn}
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              )}

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '20px' }}>
                <button
                  type="button"
                  onClick={() => {
                    setEditingApp(null)
                  }}
                  disabled={editAppLoading}
                  style={styles.modalCancelBtn}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={editAppLoading}
                  onClick={async () => {
                    if (editAppOpRef.current) return
                    const targetAppKey = editingApp.id || editingApp.name
                    const targetAppName = editingApp.name
                    const cleanDl = editAppDownloadUrl.trim()
                    if (cleanDl !== editInitialDownloadUrlRef.current && !isValidHttpDownloadUrl(cleanDl)) {
                      showToast('❌ Invalid Download URL (must start with http:// or https://)')
                      return
                    }
                    const cleanAnn = editAppAnnouncement.trim()
                    if (editAppVersionMode === 'inherit') {
                      editAppOpRef.current = true
                      setEditAppLoading(true)
                      const opScope = getCurrentSessionScopeId()
                      const switchedToInherit = editInitialVersionModeRef.current !== 'inherit'
                      try {
                        const { apps: updated, commitVersion, committedPolicy, versionConflict } = await updateRegisteredAppWithResult(
                          targetAppKey,
                          {
                            ...(switchedToInherit
                              ? {
                                  min_version: null,
                                  version_mode: null,
                                  force_update: null
                                }
                              : {}),
                            ...(cleanDl !== editInitialDownloadUrlRef.current ? { download_url: cleanDl } : {}),
                            ...(cleanAnn !== editInitialAnnouncementRef.current ? { announcement: cleanAnn } : {}),
                            ...(editAppStatus !== editInitialStatusRef.current ? { status: editAppStatus } : {})
                          },
                          true,
                          opScope,
                          switchedToInherit
                            ? {
                                version: editInitialVersionRef.current,
                                min_version: editInitialMinVersionRef.current,
                                version_mode: editInitialVersionModeRef.current
                              }
                            : undefined
                        )
                        commitRegisteredAppsFromWrite(updated, commitVersion, opScope)
                        if (!isRegistrySessionActive(opScope)) return
                        const effectivePolicy = committedPolicy || committedSecurityPolicyRef.current
                        if (committedPolicy) {
                          commitSecurityPolicyFromWrite(effectivePolicy)
                        } else {
                          applyCommittedSecurityPolicy(effectivePolicy)
                        }
                        if (versionConflict) {
                          const liveRow = updated.find(
                            (a) =>
                              String(a?.id || '').toLowerCase() === String(targetAppKey).toLowerCase() ||
                              String(a?.name || '').toLowerCase() === String(targetAppName).toLowerCase()
                          )
                          if (liveRow) applyEditorStateFromRow(liveRow, effectivePolicy)
                          if (isCanonicalPrimaryAppRow(editingApp)) {
                            clearObsoletePendingRetry(liveRow, effectivePolicy)
                          }
                          showToast(`⚠️ ${targetAppName} version settings were modified in another session. Refreshed latest settings; review before saving.`)
                          return
                        }
                        if (isCanonicalPrimaryAppRow(editingApp)) {
                          setUnfinishedGlobalMirrorPending(false)
                          setPendingPolicyMirrorRetry(null)
                        }
                        setEditingApp(null)
                        showToast(`✅ Updated ${targetAppName} settings (Inheriting Global Security Policy)!`)
                      } catch (err: unknown) {
                        if (isRegistrySessionActive(opScope)) {
                          const msg = err instanceof Error ? err.message : 'Failed to update app'
                          showToast(msg)
                        }
                      } finally {
                        editAppOpRef.current = false
                        setEditAppLoading(false)
                      }
                      return
                    }
                    const cleanVer = editAppVersion.trim() || '1.0.0';
                    const cleanMin = editAppVersionMode === 'strict'
                      ? cleanVer
                      : (editAppMinVersion.trim() || cleanVer);
                    const versionPolicyEdited =
                      editAppVersionMode !== editInitialVersionModeRef.current ||
                      cleanVer !== editInitialVersionRef.current ||
                      (editAppVersionMode === 'minimum' && cleanMin !== editInitialMinVersionRef.current)
                    if (versionPolicyEdited) {
                      if (!isComparableSemVer(cleanVer)) {
                        showToast('❌ Invalid Latest Version format (use e.g. 1.0.0 or 1.1.1)');
                        return;
                      }
                      if (!isComparableSemVer(cleanMin)) {
                        showToast('❌ Invalid Min Allowed Version format (use e.g. 1.0.0 or 1.1.1)');
                        return;
                      }
                      if (editAppVersionMode === 'minimum' && compareSemVer(cleanMin, cleanVer) > 0) {
                        showToast('❌ Min Allowed Version cannot be higher than Latest Version');
                        return;
                      }
                    }
                    editAppOpRef.current = true
                    setEditAppLoading(true)
                    const opScope = getCurrentSessionScopeId()
                    try {
                      const { apps: updated, commitVersion, policySyncError, committedPolicy, failedGlobalBaseline, versionConflict } = await updateRegisteredAppWithResult(
                        targetAppKey,
                        {
                          ...(versionPolicyEdited
                            ? {
                                version: cleanVer,
                                min_version: cleanMin,
                                version_mode: editAppVersionMode,
                                force_update: editAppVersionMode !== 'optional'
                              }
                            : {}),
                          ...(cleanDl !== editInitialDownloadUrlRef.current ? { download_url: cleanDl } : {}),
                          ...(cleanAnn !== editInitialAnnouncementRef.current ? { announcement: cleanAnn } : {}),
                          ...(editAppStatus !== editInitialStatusRef.current ? { status: editAppStatus } : {})
                        },
                        !versionPolicyEdited,
                        opScope,
                        versionPolicyEdited
                          ? {
                              version: editInitialVersionRef.current,
                              min_version: editInitialMinVersionRef.current,
                              version_mode: editInitialVersionModeRef.current
                            }
                          : undefined
                      )
                      commitRegisteredAppsFromWrite(updated, commitVersion, opScope)
                      if (!isRegistrySessionActive(opScope)) return
                      const effectivePolicy = committedPolicy || committedSecurityPolicyRef.current
                      if (committedPolicy) {
                        commitSecurityPolicyFromWrite(effectivePolicy)
                      } else {
                        applyCommittedSecurityPolicy(effectivePolicy)
                      }
                      if (versionConflict) {
                        const liveRow =
                          findRegisteredAppEntry(updated, targetAppKey) ||
                          findRegisteredAppEntry(updated, targetAppName)
                        if (liveRow) applyEditorStateFromRow(liveRow, effectivePolicy)
                        if (isCanonicalPrimaryAppRow(editingApp) && versionPolicyEdited) {
                          clearObsoletePendingRetry(liveRow, effectivePolicy)
                        }
                        showToast(`⚠️ ${targetAppName} version settings were modified in another session. Refreshed latest settings; review before saving.`)
                        return
                      }
                      if (policySyncError) {
                        const savedRow =
                          findRegisteredAppEntry(updated, targetAppKey) ||
                          findRegisteredAppEntry(updated, targetAppName)
                        if (savedRow) applyEditorStateFromRow(savedRow, effectivePolicy)
                        setUnfinishedGlobalMirrorPending(false)
                        setPendingPolicyMirrorRetry({
                          version: cleanVer,
                          min_version: cleanMin,
                          version_mode: editAppVersionMode,
                          force_update: editAppVersionMode !== 'optional',
                          error: policySyncError,
                          failedGlobalBaseline
                        })
                        showToast(`⚠️ Saved ${targetAppName} config, but failed to mirror Global Security Policy. Use reconcile option below.`)
                        return
                      }
                      if (isCanonicalPrimaryAppRow(editingApp) && versionPolicyEdited) {
                        setUnfinishedGlobalMirrorPending(false)
                        setPendingPolicyMirrorRetry(null)
                      }
                      setEditingApp(null)
                      showToast(`✅ Updated ${targetAppName} settings (${editAppVersionMode.toUpperCase()} v${cleanVer})!`)
                    } catch (err: unknown) {
                      if (isRegistrySessionActive(opScope)) {
                        const msg = err instanceof Error ? err.message : 'Failed to update app'
                        showToast(msg)
                      }
                    } finally {
                      editAppOpRef.current = false
                      setEditAppLoading(false)
                    }
                  }}
                  className="sg-cta-glow"
                  style={{
                    ...styles.submitBtn,
                    width: 'auto',
                    padding: '10px 20px',
                    minHeight: '42px'
                  }}
                >
                  {editAppLoading ? 'SAVING...' : 'SAVE APP CONFIG'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ── GRANT BONUS TIME MODAL ───────────────────────────────────────── */}
      {bonusModalKey && (() => {
        const creatorFilter = bonusModalKey === 'ALL' ? getEffectiveBulkCreatorFilter(bonusCreatorOverride) : undefined
        const bulkBonusTargets =
          bonusModalKey === 'ALL'
            ? keysList.filter((k) => {
                if (!isBulkBonusEligible(k)) return false
                if (creatorFilter && (k.creator_username || '').toLowerCase() !== creatorFilter.toLowerCase()) return false
                return true
              })
            : []
        const isBulkBonusEmpty = bonusModalKey === 'ALL' && bulkBonusTargets.length === 0
        const closeBonusModal = () => {
          if (bonusLoading) return
          setBonusModalKey(null)
          setBonusCreatorOverride(null)
        }
        return (
        <div className="sg-modal-overlay" style={styles.modalOverlay} onClick={closeBonusModal}>
          <div
            className="sg-modal-card"
            style={{
              ...styles.modalCard,
              maxWidth: '460px',
              width: '92%',
              textAlign: 'left',
              padding: '24px'
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '18px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <span style={{ fontSize: '26px' }}>🎁</span>
                <div>
                  <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 800, color: '#f8fafc' }}>
                    {bonusModalKey === 'ALL'
                      ? (creatorFilter ? `Grant Bonus Time (@${creatorFilter})` : 'Grant Bonus Time to ALL Keys')
                      : 'Grant Bonus Time'}
                  </h3>
                  <div style={{ fontSize: '11px', color: isBulkBonusEmpty ? '#f87171' : '#eab308', marginTop: '2px', fontWeight: 600 }}>
                    {bonusModalKey === 'ALL'
                      ? `Targeting ${bulkBonusTargets.length} active/paused key(s)${creatorFilter ? ` of @${creatorFilter}` : ''} with plans > 3d (skips unused & <=3d)`
                      : `Target: ${bonusModalKey}`}
                  </div>
                </div>
              </div>
              <button
                onClick={closeBonusModal}
                style={{ background: 'transparent', border: '1px solid rgba(148,163,184,0.2)', borderRadius: '6px', color: '#94a3b8', padding: '4px 10px', cursor: 'pointer', fontSize: '14px' }}
              >✕</button>
            </div>

            {/* Quick Presets */}
            <div style={{ marginBottom: '16px' }}>
              <label style={{ fontSize: '11px', fontWeight: 700, color: '#94a3b8', textTransform: 'uppercase', display: 'block', marginBottom: '8px' }}>
                Quick Presets
              </label>
              <div className="sg-bonus-presets-grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '8px' }}>
                {[
                  { label: '+1 Hr', hours: 1 },
                  { label: '+3 Hrs', hours: 3 },
                  { label: '+6 Hrs', hours: 6 },
                  { label: '+12 Hrs', hours: 12 },
                  { label: '+1 Day', hours: 24 },
                  { label: '+3 Days', hours: 72 },
                  { label: '+7 Days', hours: 168 },
                  { label: '+15 Days', hours: 360 }
                ].map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => setBonusHoursInput(preset.hours)}
                    style={{
                      padding: '8px 4px',
                      borderRadius: '8px',
                      fontSize: '11px',
                      fontWeight: 800,
                      cursor: 'pointer',
                      border: bonusHoursInput === preset.hours ? '1px solid #eab308' : '1px solid rgba(148, 163, 184, 0.2)',
                      background: bonusHoursInput === preset.hours ? 'rgba(234, 179, 8, 0.2)' : 'rgba(15, 23, 42, 0.6)',
                      color: bonusHoursInput === preset.hours ? '#eab308' : '#cbd5e1',
                      transition: 'all 0.15s ease'
                    }}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Custom Input */}
            <div style={{ marginBottom: '18px' }}>
              <label style={{ fontSize: '11px', fontWeight: 700, color: '#94a3b8', textTransform: 'uppercase', display: 'block', marginBottom: '8px' }}>
                Custom Duration (Hours)
              </label>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <input
                  type="number"
                  min="0.5"
                  step="0.5"
                  max="2160"
                  value={bonusHoursInput}
                  onChange={(e) => setBonusHoursInput(Math.max(0.5, parseFloat(e.target.value) || 1))}
                  style={{
                    ...styles.keyInput,
                    flex: 1,
                    border: '1px solid var(--accent-rim)',
                    fontSize: '14px',
                    fontWeight: 700
                  }}
                />
                <span className="sg-mono-num" style={{ fontSize: '13px', color: '#94a3b8', fontWeight: 600 }}>
                  ≈ {bonusHoursInput >= 24 ? `${(bonusHoursInput / 24).toFixed(1)} Day(s)` : `${bonusHoursInput} Hr(s)`}
                </span>
              </div>
            </div>

            {/* Summary Banner */}
            <div style={{ background: 'var(--accent-soft)', border: '1px solid var(--accent-rim)', borderRadius: '10px', padding: '12px 14px', marginBottom: '18px' }}>
              <div style={{ fontSize: '12px', color: '#cbd5e1', lineHeight: '1.4' }}>
                🎁 <strong>Complimentary Bonus:</strong> This will extend key expiration by{' '}
                <strong style={{ color: 'var(--accent-bright)' }}>+{bonusHoursInput >= 24 ? `${(bonusHoursInput / 24).toFixed(1)} Day(s) (${bonusHoursInput}h)` : `${bonusHoursInput} Hour(s)`}</strong> without charging wallet balance.
              </div>
            </div>

            {/* Action Buttons */}
            <div style={{ display: 'flex', gap: '10px', justifyContent: 'flex-end' }}>
              <button
                type="button"
                onClick={closeBonusModal}
                disabled={bonusLoading}
                style={styles.modalCancelBtn}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmGrantBonus}
                disabled={bonusLoading || bonusHoursInput <= 0 || isBulkBonusEmpty}
                className="sg-cta-glow"
                style={{
                  ...styles.submitBtn,
                  width: 'auto',
                  minHeight: '42px',
                  padding: '9px 20px',
                  fontSize: '12px',
                  opacity: bonusLoading || isBulkBonusEmpty ? 0.55 : 1,
                  cursor: bonusLoading || isBulkBonusEmpty ? 'not-allowed' : 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px'
                }}
              >
                {bonusLoading ? '⏳ Applying...' : '⚡ Grant Bonus Now'}
              </button>
            </div>
          </div>
        </div>
        )
      })()}

      {/* ── PER-USER BULK KEY CONTROL MODAL ─────────────────────────────────── */}
      {userKeyControlTarget && (() => {
        const targetUsername = userKeyControlTarget.username
        const targetLower = targetUsername.toLowerCase()
        const targetKeys = keysList.filter((k) => (k.creator_username || '').toLowerCase() === targetLower)
        const tc = summarizeLicenseList(targetKeys)
        const targetBlock = getCreatorAccountBlockReason(targetUsername, accountsByLowerUsername, {
          ...creatorBlockCheckOpts,
          checkDeleted: false
        })
        const isModalBusy = userKeyControlBusy || isBulkPausing

        return (
          <div
            className="sg-modal-overlay"
            style={styles.modalOverlay}
            onClick={() => !isModalBusy && setUserKeyControlTarget(null)}
          >
            <div
              className="sg-modal-card"
              style={{
                ...styles.modalCard,
                maxWidth: '540px',
                width: '92%',
                textAlign: 'left',
                padding: '24px'
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '14px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
                  <div style={{ ...styles.avatarCircle, flexShrink: 0 }}>
                    {(targetUsername || 'U').charAt(0).toUpperCase()}
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <h3 style={{ margin: 0, fontSize: '17px', fontWeight: 800, color: '#f8fafc', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      Control Keys • @{targetUsername}
                    </h3>
                    <div style={{ fontSize: '11px', color: '#94a3b8', marginTop: '2px' }}>
                      {String(userKeyControlTarget.role || 'reseller').toUpperCase()} • {tc.total} total key(s) under this user
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => !isModalBusy && setUserKeyControlTarget(null)}
                  style={styles.modalCloseBtn}
                  aria-label="Close user key control modal"
                >
                  ✕
                </button>
              </div>

              {targetBlock && (
                <div
                  style={{
                    marginBottom: '14px',
                    padding: '10px 12px',
                    borderRadius: '10px',
                    background: 'rgba(239, 68, 68, 0.14)',
                    border: '1px solid rgba(239, 68, 68, 0.4)',
                    color: '#fca5a5',
                    fontSize: '12px',
                    fontWeight: 600
                  }}
                >
                  {targetBlock === 'banned'
                    ? '🚫 This user account is currently BANNED — all of their keys are frozen and blocked.'
                    : '⏳ This user subscription is EXPIRED — all active keys are temporarily paused until renewed.'}
                </div>
              )}

              <div className="sg-kv-grid-3col" style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '8px', marginBottom: '16px' }}>
                {[
                  { label: 'Playing Now', val: tc.playingNow, color: '#10b981' },
                  { label: 'Active', val: tc.active, color: '#38bdf8' },
                  { label: 'Unused', val: tc.unused, color: '#eab308' },
                  { label: 'Paused', val: tc.paused, color: '#ffb700' },
                  { label: 'Banned', val: tc.banned, color: '#f43f5e' },
                  { label: 'Expired', val: tc.expired, color: '#ef4444' }
                ].map((item) => (
                  <div
                    key={item.label}
                    style={{
                      padding: '8px 10px',
                      borderRadius: '9px',
                      background: 'rgba(255, 255, 255, 0.03)',
                      border: '1px solid rgba(255, 255, 255, 0.08)'
                    }}
                  >
                    <div style={{ fontSize: '10px', color: '#94a3b8', fontWeight: 700, textTransform: 'uppercase' }}>{item.label}</div>
                    <div className="sg-mono-num" style={{ fontSize: '16px', fontWeight: 800, color: item.color, marginTop: '2px' }}>{item.val}</div>
                  </div>
                ))}
              </div>

              <div className="sg-kv-grid-2col" style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '8px', marginBottom: '14px' }}>
                <button
                  type="button"
                  disabled={isModalBusy || tc.total === 0}
                  onClick={() => handleBulkPauseAllKeys(true, targetUsername)}
                  style={{
                    ...styles.chipBtn,
                    padding: '10px 12px',
                    justifyContent: 'center',
                    fontWeight: 800,
                    color: '#ffb700',
                    borderColor: 'rgba(255, 183, 0, 0.45)',
                    background: 'rgba(255, 183, 0, 0.12)',
                    opacity: isModalBusy || tc.total === 0 ? 0.5 : 1
                  }}
                >
                  ⏸️ Pause All ({tc.active})
                </button>
                <button
                  type="button"
                  disabled={isModalBusy || tc.total === 0 || Boolean(targetBlock)}
                  onClick={() => handleBulkPauseAllKeys(false, targetUsername)}
                  style={{
                    ...styles.chipBtn,
                    padding: '10px 12px',
                    justifyContent: 'center',
                    fontWeight: 800,
                    color: '#05df72',
                    borderColor: 'rgba(5, 223, 114, 0.45)',
                    background: 'rgba(5, 223, 114, 0.12)',
                    opacity: isModalBusy || tc.total === 0 || Boolean(targetBlock) ? 0.5 : 1
                  }}
                >
                  ▶️ Resume All ({tc.paused})
                </button>
                <button
                  type="button"
                  disabled={isModalBusy || tc.hwidBound === 0}
                  onClick={() => handleBulkResetAllHwid(targetUsername)}
                  style={{
                    ...styles.chipBtn,
                    padding: '10px 12px',
                    justifyContent: 'center',
                    fontWeight: 800,
                    color: 'var(--accent-bright)',
                    borderColor: 'var(--accent-rim)',
                    background: 'var(--accent-soft)',
                    opacity: isModalBusy || tc.hwidBound === 0 ? 0.5 : 1
                  }}
                >
                  🔄 Reset All HWID ({tc.hwidBound})
                </button>
                <button
                  type="button"
                  disabled={isModalBusy || tc.total === 0}
                  onClick={() => handleBulkBanAllKeys(true, targetUsername)}
                  style={{
                    ...styles.chipBtn,
                    padding: '10px 12px',
                    justifyContent: 'center',
                    fontWeight: 800,
                    color: '#fda4af',
                    borderColor: 'rgba(244, 63, 94, 0.45)',
                    background: 'rgba(244, 63, 94, 0.14)',
                    opacity: isModalBusy || tc.total === 0 ? 0.5 : 1
                  }}
                >
                  🚫 Ban All Keys ({Math.max(0, tc.total - tc.banned)})
                </button>
                {tc.banned > 0 && (
                  <button
                    type="button"
                    disabled={isModalBusy}
                    onClick={() => handleBulkBanAllKeys(false, targetUsername)}
                    style={{
                      ...styles.chipBtn,
                      padding: '10px 12px',
                      justifyContent: 'center',
                      fontWeight: 800,
                      color: '#6ee7b7',
                      borderColor: 'rgba(16, 185, 129, 0.45)',
                      background: 'rgba(16, 185, 129, 0.14)',
                      opacity: isModalBusy ? 0.5 : 1
                    }}
                  >
                    ✅ Unban All ({tc.banned})
                  </button>
                )}
                <button
                  type="button"
                  disabled={isModalBusy || tc.activeOrPaused === 0}
                  onClick={() => {
                    setUserKeyControlTarget(null)
                    setBulkExtendDays(1)
                    setBulkExtendCreatorOverride(targetUsername)
                    setShowBulkExtendModal(true)
                  }}
                  style={{
                    ...styles.chipBtn,
                    padding: '10px 12px',
                    justifyContent: 'center',
                    fontWeight: 800,
                    color: '#c084fc',
                    borderColor: 'rgba(192, 132, 252, 0.45)',
                    background: 'rgba(168, 85, 247, 0.14)',
                    opacity: isModalBusy || tc.activeOrPaused === 0 ? 0.5 : 1
                  }}
                >
                  ➕ Extend Keys
                </button>
                <button
                  type="button"
                  disabled={isModalBusy || tc.activeOrPaused === 0}
                  onClick={() => {
                    setUserKeyControlTarget(null)
                    setBonusHoursInput(1)
                    setBonusCreatorOverride(targetUsername)
                    setBonusModalKey('ALL')
                  }}
                  style={{
                    ...styles.chipBtn,
                    padding: '10px 12px',
                    justifyContent: 'center',
                    fontWeight: 800,
                    color: '#eab308',
                    borderColor: 'rgba(234, 179, 8, 0.45)',
                    background: 'rgba(234, 179, 8, 0.14)',
                    opacity: isModalBusy || tc.activeOrPaused === 0 ? 0.5 : 1
                  }}
                >
                  🎁 Grant Bonus Time
                </button>
                <button
                  type="button"
                  disabled={isModalBusy || tc.expired === 0}
                  onClick={() => handleQuickBulkDelete('expired', targetUsername)}
                  style={{
                    ...styles.chipBtn,
                    padding: '10px 12px',
                    justifyContent: 'center',
                    fontWeight: 800,
                    color: '#fca5a5',
                    borderColor: 'rgba(239, 68, 68, 0.45)',
                    background: 'rgba(239, 68, 68, 0.14)',
                    opacity: isModalBusy || tc.expired === 0 ? 0.5 : 1
                  }}
                >
                  🧹 Purge Expired ({tc.expired})
                </button>
                <button
                  type="button"
                  disabled={isModalBusy || tc.unused === 0}
                  onClick={() => handleQuickBulkDelete('unused', targetUsername)}
                  style={{
                    ...styles.chipBtn,
                    padding: '10px 12px',
                    justifyContent: 'center',
                    fontWeight: 800,
                    color: '#fdba74',
                    borderColor: 'rgba(249, 115, 22, 0.45)',
                    background: 'rgba(249, 115, 22, 0.14)',
                    opacity: isModalBusy || tc.unused === 0 ? 0.5 : 1
                  }}
                >
                  🟡 Purge Unused ({tc.unused})
                </button>
                {isRootOwner && tc.total > 0 && (
                  <button
                    type="button"
                    disabled={isModalBusy}
                    onClick={() => handleQuickBulkDelete('all', targetUsername)}
                    style={{
                      ...styles.chipBtn,
                      padding: '10px 12px',
                      justifyContent: 'center',
                      fontWeight: 800,
                      color: '#ffffff',
                      borderColor: '#dc2626',
                      background: 'rgba(220, 38, 38, 0.3)',
                      gridColumn: '1 / -1'
                    }}
                  >
                    💥 Permanently Delete ALL {tc.total} Key(s) of @{targetUsername}
                  </button>
                )}
              </div>

              <div style={{ display: 'flex', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  onClick={() => {
                    setKeyCreatorFilter(targetUsername)
                    setKeyStatusFilter('ALL')
                    setUserKeyControlTarget(null)
                    handleSelectTab('keys')
                  }}
                  style={{
                    ...styles.chipBtn,
                    padding: '9px 14px',
                    fontWeight: 800,
                    color: 'var(--accent-bright)',
                    borderColor: 'var(--accent-rim)'
                  }}
                >
                  🔍 View All in Keys Tab →
                </button>
                <button
                  type="button"
                  onClick={() => !isModalBusy && setUserKeyControlTarget(null)}
                  style={styles.modalCancelBtn}
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        )
      })()}

      {/* ── PERMANENT DELETE USER & CASCADE KEYS MODAL ──────────────────────── */}
      {deleteUserModalTarget && (() => {
        const targetName = deleteUserModalTarget.username
        const targetLower = targetName.toLowerCase()
        const directKeysCount = keysList.filter((k) => (k.creator_username || '').toLowerCase() === targetLower).length
        const downlineSet = new Set<string>()
        const queue = [targetLower]
        while (queue.length > 0) {
          const cur = queue.shift()!
          for (const u of usersList) {
            const uName = String(u.username || '').toLowerCase()
            if (uName && !downlineSet.has(uName) && uName !== 'debajoyti' && String(u.uplink || '').toLowerCase() === cur) {
              downlineSet.add(uName)
              queue.push(uName)
            }
          }
        }
        const downlineKeysCount = downlineSet.size > 0
          ? keysList.filter((k) => downlineSet.has((k.creator_username || '').toLowerCase())).length
          : 0

        return (
          <div
            className="sg-modal-overlay"
            style={styles.modalOverlay}
            onClick={() => !deleteUserBusy && setDeleteUserModalTarget(null)}
          >
            <div
              className="sg-modal-card"
              style={{
                ...styles.modalCard,
                maxWidth: '460px',
                width: '92%',
                textAlign: 'left',
                padding: '24px'
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '14px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <span style={{ fontSize: '24px' }}>🗑️</span>
                  <div>
                    <h3 style={{ margin: 0, fontSize: '17px', fontWeight: 800, color: '#f8fafc' }}>
                      Delete @{targetName}?
                    </h3>
                    <div style={{ fontSize: '11px', color: '#fca5a5', marginTop: '2px', fontWeight: 700 }}>
                      {String(deleteUserModalTarget.role || 'user').toUpperCase()} • Permanent Action
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => !deleteUserBusy && setDeleteUserModalTarget(null)}
                  style={styles.modalCloseBtn}
                  aria-label="Close delete confirmation"
                >
                  ✕
                </button>
              </div>

              <div style={{
                padding: '12px 14px',
                borderRadius: '10px',
                background: 'rgba(239, 68, 68, 0.12)',
                border: '1px solid rgba(239, 68, 68, 0.35)',
                color: '#fecaca',
                fontSize: '12.5px',
                lineHeight: 1.5,
                marginBottom: '14px'
              }}>
                <div>• Removes account credentials, login sessions, and wallet permanently.</div>
                <div>• Permanently deletes <strong>{directKeysCount} license key(s)</strong> created by @{targetName} so none remain active.</div>
              </div>

              {downlineSet.size > 0 && (
                <label
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: '10px',
                    padding: '10px 12px',
                    borderRadius: '10px',
                    background: 'rgba(255, 255, 255, 0.04)',
                    border: '1px solid rgba(255, 255, 255, 0.1)',
                    fontSize: '12px',
                    color: '#cbd5e1',
                    cursor: 'pointer',
                    marginBottom: '16px'
                  }}
                >
                  <input
                    type="checkbox"
                    checked={deleteUserCascadeDownlines}
                    onChange={(e) => setDeleteUserCascadeDownlines(e.target.checked)}
                    disabled={deleteUserBusy}
                    style={{ marginTop: '3px' }}
                  />
                  <span>
                    Also delete <strong>{downlineSet.size} downline reseller(s)</strong> and their <strong>{downlineKeysCount} key(s)</strong>
                    <span style={{ display: 'block', fontSize: '11px', color: '#94a3b8', marginTop: '2px' }}>
                      {deleteUserCascadeDownlines
                        ? 'Entire sub-team & their keys will be permanently wiped.'
                        : 'Unchecked: sub-accounts stay active and are reassigned upward safely.'}
                    </span>
                  </span>
                </label>
              )}

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
                <button
                  type="button"
                  onClick={() => setDeleteUserModalTarget(null)}
                  disabled={deleteUserBusy}
                  style={styles.modalCancelBtn}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleConfirmDeleteUser}
                  disabled={deleteUserBusy}
                  style={{
                    ...styles.submitBtn,
                    width: 'auto',
                    minHeight: '42px',
                    padding: '10px 18px',
                    background: 'linear-gradient(135deg, #ef4444 0%, #b91c1c 100%)',
                    border: '1px solid rgba(252, 165, 165, 0.45)',
                    color: '#ffffff',
                    fontWeight: 800,
                    opacity: deleteUserBusy ? 0.65 : 1,
                    cursor: deleteUserBusy ? 'not-allowed' : 'pointer'
                  }}
                >
                  {deleteUserBusy ? 'Deleting...' : `Delete Account & ${deleteUserCascadeDownlines ? directKeysCount + downlineKeysCount : directKeysCount} Keys`}
                </button>
              </div>
            </div>
          </div>
        )
      })()}

      {/* ── RESET USER PASSWORD MODAL ───────────────────────────────────────── */}
      {renewConfirmTarget && (
        <div className="sg-modal-overlay" style={styles.modalOverlay} onClick={() => setRenewConfirmTarget(null)}>
          <div
            className="sg-modal-card"
            style={{
              ...styles.modalCard,
              maxWidth: '420px',
              width: '92%',
              textAlign: 'left',
              padding: '24px'
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '18px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <span style={{ fontSize: '24px' }}>🔄</span>
                <div>
                  <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 800, color: '#f8fafc' }}>
                    Confirm Subscription Renewal
                  </h3>
                  <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>
                    This will deduct credits from your wallet
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setRenewConfirmTarget(null)}
                style={styles.modalCloseBtn}
                aria-label="Close renewal dialog"
              >✕</button>
            </div>

            <div style={{ background: 'var(--accent-soft)', border: '1px solid var(--accent-rim)', borderRadius: '12px', padding: '14px 16px', marginBottom: '18px' }}>
              <div style={{ fontSize: '13px', color: '#94a3b8', marginBottom: '6px' }}>Renewal Details</div>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '6px' }}>
                <span style={{ fontSize: '13px', color: '#cbd5e1' }}>Target Account</span>
                <span style={{ fontSize: '13px', fontWeight: 700, color: 'var(--accent-bright)' }}>@{renewConfirmTarget}</span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '6px' }}>
                <span style={{ fontSize: '13px', color: '#cbd5e1' }}>Duration</span>
                <span className="sg-mono-num" style={{ fontSize: '13px', fontWeight: 700, color: '#c084fc' }}>{renewConfirmDays} Days</span>
              </div>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span style={{ fontSize: '13px', color: '#cbd5e1' }}>Wallet Deduction</span>
                  <span className="sg-mono-num" style={{ fontSize: '13px', fontWeight: 700, color: isOwner ? '#05df72' : 'var(--accent-bright)' }}>
                    {isOwner ? '₹0 (Owner Free)' : `₹${renewConfirmDays === 30 ? (securityPolicy.admin_sub_renew_fee_30d ?? 0) : (securityPolicy.admin_sub_renew_fee_60d ?? 0)}`}
                  </span>
                </div>
            </div>

            {!isOwner && (
              <div style={{ fontSize: '12px', color: '#64748b', marginBottom: '14px', padding: '8px 10px', background: 'rgba(245,158,11,0.08)', border: '1px solid rgba(245,158,11,0.2)', borderRadius: '8px' }}>
                ⚠️ Your current wallet: <strong style={{ color: '#f8fafc' }}>₹{walletBalance.toLocaleString('en-IN')}</strong>
              </div>
            )}

            <div style={{ display: 'flex', gap: '10px' }}>
              <button
                type="button"
                onClick={() => setRenewConfirmTarget(null)}
                style={{ ...styles.modalCancelBtn, flex: 1 }}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleRenewUserSubscription}
                disabled={renewConfirmLoading}
                className="sg-cta-glow"
                style={{
                  ...styles.submitBtn,
                  flex: 2,
                  padding: '10px 14px',
                  minHeight: '42px',
                  cursor: renewConfirmLoading ? 'not-allowed' : 'pointer',
                  fontSize: '13px'
                }}
              >
                {renewConfirmLoading ? '⏳ Renewing...' : `✅ Confirm Renew ${renewConfirmDays}D`}
              </button>
            </div>
          </div>
        </div>
      )}
      {pwdModalUser && (
        <div className="sg-modal-overlay" style={styles.modalOverlay} onClick={() => setPwdModalUser(null)}>
          <div
            className="sg-modal-card"
            style={{
              ...styles.modalCard,
              maxWidth: '480px',
              width: '92%',
              textAlign: 'left',
              padding: '26px'
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '16px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <IconKey size={22} color="#05df72" />
                <div>
                  <h3 style={{ margin: 0, fontSize: '17px', fontWeight: 800, color: '#f8fafc' }}>
                    Reset Password for @{pwdModalUser}
                  </h3>
                  <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>
                    Instantly updates user credentials across RYMON Cloud
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setPwdModalUser(null)}
                style={styles.modalCloseBtn}
                aria-label="Close password reset dialog"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleResetUserPassword}>
              <div style={styles.formGroup}>
                <label style={styles.formLabel}>NEW PASSWORD FOR @{String(pwdModalUser || '').toUpperCase()}</label>
                <div style={{ display: 'flex', gap: '8px' }}>
                  <input
                    type="text"
                    value={pwdNewValue}
                    onChange={(e) => setPwdNewValue(e.target.value)}
                    placeholder="Enter new password..."
                    style={{ ...styles.keyInput, flex: 1, fontFamily: 'var(--mono-font)' }}
                    required
                  />
                  <button
                    type="button"
                    onClick={() => setPwdNewValue(`rymon@${Math.floor(1000 + Math.random() * 9000)}`)}
                    style={{
                      ...styles.chipBtn,
                      fontSize: '11px',
                      whiteSpace: 'nowrap',
                      background: 'var(--accent-soft)',
                      border: '1px solid var(--accent-rim)',
                      color: 'var(--accent-bright)'
                    }}
                  >
                    🎲 Auto-Gen
                  </button>
                </div>
              </div>

              <div style={{ display: 'flex', gap: '8px', marginTop: '12px' }}>
                <button
                  type="button"
                  onClick={() => {
                    void copyWithFeedback(
                      `⚡ Rymon Ghost Connect Login\nUsername: ${pwdModalUser}\nNew Password: ${pwdNewValue}\nPortal: https://greenvest.shop/`,
                      '📋 Copied login credentials to clipboard!'
                    )
                  }}
                  style={{
                    flex: 1,
                    padding: '8px 10px',
                    borderRadius: '8px',
                    background: 'rgba(148, 163, 184, 0.15)',
                    border: '1px solid rgba(148, 163, 184, 0.35)',
                    color: '#e2e8f0',
                    fontSize: '11px',
                    fontWeight: 700,
                    cursor: 'pointer'
                  }}
                >
                  📋 Copy Credentials
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const msg = `⚡ *Rymon Ghost Connect Credentials Updated*\n👤 Username: *${pwdModalUser}*\n🔑 New Password: \`${pwdNewValue}\`\n🌐 Portal: https://greenvest.shop/`
                    window.open(`https://wa.me/?text=${encodeURIComponent(msg)}`, '_blank', 'noopener,noreferrer')
                  }}
                  style={{
                    flex: 1,
                    padding: '8px 10px',
                    borderRadius: '8px',
                    background: 'rgba(34, 197, 94, 0.18)',
                    border: '1px solid #22c55e',
                    color: '#4ade80',
                    fontSize: '11px',
                    fontWeight: 700,
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '5px'
                  }}
                >
                  <IconShare size={13} color="#4ade80" /> Share on WhatsApp
                </button>
              </div>

              <div style={{ display: 'flex', gap: '10px', marginTop: '20px', justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  onClick={() => setPwdModalUser(null)}
                  style={styles.modalCancelBtn}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={pwdLoading}
                  className="sg-cta-glow"
                  style={{
                    ...styles.submitBtn,
                    width: 'auto',
                    minHeight: '42px',
                    padding: '10px 20px'
                  }}
                >
                  {pwdLoading ? 'SAVING...' : 'SAVE NEW PASSWORD'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ── APP PERMISSIONS MODAL (Debajoyti Granular Permission Engine) ─────── */}
      {appPermModalUser && (
        <div className="sg-modal-overlay" style={styles.modalOverlay} onClick={() => !appPermLoading && setAppPermModalUser(null)}>
          <div
            className="sg-modal-card"
            style={{
              ...styles.modalCard,
              maxWidth: '520px',
              maxHeight: '90vh',
              overflowY: 'auto',
              textAlign: 'left'
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '14px' }}>
              <div>
                <h3 style={{ ...styles.modalTitle, margin: 0, textAlign: 'left' }}>
                  Access &amp; Limits: @{appPermModalUser.username}
                </h3>
                <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>
                  Role: {String(appPermModalUser.role || 'reseller').toUpperCase()} • Per-app isolation &amp; feature caps
                </div>
              </div>
              <button
                type="button"
                onClick={() => !appPermLoading && setAppPermModalUser(null)}
                style={{
                  background: 'rgba(255, 255, 255, 0.05)',
                  border: '1px solid rgba(255, 255, 255, 0.1)',
                  borderRadius: '6px',
                  color: '#94a3b8',
                  padding: '6px 8px',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  minWidth: '32px',
                  minHeight: '32px'
                }}
              >
                <IconClose size={16} />
              </button>
            </div>

            <form onSubmit={handleSaveAppPermissions} style={{ display: 'flex', flexDirection: 'column', gap: '14px', marginTop: '12px' }}>
              <div style={{ fontSize: '12px', color: '#94a3b8', lineHeight: '1.5' }}>
                Select exactly which applications and capabilities <strong>@{appPermModalUser.username}</strong> can access. Unchecked apps are completely blocked on both UI and server RPC.
              </div>

              {/* Primary App Explicit Toggle (Revocable!) */}
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: '8px',
                  background: appPermAllowPrimaryApp ? 'rgba(249, 115, 22, 0.14)' : 'rgba(255, 255, 255, 0.03)',
                  border: appPermAllowPrimaryApp ? '1px solid rgba(249, 115, 22, 0.45)' : '1px solid rgba(255, 255, 255, 0.08)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  cursor: 'pointer'
                }}
                onClick={() => setAppPermAllowPrimaryApp(!appPermAllowPrimaryApp)}
              >
                <div>
                  <div style={{ fontSize: '13px', fontWeight: 700, color: appPermAllowPrimaryApp ? '#fb923c' : '#94a3b8' }}>
                    🎮 external kernal (Primary App)
                  </div>
                  <div style={{ fontSize: '10.5px', color: '#64748b' }}>
                    Uncheck to restrict this account to custom KeyAuth apps only
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={appPermAllowPrimaryApp}
                  onChange={(e) => setAppPermAllowPrimaryApp(e.target.checked)}
                  onClick={(e) => e.stopPropagation()}
                  style={{ width: '17px', height: '17px', cursor: 'pointer', accentColor: '#fb923c' }}
                />
              </div>

              {/* Wildcard / All Custom Apps Toggle */}
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: '8px',
                  background: appPermWildcard ? 'rgba(5, 223, 114, 0.12)' : 'rgba(255, 255, 255, 0.04)',
                  border: appPermWildcard ? '1px solid rgba(5, 223, 114, 0.4)' : '1px solid rgba(255, 255, 255, 0.08)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  cursor: 'pointer'
                }}
                onClick={() => setAppPermWildcard(!appPermWildcard)}
              >
                <div>
                  <div style={{ fontSize: '13px', fontWeight: 700, color: appPermWildcard ? '#05df72' : '#f8fafc' }}>
                    ✨ Allow All Active Registered Apps (Wildcard)
                  </div>
                  <div style={{ fontSize: '10.5px', color: '#94a3b8' }}>
                    Grants access to all active Owner-registered custom KeyAuth apps
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={appPermWildcard}
                  onChange={(e) => setAppPermWildcard(e.target.checked)}
                  onClick={(e) => e.stopPropagation()}
                  style={{ width: '17px', height: '17px', cursor: 'pointer', accentColor: '#05df72' }}
                />
              </div>

              {/* Specific Custom Apps Checklist */}
              {!appPermWildcard && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  <div style={{ fontSize: '11px', color: '#cbd5e1', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                    Registered Custom Applications:
                  </div>

                  {registeredApps.filter((a) => a && a.name && !isCanonicalPrimaryApp(a.name) && !isCanonicalPrimaryApp(a.id)).length === 0 ? (
                    <div style={{ fontSize: '11.5px', color: '#64748b', padding: '10px 12px', borderRadius: '8px', background: 'rgba(15, 23, 42, 0.6)', border: '1px dashed rgba(148, 163, 184, 0.25)' }}>
                      No custom apps registered yet. Add apps under the <strong>Apps</strong> tab first.
                    </div>
                  ) : (
                    registeredApps
                      .filter((a) => a && a.name && !isCanonicalPrimaryApp(a.name) && !isCanonicalPrimaryApp(a.id))
                      .map((app) => {
                        const isChecked = appPermSelectedApps.some((a) => a.toLowerCase() === app.name.toLowerCase())
                        return (
                          <div
                            key={app.id || app.name}
                            onClick={() => {
                              if (isChecked) {
                                setAppPermSelectedApps(appPermSelectedApps.filter((a) => a.toLowerCase() !== app.name.toLowerCase()))
                              } else {
                                setAppPermSelectedApps([...appPermSelectedApps, app.name])
                              }
                            }}
                            style={{
                              padding: '10px 12px',
                              borderRadius: '10px',
                              background: isChecked ? 'var(--accent-soft)' : 'rgba(255, 255, 255, 0.03)',
                              border: isChecked ? '1px solid var(--accent-rim)' : '1px solid rgba(255, 255, 255, 0.08)',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              cursor: 'pointer'
                            }}
                          >
                            <span style={{ fontSize: '13px', color: isChecked ? 'var(--accent-bright)' : '#cbd5e1', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                              <IconGamepad size={14} color="var(--accent-core)" /> {app.name}
                              {app.status !== 'ACTIVE' && (
                                <span style={{ fontSize: '10px', color: '#fbbf24', fontWeight: 800 }}>({app.status})</span>
                              )}
                            </span>
                            <input
                              type="checkbox"
                              checked={isChecked}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) => {
                                if (e.target.checked) {
                                  setAppPermSelectedApps([...appPermSelectedApps, app.name])
                                } else {
                                  setAppPermSelectedApps(appPermSelectedApps.filter((a) => a.toLowerCase() !== app.name.toLowerCase()))
                                }
                              }}
                              style={{ width: '16px', height: '16px', cursor: 'pointer', accentColor: 'var(--accent-core)' }}
                            />
                          </div>
                        )
                      })
                  )}
                </div>
              )}

              {/* Per-User Key Capabilities & Limits */}
              <div style={{ paddingTop: '10px', borderTop: '1px solid rgba(255, 255, 255, 0.08)', display: 'flex', flexDirection: 'column', gap: '10px' }}>
                <div style={{ fontSize: '11px', color: 'var(--accent-bright)', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                  Account Capabilities &amp; Limits Override
                </div>

                <div
                  style={{
                    padding: '10px 12px',
                    borderRadius: '8px',
                    background: appPermCanGenerate ? 'rgba(5, 223, 114, 0.08)' : 'rgba(239, 68, 68, 0.14)',
                    border: appPermCanGenerate ? '1px solid rgba(5, 223, 114, 0.3)' : '1px solid rgba(239, 68, 68, 0.45)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    cursor: 'pointer'
                  }}
                  onClick={() => setAppPermCanGenerate(!appPermCanGenerate)}
                >
                  <div>
                    <div style={{ fontSize: '12.5px', fontWeight: 700, color: appPermCanGenerate ? '#f8fafc' : '#fca5a5' }}>
                      🔑 Allow Key Generation
                    </div>
                    <div style={{ fontSize: '10.5px', color: '#94a3b8' }}>
                      Turn OFF to freeze minting for this user without banning existing customer keys
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={appPermCanGenerate}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => setAppPermCanGenerate(e.target.checked)}
                    style={{ width: '17px', height: '17px', cursor: 'pointer', accentColor: '#05df72' }}
                  />
                </div>

                <div className="sg-form-grid-2col" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                  <div>
                    <label style={styles.formLabel}>TRIAL KEYS (2 HOURS)</label>
                    <RymonSelect
                      value={appPermTrialMode}
                      onChange={(e) => setAppPermTrialMode(e.target.value as 'inherit' | 'allow' | 'deny')}
                      style={{ ...styles.selectInput, width: '100%' }}
                    >
                      <option value="inherit">🔄 Inherit Role Policy</option>
                      <option value="allow">✅ Force Allow (2H Trials)</option>
                      <option value="deny">🚫 Force Deny (No Trials)</option>
                    </RymonSelect>
                  </div>
                  <div>
                    <label style={styles.formLabel}>MAX DEVICES PER KEY</label>
                    <RymonSelect
                      value={appPermDevicesMode === 'inherit' ? 'inherit' : String(appPermDevicesMax)}
                      onChange={(e) => {
                        if (e.target.value === 'inherit') {
                          setAppPermDevicesMode('inherit')
                        } else {
                          setAppPermDevicesMode('custom')
                          setAppPermDevicesMax(Math.max(1, Math.min(50, parseInt(e.target.value, 10) || 1)))
                        }
                      }}
                      style={{ ...styles.selectInput, width: '100%' }}
                    >
                      <option value="inherit">🔄 Inherit Role Limit</option>
                      <option value="1">🔒 1 Device Strict</option>
                      <option value="2">📱 Up to 2 Devices</option>
                      <option value="3">📱 Up to 3 Devices</option>
                      <option value="5">📱 Up to 5 Devices</option>
                      <option value="10">📱 Up to 10 Devices</option>
                      <option value="50">📱 Up to 50 Devices</option>
                    </RymonSelect>
                  </div>
                </div>

                <div>
                  <label style={styles.formLabel}>MAX BULK BATCH LIMIT (KEYS / GENERATION)</label>
                  <RymonSelect
                    value={appPermBulkMode === 'inherit' ? 'inherit' : String(appPermBulkMax)}
                    onChange={(e) => {
                      if (e.target.value === 'inherit') {
                        setAppPermBulkMode('inherit')
                      } else {
                        setAppPermBulkMode('custom')
                        setAppPermBulkMax(Math.max(1, Math.min(50, parseInt(e.target.value, 10) || 10)))
                      }
                    }}
                    style={{ ...styles.selectInput, width: '100%' }}
                  >
                    <option value="inherit">🔄 Inherit Role Batch Limit</option>
                    <option value="1">1 Key at a time</option>
                    <option value="5">5 Keys / batch</option>
                    <option value="10">10 Keys / batch</option>
                    <option value="20">20 Keys / batch</option>
                    <option value="50">50 Keys / batch</option>
                  </RymonSelect>
                </div>
              </div>

              <div style={styles.modalActions}>
                <button
                  type="button"
                  onClick={() => setAppPermModalUser(null)}
                  disabled={appPermLoading}
                  style={styles.modalCancelBtn}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={appPermLoading}
                  style={{ ...styles.submitBtn, width: 'auto' }}
                >
                  {appPermLoading ? 'SAVING...' : 'SAVE ACCESS & LIMITS'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {isAuthenticated && !isStreamer && (aiAssistantLoaded || aiAssistantOpen) && (
        <Suspense fallback={null}>
          <RymonAiAssistant
            key={currentUser?.username || 'staff'}
            isOpen={aiAssistantOpen}
            onClose={() => setAiAssistantOpen(false)}
            context={aiContext}
            sessionToken={getStoredSessionToken()}
            onExecuteProposal={handleExecuteAiProposal}
          />
        </Suspense>
      )}

      {/* ── MOBILE BOTTOM FLOATING QUICK ACCESS BAR ─────────────────────────── */}
      {isAuthenticated && (
        <nav className="sg-mobile-bottom-bar" aria-label="Mobile Navigation">
          {isStreamer ? (
            <>
              <button
                type="button"
                className={`sg-mobile-bottom-tab ${activeTab === 'license' ? 'active' : ''}`}
                onClick={() => handleSelectTab('license')}
              >
                <IconKey />
                <span>License</span>
              </button>
              <button
                type="button"
                className={`sg-mobile-bottom-tab ${mobileMenuOpen || ['referrals', 'users', 'add-balance', 'advance', 'apps', 'connect-api', 'delete', 'extend'].includes(activeTab) ? 'active' : ''}`}
                onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
              >
                <IconMenu />
                <span>Menu</span>
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className={`sg-mobile-bottom-tab ${activeTab === 'overview' ? 'active' : ''}`}
                onClick={() => handleSelectTab('overview')}
              >
                <IconOverview />
                <span>Overview</span>
              </button>
              <button
                type="button"
                className={`sg-mobile-bottom-tab ${activeTab === 'keys' ? 'active' : ''}`}
                onClick={() => handleSelectTab('keys')}
              >
                <IconKey />
                <span>Keys</span>
              </button>
              <button
                type="button"
                className={`sg-mobile-bottom-tab sg-mobile-dock-fab ${activeTab === 'generate' ? 'active' : ''}`}
                onClick={() => handleSelectTab('generate')}
              >
                <IconPlus />
                <span>Mint</span>
              </button>
              <button
                type="button"
                className={`sg-mobile-bottom-tab ${activeTab === (isReseller ? 'advance' : 'users') ? 'active' : ''}`}
                onClick={() => handleSelectTab(isReseller ? 'advance' : 'users')}
              >
                {isReseller ? <IconPricing /> : <IconUsers />}
                <span>{isReseller ? 'Rates' : 'Users'}</span>
              </button>
              <button
                type="button"
                className={`sg-mobile-bottom-tab ${mobileMenuOpen || ['referrals', 'add-balance', 'apps', 'connect-api', 'delete', 'extend'].includes(activeTab) ? 'active' : ''}`}
                onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
              >
                <IconMenu />
                <span>Menu</span>
              </button>
            </>
          )}
        </nav>
      )}

    </div>
  )
}

// ── Premium Dark Glassmorphic Design System ──────────────────────────────────
const styles: Record<string, React.CSSProperties> = {
  appShell: {
    minHeight: '100vh',
    backgroundColor: 'var(--bg-void)',
    color: 'var(--text-main)',
    fontFamily: 'var(--sans-font)',
    position: 'relative',
    overflowX: 'clip'
  },
  ambientGrid: {
    position: 'fixed',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'transparent',
    backgroundImage: `
      radial-gradient(circle 920px at 50% -15%, var(--accent-soft), transparent 68%),
      linear-gradient(rgba(255, 255, 255, 0.015) 1px, transparent 1px),
      linear-gradient(90deg, rgba(255, 255, 255, 0.015) 1px, transparent 1px)
    `,
    backgroundSize: '100% 100%, 48px 48px, 48px 48px',
    pointerEvents: 'none',
    zIndex: 0
  },
  topHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: '10px 18px',
    backgroundColor: 'var(--glass-strong)',
    backdropFilter: 'blur(22px) saturate(150%)',
    WebkitBackdropFilter: 'blur(22px) saturate(150%)',
    borderBottom: '1px solid rgba(255, 255, 255, 0.1)',
    boxShadow: '0 10px 30px rgba(0, 0, 0, 0.52)',
    position: 'sticky',
    top: 0,
    zIndex: 50
  },
  headerLeft: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px'
  },
  mobileMenuToggle: {
    display: 'none',
    background: 'transparent',
    border: 'none',
    color: '#f8fafc',
    fontSize: '20px',
    cursor: 'pointer'
  },
  brandCluster: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px'
  },
  brandTitleText: {
    fontFamily: 'var(--display-font)',
    fontSize: '15px',
    fontWeight: 800,
    letterSpacing: '0.06em',
    color: '#f8fafc'
  },
  headerRight: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px'
  },
  balancePill: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    padding: '6px 12px',
    minHeight: '36px',
    backgroundColor: 'rgba(255, 255, 255, 0.055)',
    border: '1px solid rgba(255, 255, 255, 0.13)',
    borderTopColor: 'rgba(255, 255, 255, 0.24)',
    boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.1)',
    borderRadius: '10px',
    fontSize: '12px',
    fontWeight: 700,
    cursor: 'pointer',
    color: '#f8fafc',
    touchAction: 'manipulation'
  },
  balanceAmount: {
    color: 'var(--accent-bright)',
    fontFamily: 'var(--mono-font)',
    fontVariantNumeric: 'tabular-nums'
  },
  telemetryPill: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    padding: '6px 10px',
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
    border: '1px solid rgba(255, 255, 255, 0.1)',
    borderRadius: '8px',
    fontSize: '11px',
    fontWeight: 600
  },
  pulseDot: {
    width: '6px',
    height: '6px',
    borderRadius: '50%'
  },
  telemetryText: {
    color: '#94a3b8'
  },
  pingText: {
    color: 'var(--accent-bright)',
    fontFamily: 'var(--mono-font)',
    fontVariantNumeric: 'tabular-nums',
    fontWeight: 600
  },
  userProfilePill: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    padding: '4px 6px 4px 10px',
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
    border: '1px solid rgba(255, 255, 255, 0.1)',
    borderRadius: '8px'
  },
  userAvatarSquare: {
    width: '24px',
    height: '24px',
    borderRadius: '6px',
    background: 'linear-gradient(135deg, var(--accent-bright), var(--accent-core))',
    color: 'var(--btn-ink)',
    fontWeight: 800,
    fontSize: '12px',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    boxShadow: '0 0 12px var(--accent-glow)'
  },
  userNameBlock: {
    display: 'flex',
    flexDirection: 'column'
  },
  userNameText: {
    fontSize: '12px',
    fontWeight: 600,
    color: '#f8fafc'
  },
  userRoleTag: {
    fontSize: '10px',
    color: 'var(--accent-bright)',
    fontWeight: 600
  },
  headerLogoutBtn: {
    background: 'none',
    border: 'none',
    cursor: 'pointer',
    fontSize: '13px',
    padding: '6px 8px',
    borderRadius: '6px',
    color: '#94a3b8',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center'
  },
  quickLoginBtn: {
    padding: '8px 16px',
    background: 'linear-gradient(135deg, var(--accent-bright) 0%, var(--accent-core) 100%)',
    boxShadow: '0 6px 20px -4px var(--accent-glow), inset 0 1px 0 rgba(255, 255, 255, 0.25)',
    color: 'var(--btn-ink)',
    border: 'none',
    borderRadius: '999px',
    fontWeight: 700,
    fontSize: '12px',
    cursor: 'pointer'
  },
  toastBanner: {
    backgroundColor: 'rgba(16, 185, 129, 0.14)',
    border: '1px solid rgba(16, 185, 129, 0.35)',
    boxShadow: '0 4px 16px rgba(16, 185, 129, 0.15)',
    color: '#10b981',
    padding: '10px 16px',
    textAlign: 'center',
    fontSize: '12px',
    fontWeight: 600
  },
  authGateBox: {
    maxWidth: '430px',
    margin: '32px auto',
    padding: '28px 24px',
    background: 'var(--glass-bg)',
    border: '1px solid rgba(255, 255, 255, 0.11)',
    borderTop: '1px solid rgba(255, 255, 255, 0.30)',
    borderLeft: '1px solid rgba(255, 255, 255, 0.18)',
    boxShadow: '0 6px 16px rgba(0, 0, 0, 0.45), 0 32px 80px rgba(0, 0, 0, 0.78), inset 0 1px 0 rgba(255, 255, 255, 0.16)',
    borderRadius: '22px',
    position: 'relative',
    zIndex: 1
  },
  authBadge: {
    display: 'inline-flex',
    alignItems: 'center',
    padding: '4px 10px',
    borderRadius: '6px',
    backgroundColor: 'var(--accent-soft)',
    color: 'var(--accent-bright)',
    fontSize: '10px',
    fontFamily: 'var(--mono-font)',
    fontWeight: 700,
    letterSpacing: '0.1em',
    border: '1px solid var(--accent-rim)'
  },
  authTabSelector: {
    display: 'flex',
    gap: '4px',
    backgroundColor: 'rgba(5, 3, 11, 0.78)',
    padding: '4px',
    borderRadius: '10px',
    marginBottom: '18px',
    border: '1px solid rgba(255, 255, 255, 0.09)'
  },
  authTabBtn: {
    flex: 1,
    padding: '9px 10px',
    minHeight: '42px',
    borderRadius: '7px',
    border: '1px solid transparent',
    backgroundColor: 'transparent',
    color: '#94a3b8',
    fontSize: '12px',
    fontWeight: 600,
    cursor: 'pointer',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '6px',
    transition: 'background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease'
  },
  authTabBtnActive: {
    backgroundColor: 'var(--accent-soft)',
    borderColor: 'var(--accent-rim)',
    boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.18)',
    color: 'var(--accent-bright)',
    fontWeight: 700
  },
  authHead: {
    fontFamily: 'var(--display-font)',
    fontSize: '19px',
    fontWeight: 800,
    marginBottom: '6px',
    color: '#f8fafc',
    letterSpacing: '-0.02em'
  },
  authForm: {
    display: 'flex',
    flexDirection: 'column',
    gap: '14px'
  },
  formGroup: {
    display: 'flex',
    flexDirection: 'column',
    gap: '6px'
  },
  formLabel: {
    fontSize: '11.5px',
    fontWeight: 600,
    color: '#9fb0c4',
    letterSpacing: '0.015em'
  },
  keyInput: {
    padding: '10px 13px',
    backgroundColor: 'rgba(6, 5, 13, 0.86)',
    border: '1px solid rgba(255, 255, 255, 0.11)',
    borderTopColor: 'rgba(255, 255, 255, 0.2)',
    borderRadius: '11px',
    color: '#f8fafc',
    fontSize: '13.5px',
    outline: 'none',
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '44px',
    transition: 'border-color 0.18s ease, box-shadow 0.18s ease'
  },
  selectInput: {
    padding: '11px 14px',
    backgroundColor: 'rgba(5, 3, 11, 0.76)',
    border: '1px solid rgba(255, 255, 255, 0.12)',
    borderRadius: '9px',
    color: '#f8fafc',
    fontSize: '13.5px',
    outline: 'none',
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '44px',
    transition: 'border-color 0.15s ease, box-shadow 0.15s ease'
  },
  chipBtn: {
    padding: '7px 13px',
    minHeight: '36px',
    backgroundColor: 'rgba(255, 255, 255, 0.05)',
    border: '1px solid rgba(255, 255, 255, 0.12)',
    borderTopColor: 'rgba(255, 255, 255, 0.22)',
    boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.08)',
    borderRadius: '9px',
    color: '#e2e8f0',
    fontSize: '11.5px',
    fontWeight: 600,
    cursor: 'pointer',
    transition: 'transform 0.16s ease, border-color 0.16s ease, background-color 0.16s ease'
  },
  submitBtn: {
    padding: '12px 20px',
    minHeight: '44px',
    background: 'linear-gradient(135deg, var(--accent-bright) 0%, var(--accent-core) 100%)',
    boxShadow: '0 10px 26px -6px var(--accent-glow), inset 0 1px 0 rgba(255, 255, 255, 0.42)',
    color: 'var(--btn-ink)',
    border: '1px solid var(--accent-rim)',
    borderRadius: '10px',
    fontWeight: 800,
    fontSize: '13px',
    letterSpacing: '0.02em',
    cursor: 'pointer',
    transition: 'transform 0.15s ease, filter 0.15s ease, box-shadow 0.2s ease'
  },
  primaryActionBtn: {
    padding: '10px 18px',
    minHeight: '42px',
    background: 'linear-gradient(180deg, #334155 0%, #1e293b 100%)',
    boxShadow: '0 4px 12px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.14)',
    borderRadius: '8px',
    border: '1px solid rgba(255, 255, 255, 0.14)',
    color: '#f8fafc',
    fontSize: '13px',
    fontWeight: 600,
    cursor: 'pointer',
    transition: 'all 0.15s ease'
  },
  errorBox: {
    padding: '10px 12px',
    backgroundColor: 'rgba(239, 68, 68, 0.14)',
    border: '1px solid rgba(239, 68, 68, 0.35)',
    borderRadius: '8px',
    color: '#f87171',
    fontSize: '12px',
    lineHeight: 1.4
  },
  mainLayout: {
    display: 'flex',
    minHeight: 'calc(100vh - 56px)',
    position: 'relative',
    zIndex: 1
  },
  sidebar: {
    width: '240px',
    backgroundColor: 'var(--glass-strong)',
    borderRight: '1px solid rgba(255, 255, 255, 0.1)',
    padding: '16px 12px',
    display: 'flex',
    flexDirection: 'column',
    gap: '12px',
    flexShrink: 0
  },
  sidebarMobileOpen: {
    display: 'flex',
    position: 'fixed',
    top: '56px',
    left: 0,
    bottom: 0,
    zIndex: 100,
    backgroundColor: 'var(--glass-strong)',
    boxShadow: '8px 0 32px rgba(0, 0, 0, 0.65)'
  },
  sidebarUserCard: {
    padding: '10px 12px',
    backgroundColor: 'rgba(255, 255, 255, 0.04)',
    border: '1px solid rgba(255, 255, 255, 0.09)',
    borderTop: '1px solid rgba(255, 255, 255, 0.2)',
    borderRadius: '10px',
    marginBottom: '8px'
  },
  sidebarUserRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px'
  },
  sidebarUserAvatar: {
    width: '28px',
    height: '28px',
    borderRadius: '6px',
    background: 'linear-gradient(135deg, var(--accent-bright), var(--accent-core))',
    color: 'var(--btn-ink)',
    fontWeight: 800,
    fontSize: '12px',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center'
  },
  sidebarUserName: {
    fontSize: '12px',
    fontWeight: 700,
    color: '#f8fafc'
  },
  sidebarUserSub: {
    fontSize: '10px',
    color: '#94a3b8',
    display: 'flex',
    alignItems: 'center',
    gap: '4px',
    marginTop: '2px'
  },
  activeDot: {
    width: '6px',
    height: '6px',
    borderRadius: '50%',
    backgroundColor: '#10b981'
  },
  navStack: {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px'
  },
  navCategoryHeader: {
    fontSize: '10px',
    fontWeight: 700,
    letterSpacing: '0.06em',
    color: '#64748b',
    padding: '12px 8px 4px 8px'
  },
  navItem: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    padding: '10px 12px',
    minHeight: '44px',
    borderRadius: '10px',
    backgroundColor: 'transparent',
    border: '1px solid transparent',
    color: '#94a3b8',
    fontSize: '13px',
    fontWeight: 600,
    cursor: 'pointer',
    textAlign: 'left',
    width: '100%',
    touchAction: 'manipulation',
    transition: 'all 0.16s ease'
  },
  navItemActive: {
    backgroundColor: 'var(--accent-soft)',
    color: '#f8fafc',
    fontWeight: 700,
    border: '1px solid var(--accent-rim)',
    borderLeft: '3px solid var(--accent-core)',
    boxShadow: '0 6px 18px -10px var(--accent-glow), inset 0 1px 0 rgba(255, 255, 255, 0.16)'
  },
  navIcon: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '18px',
    height: '18px',
    flexShrink: 0
  },
  cyanMiniBadge: {
    marginLeft: 'auto',
    fontSize: '9px',
    fontFamily: 'var(--mono-font)',
    padding: '2px 6px',
    borderRadius: '4px',
    backgroundColor: 'var(--accent-soft)',
    color: 'var(--accent-bright)',
    border: '1px solid var(--accent-rim)',
    fontWeight: 700
  },
  contentPane: {
    flex: 1,
    padding: '20px',
    overflowY: 'auto',
    position: 'relative',
    zIndex: 1
  },
  viewContainer: {
    maxWidth: '1200px',
    margin: '0 auto'
  },
  bannerRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: '14px',
    flexWrap: 'wrap',
    gap: '10px'
  },
  pageTitle: {
    fontFamily: 'var(--display-font)',
    fontSize: '20px',
    fontWeight: 800,
    letterSpacing: '-0.025em',
    margin: 0,
    color: '#f8fafc'
  },
  badgeCluster: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px'
  },
  greenPulseBadge: {
    fontSize: '11px',
    fontWeight: 600,
    padding: '4px 8px',
    borderRadius: '6px',
    backgroundColor: 'rgba(16, 185, 129, 0.12)',
    color: '#10b981',
    border: '1px solid rgba(16, 185, 129, 0.25)'
  },
  statGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
    gap: '12px',
    marginBottom: '18px'
  },
  statCard: {
    display: 'flex',
    alignItems: 'center',
    gap: '12px',
    padding: '14px 16px',
    backgroundColor: 'var(--glass-bg)',
    border: '1px solid rgba(255, 255, 255, 0.1)',
    borderTop: '1px solid rgba(255, 255, 255, 0.24)',
    boxShadow: '0 8px 20px -8px rgba(0, 0, 0, 0.55), inset 0 1px 0 rgba(255, 255, 255, 0.1)',
    borderRadius: '14px',
    cursor: 'pointer',
    userSelect: 'none',
    touchAction: 'manipulation',
    minHeight: '68px',
    transition: 'transform 0.2s ease, border-color 0.2s ease'
  },
  statIconFrame: {
    width: '32px',
    height: '32px',
    borderRadius: '8px',
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
    color: '#94a3b8',
    border: '1px solid rgba(255, 255, 255, 0.12)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0
  },
  statNum: {
    fontSize: '18px',
    fontWeight: 800,
    fontFamily: 'var(--mono-font)',
    fontVariantNumeric: 'tabular-nums',
    color: '#f8fafc',
    lineHeight: 1.2
  },
  statLabel: {
    fontSize: '11px',
    fontWeight: 600,
    color: '#94a3b8',
    marginTop: '2px'
  },
  dualGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(min(320px, 100%), 1fr))',
    gap: '16px'
  },
  cardBox: {
    padding: '18px',
    backgroundColor: 'var(--glass-bg)',
    border: '1px solid rgba(255, 255, 255, 0.1)',
    borderTop: '1px solid rgba(255, 255, 255, 0.24)',
    boxShadow: '0 10px 26px -10px rgba(0, 0, 0, 0.55), inset 0 1px 0 rgba(255, 255, 255, 0.1)',
    borderRadius: '16px',
    minWidth: 0
  },
  cardHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: '8px',
    marginBottom: '12px'
  },
  quickGrid: {
    display: 'grid',
    gridTemplateColumns: '1fr 1fr',
    gap: '8px'
  },
  quickActionCard: {
    padding: '10px 12px',
    backgroundColor: 'rgba(255, 255, 255, 0.04)',
    border: '1px solid rgba(255, 255, 255, 0.11)',
    borderTopColor: 'rgba(255, 255, 255, 0.22)',
    boxShadow: '0 4px 14px rgba(0, 0, 0, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.08)',
    borderRadius: '11px',
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    cursor: 'pointer',
    color: '#f8fafc',
    minHeight: '48px',
    touchAction: 'manipulation',
    transition: 'transform 0.15s ease, border-color 0.15s ease, background-color 0.15s ease'
  },
  quickActionIcon: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '20px',
    height: '20px',
    flexShrink: 0
  },
  quickActionTitle: {
    fontSize: '12px',
    fontWeight: 600,
    color: '#f8fafc'
  },
  activityFeed: {
    display: 'flex',
    flexDirection: 'column',
    gap: '6px'
  },
  activityRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    padding: '8px 10px',
    backgroundColor: 'transparent',
    borderBottom: '1px solid rgba(255, 255, 255, 0.04)',
    borderRadius: '6px'
  },
  activityIcon: {
    width: '20px',
    height: '20px',
    borderRadius: '4px',
    backgroundColor: 'rgba(16, 185, 129, 0.12)',
    color: '#10b981',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    fontSize: '10px',
    fontWeight: 700,
    flexShrink: 0
  },
  activityTitle: {
    fontSize: '12px',
    fontWeight: 600,
    color: '#f8fafc'
  },
  activityDetails: {
    fontSize: '11px',
    color: '#94a3b8',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    maxWidth: '100%'
  },
  activityTime: {
    fontSize: '10px',
    color: '#64748b',
    marginLeft: 'auto',
    flexShrink: 0
  },
  centerCardWrapper: {
    maxWidth: '640px',
    margin: '0 auto'
  },
  managementCard: {
    padding: '20px 18px',
    backgroundColor: 'var(--glass-bg)',
    border: '1px solid rgba(255, 255, 255, 0.1)',
    borderTop: '1px solid rgba(255, 255, 255, 0.24)',
    boxShadow: '0 12px 30px -12px rgba(0, 0, 0, 0.58), inset 0 1px 0 rgba(255, 255, 255, 0.1)',
    borderRadius: '16px',
    minWidth: 0
  },
  formGrid2Col: {
    display: 'grid',
    gridTemplateColumns: '1fr 1fr',
    gap: '12px'
  },
  invoiceSummaryBox: {
    marginTop: '16px',
    padding: '14px',
    backgroundColor: 'rgba(5, 3, 11, 0.72)',
    border: '1px solid rgba(255, 255, 255, 0.11)',
    borderTopColor: 'var(--accent-rim)',
    borderRadius: '12px',
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: '10px'
  },
  generatedKeyBox: {
    marginTop: '20px',
    padding: '14px',
    backgroundColor: 'rgba(16, 185, 129, 0.1)',
    border: '1px solid rgba(16, 185, 129, 0.25)',
    borderRadius: '8px'
  },
  generatedKeyRow: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    flexWrap: 'wrap',
    marginTop: '8px',
    gap: '10px'
  },
  keyCodeText: {
    fontSize: '14px',
    fontWeight: 700,
    color: 'var(--accent-bright)',
    letterSpacing: '0.04em',
    fontFamily: 'var(--mono-font)',
    fontVariantNumeric: 'tabular-nums',
    wordBreak: 'break-all'
  },
  copyKeyBtn: {
    padding: '8px 14px',
    minHeight: '36px',
    background: 'linear-gradient(135deg, var(--accent-bright), var(--accent-core))',
    color: 'var(--btn-ink)',
    fontWeight: 700,
    fontSize: '11px',
    border: 'none',
    borderRadius: '6px',
    cursor: 'pointer'
  },
  searchBox: {
    minWidth: 0
  },
  searchInput: {
    width: '100%',
    padding: '10px 14px',
    minHeight: '44px',
    backgroundColor: 'rgba(5, 3, 11, 0.76)',
    border: '1px solid rgba(255, 255, 255, 0.13)',
    borderRadius: '10px',
    color: '#f8fafc',
    fontSize: '13px',
    outline: 'none',
    boxSizing: 'border-box'
  },
  tableCard: {
    backgroundColor: 'var(--glass-bg)',
    border: '1px solid rgba(255, 255, 255, 0.1)',
    borderTop: '1px solid rgba(255, 255, 255, 0.24)',
    boxShadow: '0 12px 30px -12px rgba(0, 0, 0, 0.58), inset 0 1px 0 rgba(255, 255, 255, 0.08)',
    borderRadius: '16px',
    overflow: 'hidden'
  },
  dataTable: {
    width: '100%',
    borderCollapse: 'collapse',
    fontSize: '12px',
    textAlign: 'left'
  },
  th: {
    padding: '11px 12px',
    backgroundColor: 'rgba(9, 7, 16, 0.9)',
    color: '#94a3b8',
    fontSize: '11px',
    fontWeight: 700,
    letterSpacing: '0.04em',
    borderBottom: '1px solid rgba(255, 255, 255, 0.1)'
  },
  tr: {
    borderBottom: '1px solid rgba(255, 255, 255, 0.04)'
  },
  td: {
    padding: '10px 12px',
    verticalAlign: 'middle'
  },
  miniCopyBtn: {
    background: 'none',
    border: 'none',
    cursor: 'pointer',
    fontSize: '12px',
    padding: '4px',
    color: '#94a3b8'
  },
  deviceBarBack: {
    width: '80px',
    height: '4px',
    backgroundColor: 'rgba(255, 255, 255, 0.1)',
    borderRadius: '2px',
    marginTop: '4px',
    overflow: 'hidden'
  },
  deviceBarFill: {
    height: '100%',
    background: 'linear-gradient(90deg, var(--accent-secondary), var(--accent-core))'
  },
  planBadge: {
    padding: '3px 8px',
    backgroundColor: 'rgba(255, 255, 255, 0.05)',
    border: '1px solid rgba(255, 255, 255, 0.08)',
    borderRadius: '6px',
    fontSize: '11px',
    fontWeight: 600,
    color: '#e2e8f0'
  },
  avatarTiny: {
    width: '18px',
    height: '18px',
    borderRadius: '50%',
    background: 'linear-gradient(135deg, var(--accent-bright), var(--accent-core))',
    color: 'var(--btn-ink)',
    fontSize: '10px',
    fontWeight: 800,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center'
  },
  avatarCircle: {
    width: '28px',
    height: '28px',
    borderRadius: '50%',
    backgroundColor: 'var(--accent-soft)',
    color: 'var(--accent-bright)',
    border: '1px solid var(--accent-rim)',
    fontSize: '12px',
    fontWeight: 700,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center'
  },
  statusPill: {
    padding: '3px 8px',
    borderRadius: '6px',
    fontSize: '10px',
    fontWeight: 700,
    display: 'inline-block'
  },
  roleBadge: {
    padding: '2px 6px',
    borderRadius: '4px',
    backgroundColor: 'var(--accent-soft)',
    color: 'var(--accent-bright)',
    border: '1px solid var(--accent-rim)',
    fontSize: '10px',
    fontWeight: 700
  },
  userBalanceGreen: {
    fontSize: '12px',
    fontFamily: 'var(--mono-font)',
    fontVariantNumeric: 'tabular-nums',
    fontWeight: 700,
    color: '#10b981'
  },
  actionIconBtn: {
    background: 'rgba(255, 255, 255, 0.055)',
    border: '1px solid rgba(255, 255, 255, 0.12)',
    borderTopColor: 'rgba(255, 255, 255, 0.22)',
    boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.08)',
    borderRadius: '8px',
    cursor: 'pointer',
    padding: '6px 8px',
    fontSize: '12px',
    color: '#f8fafc',
    minHeight: '36px',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center'
  },
  actionIconCircle: {
    width: '34px',
    height: '34px',
    borderRadius: '8px',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    fontSize: '16px'
  },
  settingToggleRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '14px',
    padding: '12px 0',
    borderTop: '1px solid rgba(255, 255, 255, 0.08)'
  },
  settingTitle: {
    fontSize: '13px',
    fontWeight: 600,
    color: '#f8fafc'
  },
  settingSub: {
    fontSize: '11px',
    color: '#64748b',
    marginTop: '2px'
  },
  switchPill: {
    width: '44px',
    height: '24px',
    borderRadius: '12px',
    padding: '2px',
    cursor: 'pointer',
    boxSizing: 'border-box',
    flexShrink: 0,
    transition: 'background-color 0.15s ease'
  },
  switchKnob: {
    width: '20px',
    height: '20px',
    borderRadius: '50%',
    backgroundColor: '#ffffff',
    transition: 'transform 0.15s ease'
  },
  modalOverlay: {
    position: 'fixed',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(5, 3, 11, 0.80)',
    backdropFilter: 'blur(12px)',
    WebkitBackdropFilter: 'blur(12px)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 1200,
    padding: '14px'
  },
  modalCard: {
    maxWidth: '440px',
    width: '92%',
    padding: '24px 20px',
    backgroundColor: 'rgba(11, 8, 19, 0.86)',
    border: '1px solid rgba(255, 255, 255, 0.12)',
    borderTop: '1px solid var(--accent-rim)',
    borderLeft: '1px solid rgba(255, 255, 255, 0.18)',
    boxShadow: '0 24px 64px -12px rgba(0, 0, 0, 0.86), 0 0 38px var(--accent-soft), inset 0 1px 0 rgba(255, 255, 255, 0.18)',
    borderRadius: '18px',
    textAlign: 'center'
  },
  modalTitle: {
    fontSize: '16px',
    fontWeight: 800,
    color: '#f8fafc',
    margin: '0 0 8px 0'
  },
  modalActions: {
    display: 'flex',
    gap: '10px',
    justifyContent: 'center'
  },
  modalCloseBtn: {
    width: '34px',
    height: '34px',
    minWidth: '34px',
    minHeight: '34px',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: '9px',
    backgroundColor: 'rgba(255, 255, 255, 0.055)',
    border: '1px solid rgba(255, 255, 255, 0.14)',
    color: '#94a3b8',
    fontSize: '14px',
    fontWeight: 700,
    cursor: 'pointer'
  },
  modalCancelBtn: {
    padding: '10px 18px',
    minHeight: '42px',
    borderRadius: '10px',
    backgroundColor: 'rgba(255, 255, 255, 0.055)',
    border: '1px solid rgba(255, 255, 255, 0.14)',
    borderTopColor: 'rgba(255, 255, 255, 0.24)',
    color: '#cbd5e1',
    fontWeight: 600,
    fontSize: '12px',
    cursor: 'pointer'
  }
}
