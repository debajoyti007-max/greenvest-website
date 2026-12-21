import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_KEY_PRICES as PROD_KEY_PRICES,
  KEY_HEARTBEAT_TIMEOUT_MS,
  isLicenseKeyActivelyPlaying,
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
  isComparableSemVer,
  compareSemVer,
  computeOlderSemVerSample,
  resolveEffectiveAppVersionPolicy,
  isCanonicalPrimaryApp,
  isUserAllowedForApp,
  getPermittedAppsForUser,
  formatUserAppAccessBadge,
  resolveUserLimits,
  resolveEffectivePriceMap,
  getCreatorAccountBlockReason
} from '../src/lib/rymonKeyMath.ts'
import { inferIslandTone } from '../src/lib/rymonIslandBus.ts'
import {
  buildCompactAiContext,
  parseLocalAiIntent,
  normalizeEdgeAiResponse,
  enforceRolePolicyOnProposal,
} from '../src/lib/rymonAiAssistant.ts'

// 1. License Key Formats & Masking
describe('RYMON License Key Formats & Sanitization', () => {
  function formatKey(raw) {
    if (!raw) return ''
    const clean = raw.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '')
    return clean
  }

  function maskKey(key) {
    if (!key || key.length <= 8) return '****'
    return key.slice(0, 4) + '-****-****-' + key.slice(-4)
  }

  test('Sanitizes and normalizes license key inputs', () => {
    assert.equal(formatKey('  rymon-vip-2026-demo  '), 'RYMON-VIP-2026-DEMO')
    assert.equal(formatKey('rymon@#$-1234'), 'RYMON-1234')
  })

  test('Masks sensitive middle segments of license keys', () => {
    assert.equal(maskKey('RYMON-AAAA-BBBB-CCCC'), 'RYMO-****-****-CCCC')
    assert.equal(maskKey('SHORT'), '****')
  })
})

// 2. Single-Table License Key Playback Heartbeat Validation (rymon_licenses)
describe('Single-Table License Key Playback Heartbeat', () => {
  test('KEY_HEARTBEAT_TIMEOUT_MS uses 90s Free Tier grace window', () => {
    assert.equal(KEY_HEARTBEAT_TIMEOUT_MS, 90000)
  })

  test('Identifies actively playing keys strictly from ACTIVE bound fresh heartbeats', () => {
    const now = Date.UTC(2026, 11, 14, 12, 0, 0)
    const freshHb = new Date(now - 30000).toISOString()
    const staleHb = new Date(now - KEY_HEARTBEAT_TIMEOUT_MS - 1000).toISOString()
    const futureExp = new Date(now + 86400000).toISOString()
    const pastExp = new Date(now - 1000).toISOString()

    // Active, HWID-bound, fresh heartbeat, valid expiry -> playing
    assert.equal(
      isLicenseKeyActivelyPlaying(
        {
          status: 'ACTIVE',
          is_paused: false,
          device_hwid: 'HWID-ABC-123',
          last_heartbeat: freshHb,
          expires_at: futureExp,
        },
        now
      ),
      true
    )

    // Boundary: exactly 90s ago -> still within grace window
    assert.equal(
      isLicenseKeyActivelyPlaying(
        {
          status: 'ACTIVE',
          is_paused: false,
          device_hwid: 'HWID-ABC-123',
          last_heartbeat: new Date(now - KEY_HEARTBEAT_TIMEOUT_MS).toISOString(),
          expires_at: futureExp,
        },
        now
      ),
      true
    )

    // Stale heartbeat (>90s), unbound HWID (reset), paused, expired, or banned -> offline
    assert.equal(
      isLicenseKeyActivelyPlaying(
        { status: 'ACTIVE', device_hwid: 'HWID-ABC-123', last_heartbeat: staleHb, expires_at: futureExp },
        now
      ),
      false
    )
    assert.equal(
      isLicenseKeyActivelyPlaying(
        { status: 'ACTIVE', device_hwid: '', last_heartbeat: freshHb, expires_at: futureExp },
        now
      ),
      false
    )
    assert.equal(
      isLicenseKeyActivelyPlaying(
        { status: 'ACTIVE', is_paused: true, device_hwid: 'HWID-ABC-123', last_heartbeat: freshHb, expires_at: futureExp },
        now
      ),
      false
    )
    assert.equal(
      isLicenseKeyActivelyPlaying(
        { status: 'PAUSED', device_hwid: 'HWID-ABC-123', last_heartbeat: freshHb, expires_at: futureExp },
        now
      ),
      false
    )
    assert.equal(
      isLicenseKeyActivelyPlaying(
        { status: 'ACTIVE', device_hwid: 'HWID-ABC-123', last_heartbeat: freshHb, expires_at: pastExp },
        now
      ),
      false
    )
    assert.equal(
      isLicenseKeyActivelyPlaying(
        { status: 'BANNED', device_hwid: 'HWID-ABC-123', last_heartbeat: freshHb, expires_at: futureExp },
        now
      ),
      false
    )
    assert.equal(isLicenseKeyActivelyPlaying(null, now), false)
  })
})

// 3. Reseller Pricing Calculation
describe('Reseller Key Pricing & Margin Calculations', () => {
  const DEFAULT_KEY_PRICES = {
    DAY_1: 50,
    DAY_3: 120,
    WEEK_1: 250,
    MONTH_1: 700,
    LIFETIME: 2500,
  }

  function calculateExtensionCost(durationKey, basePriceMap, discountPercent = 0) {
    const base = basePriceMap[durationKey] || 0
    if (discountPercent <= 0) return base
    return Math.max(1, Math.round(base * (1 - discountPercent / 100)))
  }

  test('Calculates standard key extension prices without discount', () => {
    assert.equal(calculateExtensionCost('DAY_1', DEFAULT_KEY_PRICES), 50)
    assert.equal(calculateExtensionCost('MONTH_1', DEFAULT_KEY_PRICES), 700)
    assert.equal(calculateExtensionCost('LIFETIME', DEFAULT_KEY_PRICES), 2500)
  })

  test('Applies reseller discount properly', () => {
    // 20% reseller margin
    assert.equal(calculateExtensionCost('MONTH_1', DEFAULT_KEY_PRICES, 20), 560)
  })
})

// 4. License Duration Extension & Wallet Credit Cut Rules (wired to real rymonKeyMath.ts)
describe('License Duration Extension & Wallet Credit Cut Engine', () => {
  const PRICE_MAP = PROD_KEY_PRICES

  function calculateKeyExtensionCost(days, username, devicesMax = 1, role) {
    return computeExtensionCost({
      days,
      username,
      role,
      devicesMax,
      priceMap: PRICE_MAP
    })
  }

  function validateExtensionRequest(rawDays) {
    const rawNum = Math.floor(Number(rawDays) || 0)
    if (rawNum < 1) {
      return {
        valid: false,
        error: 'Invalid extension duration. Minimum is 1 day.',
      }
    }
    return {
      valid: true,
      days: Math.min(30, rawNum),
    }
  }

  function simulateWalletExtension({ actor, actorRole, balance, days, devicesMax }) {
    const validation = validateExtensionRequest(days)
    if (!validation.valid) {
      return { success: false, error: validation.error }
    }
    const isOwner = actorRole === 'owner' || actor.toLowerCase() === 'debajoyti'
    const cost = isOwner ? 0 : calculateKeyExtensionCost(validation.days, actor, devicesMax)
    if (!isOwner && balance < cost) {
      return {
        success: false,
        error: `Insufficient wallet balance! Extending requires ₹${cost}, but balance is ₹${balance}.`,
      }
    }
    const remainingBalance = isOwner ? balance : balance - cost
    return {
      success: true,
      cost,
      remainingBalance,
      days: validation.days,
    }
  }

  test('Accepts 1 day, 3 days, 7 days, 15 days, 30 days and caps at 30 days', () => {
    assert.equal(validateExtensionRequest(1).days, 1)
    assert.equal(validateExtensionRequest(3).days, 3)
    assert.equal(validateExtensionRequest(7).days, 7)
    assert.equal(validateExtensionRequest(15).days, 15)
    assert.equal(validateExtensionRequest(30).days, 30)
    assert.equal(validateExtensionRequest(45).days, 30) // Capped at 30
  })

  test('Rejects extension requests under 1 day (0 or negative)', () => {
    const res1 = validateExtensionRequest(0)
    assert.equal(res1.valid, false)
    assert.match(res1.error, /Minimum is 1 day/i)

    const res2 = validateExtensionRequest(-5)
    assert.equal(res2.valid, false)
  })

  test('Calculates extension costs for Reseller and Admin based on devices', () => {
    // 1 Day 1 device = ₹35
    assert.equal(calculateKeyExtensionCost(1, 'reseller_sam', 1), 35)
    // 1 Day 2 devices = ₹35 * 2 = ₹70
    assert.equal(calculateKeyExtensionCost(1, 'admin_alex', 2), 70)
    // 3 Days 1 device = ₹50
    assert.equal(calculateKeyExtensionCost(3, 'reseller_sam', 1), 50)
    // 3 Days 3 devices = ₹50 * 3 = ₹150
    assert.equal(calculateKeyExtensionCost(3, 'reseller_sam', 3), 150)
    // 7 Days 1 device = ₹100
    assert.equal(calculateKeyExtensionCost(7, 'reseller_sam', 1), 100)
    // 7 Days 2 devices = ₹100 * 2 = ₹200
    assert.equal(calculateKeyExtensionCost(7, 'admin_alex', 2), 200)
    // 15 Days 1 device = ₹180
    assert.equal(calculateKeyExtensionCost(15, 'reseller_sam', 1), 180)
    // 30 Days 1 device = ₹350
    assert.equal(calculateKeyExtensionCost(30, 'reseller_sam', 1), 350)
  })

  test('Exempts root owner from extension costs (FREE)', () => {
    assert.equal(calculateKeyExtensionCost(1, 'debajoyti', 1), 0)
    assert.equal(calculateKeyExtensionCost(3, 'debajoyti', 2), 0)
    assert.equal(calculateKeyExtensionCost(7, 'debajoyti', 1), 0)
    assert.equal(calculateKeyExtensionCost(30, 'debajoyti', 5), 0)
  })

  test('Deducts credit properly for Admin and Reseller on extension', () => {
    const reseller1Day = simulateWalletExtension({
      actor: 'reseller_sam',
      actorRole: 'reseller',
      balance: 500,
      days: 1,
      devicesMax: 1,
    })
    assert.equal(reseller1Day.success, true)
    assert.equal(reseller1Day.cost, 35)
    assert.equal(reseller1Day.remainingBalance, 465)

    const reseller3Day = simulateWalletExtension({
      actor: 'reseller_sam',
      actorRole: 'reseller',
      balance: 500,
      days: 3,
      devicesMax: 2,
    })
    assert.equal(reseller3Day.success, true)
    assert.equal(reseller3Day.cost, 100)
    assert.equal(reseller3Day.remainingBalance, 400)

    const resellerTx = simulateWalletExtension({
      actor: 'reseller_sam',
      actorRole: 'reseller',
      balance: 500,
      days: 7,
      devicesMax: 1,
    })
    assert.equal(resellerTx.success, true)
    assert.equal(resellerTx.cost, 100)
    assert.equal(resellerTx.remainingBalance, 400)

    const adminTx = simulateWalletExtension({
      actor: 'admin_alex',
      actorRole: 'admin',
      balance: 1000,
      days: 15,
      devicesMax: 2, // 180 * 2 = 360
    })
    assert.equal(adminTx.success, true)
    assert.equal(adminTx.cost, 360)
    assert.equal(adminTx.remainingBalance, 640)
  })

  test('Rejects extension when Admin or Reseller has insufficient credit', () => {
    const failedTx = simulateWalletExtension({
      actor: 'reseller_sam',
      actorRole: 'reseller',
      balance: 60,
      days: 7,
      devicesMax: 1, // Requires 100, only has 60
    })
    assert.equal(failedTx.success, false)
    assert.match(failedTx.error, /Insufficient wallet balance/i)
  })
})

// 5. Role-Based Navigation & Feature Accessibility
describe('Role-Based UI & Navigation Security Scoping', () => {
  function getAllowedTabsForRole(role, isRoot = false) {
    if (role === 'streamer') return ['remote']
    if (role === 'reseller') return ['remote', 'overview', 'generate', 'keys', 'extend', 'advance']
    if (role === 'admin')
      return [
        'remote',
        'overview',
        'generate',
        'keys',
        'extend',
        'users',
        'add-balance',
        'referrals',
        'delete',
        'advance',
      ]
    if (role === 'owner') {
      if (isRoot) {
        return [
          'remote',
          'overview',
          'generate',
          'keys',
          'extend',
          'users',
          'add-balance',
          'referrals',
          'delete',
          'advance',
          'connect-api',
          'apps',
        ]
      }
      return [
        'remote',
        'overview',
        'generate',
        'keys',
        'extend',
        'users',
        'add-balance',
        'referrals',
        'delete',
        'advance',
      ]
    }
    return ['remote']
  }

  test('Guarantees sql-setup and telegram are completely removed from all role navigation', () => {
    for (const role of ['streamer', 'reseller', 'admin', 'owner']) {
      const allowed = getAllowedTabsForRole(role, role === 'owner')
      assert.equal(allowed.includes('sql-setup'), false, `sql-setup must not exist for ${role}`)
      assert.equal(allowed.includes('telegram'), false, `telegram must not exist for ${role}`)
    }
  })

  test('Restricts Reseller navigation strictly to their scope (no add-balance, users, referrals, delete)', () => {
    const resellerTabs = getAllowedTabsForRole('reseller', false)
    assert.deepEqual(resellerTabs, ['remote', 'overview', 'generate', 'keys', 'extend', 'advance'])
    assert.equal(resellerTabs.includes('add-balance'), false)
    assert.equal(resellerTabs.includes('users'), false)
    assert.equal(resellerTabs.includes('referrals'), false)
    assert.equal(resellerTabs.includes('delete'), false)
  })

  test('Restricts Admin from accessing Root-only apps and connect-api', () => {
    const adminTabs = getAllowedTabsForRole('admin', false)
    assert.equal(adminTabs.includes('apps'), false)
    assert.equal(adminTabs.includes('connect-api'), false)
    assert.equal(adminTabs.includes('users'), true)
    assert.equal(adminTabs.includes('referrals'), true)
  })

  test('Permits Administrator role creation only to Root Owner', () => {
    function canCreateAdminInvite(isOwner) {
      return Boolean(isOwner)
    }
    assert.equal(canCreateAdminInvite(true), true)
    assert.equal(canCreateAdminInvite(false), false)
  })
})

// 6. Realtime Activity Log Scoping per Role
describe('Realtime Activity Log Scoping per Role', () => {
  function shouldDeliverActivityToUser(activity, user, downlineUsernames = new Set()) {
    const actorLower = String(activity.actor_username || '').toLowerCase()
    const curUser = String(user?.username || '').toLowerCase()
    const role = user?.role || ''

    // 1. Root Owner (debajoyti): sees all platform activities
    if (!user || curUser === 'debajoyti') {
      return true
    }
    // 2. Reseller: only sees activities they performed themselves
    if (role === 'reseller') {
      return actorLower === curUser
    }
    // 3. Admin: sees activities for themselves + their downline
    if (role === 'admin') {
      return actorLower === curUser || downlineUsernames.has(actorLower)
    }
    // 4. Partner Owner: sees activities for themselves and non-root downlines
    if (role === 'owner') {
      return actorLower !== 'debajoyti'
    }
    return false
  }

  const sampleActivities = [
    { id: '1', title: 'Root Wipe', actor_username: 'debajoyti' },
    { id: '2', title: 'Admin Invite Reseller', actor_username: 'admin_alex' },
    { id: '3', title: 'Downline Key Gen', actor_username: 'reseller_bob' },
    { id: '4', title: 'Foreign Reseller Gen', actor_username: 'reseller_stranger' },
  ]

  test('Root Owner receives all platform activities', () => {
    const rootUser = { username: 'debajoyti', role: 'owner' }
    for (const act of sampleActivities) {
      assert.equal(shouldDeliverActivityToUser(act, rootUser), true)
    }
  })

  test('Reseller receives ONLY activities performed by their own account', () => {
    const reseller = { username: 'reseller_bob', role: 'reseller' }
    assert.equal(shouldDeliverActivityToUser(sampleActivities[0], reseller), false) // Root Wipe
    assert.equal(shouldDeliverActivityToUser(sampleActivities[1], reseller), false) // Admin
    assert.equal(shouldDeliverActivityToUser(sampleActivities[2], reseller), true)  // Self
    assert.equal(shouldDeliverActivityToUser(sampleActivities[3], reseller), false) // Stranger
  })

  test('Admin receives activities for self and downlines, but NEVER root owner activities', () => {
    const admin = { username: 'admin_alex', role: 'admin' }
    const downlines = new Set(['reseller_bob'])
    assert.equal(shouldDeliverActivityToUser(sampleActivities[0], admin, downlines), false) // Root Wipe (Excluded)
    assert.equal(shouldDeliverActivityToUser(sampleActivities[1], admin, downlines), true)  // Self
    assert.equal(shouldDeliverActivityToUser(sampleActivities[2], admin, downlines), true)  // Downline
    assert.equal(shouldDeliverActivityToUser(sampleActivities[3], admin, downlines), false) // Stranger (Excluded)
  })
})

// 7. Bulk Extend All Keys Engine
describe('Bulk Extend All Keys Engine & Credit Cut Calculation', () => {
  function calculateExtensionCost(days, actor, devicesMax = 1) {
    const rawNum = Math.floor(Number(days) || 0)
    let unit = 35
    if (rawNum === 1) unit = 35
    else if (rawNum === 3) unit = 50
    else if (rawNum === 7) unit = 100
    else if (rawNum === 15) unit = 180
    else if (rawNum === 30) unit = 350
    else unit = Math.round(35 * rawNum)
    return unit * Math.max(1, Number(devicesMax) || 1)
  }

  function simulateBulkExtend({ actorRole, balance, days, keys }) {
    const isOwner = actorRole === 'owner'
    const totalCost = isOwner
      ? 0
      : keys.reduce((sum, k) => sum + calculateExtensionCost(days, 'user', k.devices_max || 1), 0)

    if (!isOwner && balance < totalCost) {
      return {
        success: false,
        error: `Insufficient wallet balance! Bulk extending ${keys.length} key(s) costs ₹${totalCost}, but balance is ₹${balance}.`,
      }
    }

    return {
      success: true,
      count: keys.length,
      totalCost,
      remainingBalance: isOwner ? balance : balance - totalCost,
    }
  }

  const sampleKeys = [
    { license_key: 'KEY-1', devices_max: 1 },
    { license_key: 'KEY-2', devices_max: 2 },
    { license_key: 'KEY-3', devices_max: 1 },
  ]

  test('Owner bulk extends all keys with zero wallet deduction (FREE)', () => {
    const res = simulateBulkExtend({
      actorRole: 'owner',
      balance: 999999,
      days: 7,
      keys: sampleKeys,
    })
    assert.equal(res.success, true)
    assert.equal(res.totalCost, 0)
    assert.equal(res.remainingBalance, 999999)
  })

  test('Reseller correctly cuts credit based on duration and devices', () => {
    // 3 keys: dev 1, dev 2, dev 1. For 1 day: (35*1) + (35*2) + (35*1) = 35 + 70 + 35 = 140
    const res1Day = simulateBulkExtend({
      actorRole: 'reseller',
      balance: 500,
      days: 1,
      keys: sampleKeys,
    })
    assert.equal(res1Day.success, true)
    assert.equal(res1Day.totalCost, 140)
    assert.equal(res1Day.remainingBalance, 360)

    // For 3 days: (50*1) + (50*2) + (50*1) = 50 + 100 + 50 = 200
    const res3Day = simulateBulkExtend({
      actorRole: 'reseller',
      balance: 500,
      days: 3,
      keys: sampleKeys,
    })
    assert.equal(res3Day.success, true)
    assert.equal(res3Day.totalCost, 200)
    assert.equal(res3Day.remainingBalance, 300)
  })

  test('Rejects bulk extend when wallet balance is insufficient', () => {
    const res = simulateBulkExtend({
      actorRole: 'reseller',
      balance: 100, // costs 140 for 1 day
      days: 1,
      keys: sampleKeys,
    })
    assert.equal(res.success, false)
    assert.match(res.error, /Insufficient wallet balance/i)
  })
})

// 8. User Wallet Top-Up: Set Exact Balance vs Add Balance
describe('Wallet Top-Up: Set Exact Balance vs Add Balance', () => {
  function simulateTopUpBalance({ isOwner, mode, targetCurrentBalance, amount }) {
    if (isOwner && mode === 'set') {
      if (amount < 0) return { success: false, error: 'Target balance cannot be negative.' }
      return { success: true, newBalance: amount, mode: 'set' }
    }
    // Add mode
    if (amount <= 0) return { success: false, error: 'Transfer amount must be greater than 0.' }
    return { success: true, newBalance: targetCurrentBalance + amount, mode: 'add' }
  }

  test('Owner Set Exact Balance directly adjusts target balance to exact figure (even if lower or zero)', () => {
    // Reseller has 1200, Owner sets exact balance to 500 -> becomes 500 (not 1700!)
    const res = simulateTopUpBalance({
      isOwner: true,
      mode: 'set',
      targetCurrentBalance: 1200,
      amount: 500,
    })
    assert.equal(res.success, true)
    assert.equal(res.newBalance, 500)

    // Owner sets balance to 0 -> becomes 0
    const resZero = simulateTopUpBalance({
      isOwner: true,
      mode: 'set',
      targetCurrentBalance: 1200,
      amount: 0,
    })
    assert.equal(resZero.success, true)
    assert.equal(resZero.newBalance, 0)
  })

  test('Owner Add (Credit) mode increments on top of existing balance', () => {
    const res = simulateTopUpBalance({
      isOwner: true,
      mode: 'add',
      targetCurrentBalance: 1200,
      amount: 300,
    })
    assert.equal(res.success, true)
    assert.equal(res.newBalance, 1500)
  })

  test('Admin / Transfer mode rejects negative or 0 credit amount', () => {
    const resZero = simulateTopUpBalance({
      isOwner: false,
      mode: 'add',
      targetCurrentBalance: 500,
      amount: 0,
    })
    assert.equal(resZero.success, false)
    assert.match(resZero.error, /greater than 0/i)
  })
})

// 9. Master Key Revocation and Backdoor Elimination Engine
describe('Master Key Revocation and Backdoor Elimination Engine', () => {
  function verifyLicenseKeyRule(key) {
    const cleanKey = String(key || '').trim().toUpperCase()
    if (!cleanKey) {
      return { valid: false, error: 'License key is required.' }
    }
    // Strict block of all master key bypasses
    if (cleanKey === 'RYMON-MASTER-KEY' || cleanKey.includes('MASTER') || cleanKey.includes('OWNER')) {
      return {
        valid: false,
        error: 'Invalid license key. Master key bypass has been permanently revoked.',
      }
    }
    return { valid: true, key: cleanKey }
  }

  test('Rejects RYMON-MASTER-KEY unconditionally', () => {
    const res = verifyLicenseKeyRule('RYMON-MASTER-KEY')
    assert.equal(res.valid, false)
    assert.match(res.error, /permanently revoked/i)
  })

  test('Rejects any variant containing MASTER or OWNER', () => {
    assert.equal(verifyLicenseKeyRule('rymon-master-key').valid, false)
    assert.equal(verifyLicenseKeyRule('MASTER-KEY-123').valid, false)
    assert.equal(verifyLicenseKeyRule('VIP-OWNER-BYPASS').valid, false)
  })

  test('Accepts standard valid license keys', () => {
    const res = verifyLicenseKeyRule('RYMON-FF-E9SA-UMC8')
    assert.equal(res.valid, true)
    assert.equal(res.key, 'RYMON-FF-E9SA-UMC8')
  })
})

// 10. Session Persistence, Logout Integrity & Refresh Anti-Auto-Login
describe('Session Persistence, Logout Integrity & Refresh Anti-Auto-Login', () => {
  function simulateAuthFlow() {
    const storage = new Map()
    const sessionStorage = new Map()
    let currentUrl = 'https://greenvest.shop/?key=RYMON-TEST-VIP'

    function login(username, role) {
      sessionStorage.delete('rymon_explicit_logout')
      storage.set('rymon_session_user', JSON.stringify({ username, role }))
    }

    function logout() {
      storage.delete('rymon_session_user')
      storage.delete('rymon_remote_key')
      storage.delete('rymon_remote_expiry')
      sessionStorage.set('rymon_explicit_logout', 'true')
      // Strip query parameters
      currentUrl = currentUrl.split('?')[0]
    }

    function checkOnMount() {
      if (sessionStorage.get('rymon_explicit_logout') === 'true') {
        return { isAuthenticated: false, user: null, reason: 'Explicit logout marker present' }
      }
      const savedUser = storage.get('rymon_session_user')
      if (savedUser) {
        return { isAuthenticated: true, user: JSON.parse(savedUser) }
      }
      const urlParams = new URL(currentUrl).searchParams
      const queryKey = urlParams.get('key') || urlParams.get('k')
      if (queryKey) {
        return { isAuthenticated: true, user: { role: 'streamer', key: queryKey } }
      }
      return { isAuthenticated: false, user: null }
    }

    return { login, logout, checkOnMount, storage, sessionStorage, setUrl: (u) => { currentUrl = u } }
  }

  test('Logging out sets explicit logout flag and strips URL params', () => {
    const env = simulateAuthFlow()
    env.login('testuser', 'reseller')
    assert.equal(env.checkOnMount().isAuthenticated, true)

    env.logout()
    assert.equal(env.storage.has('rymon_session_user'), false)
    assert.equal(env.sessionStorage.get('rymon_explicit_logout'), 'true')
  })

  test('Page refresh after logout stays logged out and rejects auto-login', () => {
    const env = simulateAuthFlow()
    env.login('testuser', 'reseller')
    env.logout()

    // Simulate page refresh (new mount)
    const mountState = env.checkOnMount()
    assert.equal(mountState.isAuthenticated, false)
    assert.equal(mountState.user, null)
    assert.equal(mountState.reason, 'Explicit logout marker present')
  })

  test('Logging back in clears explicit logout flag so session persists normally', () => {
    const env = simulateAuthFlow()
    env.login('testuser', 'reseller')
    env.logout()
    assert.equal(env.checkOnMount().isAuthenticated, false)

    // User logs in again
    env.login('testuser', 'reseller')
    assert.equal(env.sessionStorage.has('rymon_explicit_logout'), false)
    assert.equal(env.checkOnMount().isAuthenticated, true)
  })
})

// 11. Cumulative License Key Duration Extension (Fresh vs Active Keys)
describe('Cumulative License Key Duration Extension (Fresh vs Active Keys)', () => {
  function extendKeyDuration(license, daysToAdd) {
    const newPlan = addPlanDaysLabel(license.plan_duration || '1 Day', daysToAdd)

    let newExpiresAt = null
    if (license.expires_at) {
      // Active key: timer is ticking, add days to existing expiration
      const base = Math.max(new Date(license.expires_at).getTime(), Date.now())
      newExpiresAt = new Date(base + daysToAdd * 86400000).toISOString()
    } else {
      // Fresh unactivated key: timer must NOT start ticking until 1st login!
      newExpiresAt = null
    }

    return {
      plan_duration: newPlan,
      expires_at: newExpiresAt,
      isFresh: newExpiresAt === null,
      status: license.status
    }
  }

  test('Fresh unactivated key cumulatively extends plan duration without starting timer', () => {
    const fresh7DayKey = {
      license_key: 'RYMON-TEST-FRESH',
      plan_duration: '7 Days',
      expires_at: null,
      status: 'WAITING'
    }

    // Extend fresh 7-day key by 1 day
    const res1 = extendKeyDuration(fresh7DayKey, 1)
    assert.equal(res1.plan_duration, '8 Days')
    assert.equal(res1.expires_at, null)
    assert.equal(res1.isFresh, true)

    // Extend again by 3 days
    const res2 = extendKeyDuration(res1, 3)
    assert.equal(res2.plan_duration, '11 Days')
    assert.equal(res2.expires_at, null)
    assert.equal(res2.isFresh, true)
  })

  test('Active ticking key correctly adds extension days onto expires_at and strips legacy tags', () => {
    const now = Date.now()
    const activeKey = {
      license_key: 'RYMON-TEST-ACTIVE',
      plan_duration: '7 Days [VIP]',
      expires_at: new Date(now + 5 * 86400000).toISOString(), // 5 days remaining
      status: 'ACTIVE'
    }

    // Extend active key by 7 days (legacy [VIP] suffix is normalized away)
    const res = extendKeyDuration(activeKey, 7)
    assert.equal(res.plan_duration, '14 Days')
    assert.notEqual(res.expires_at, null)

    const expectedMs = now + 12 * 86400000
    const actualMs = new Date(res.expires_at).getTime()
    assert.ok(Math.abs(actualMs - expectedMs) < 2000)
  })
})

// 12. Real rymonKeyMath Production Calculation Parity Engine
describe('Real rymonKeyMath Production Parity Engine', () => {
  test('Paused key whose raw expires_at passed while paused stays PAUSED with frozen remaining ms', () => {
    // Mirrors live DB anomaly shape (paused at 14:22Z with ~2h48m left until 17:11Z, checked at 18:01Z)
    const nowMs = Date.parse('2026-12-02T18:01:08Z')
    const pausedKey = {
      status: 'PAUSED',
      is_paused: true,
      plan_duration: '7 Days',
      paused_at: '2026-12-02T14:22:20Z',
      expires_at: '2026-12-02T17:11:01Z'
    }
    assert.equal(isLicenseEffectivelyPaused(pausedKey), true)
    assert.equal(isLicenseEffectivelyExpired(pausedKey, nowMs), false)
    assert.equal(isBulkExtendEligible(pausedKey, nowMs), true)

    const remMs = getEffectiveRemainingMs(pausedKey, nowMs)
    assert.equal(remMs, Date.parse('2026-12-02T17:11:01Z') - Date.parse('2026-12-02T14:22:20Z'))
    // Must stay constant even an hour later
    assert.equal(getEffectiveRemainingMs(pausedKey, nowMs + 3600_000), remMs)
  })

  test('Paused key with expires_at <= paused_at IS expired; unpaused expired, BANNED, WAITING, and <=3d keys are excluded from bulk extend & bonus', () => {
    const nowMs = Date.parse('2026-12-02T18:01:08Z')
    const futureExp = '2026-12-03T17:00:00Z'
    assert.equal(
      isLicenseEffectivelyExpired({
        status: 'PAUSED',
        is_paused: true,
        paused_at: '2026-12-02T18:00:00Z',
        expires_at: '2026-12-02T17:00:00Z'
      }, nowMs),
      true
    )
    assert.equal(
      isBulkExtendEligible({ status: 'ACTIVE', is_paused: false, plan_duration: '7 Days', expires_at: '2026-12-02T17:00:00Z' }, nowMs),
      false
    )
    assert.equal(isBulkExtendEligible({ status: 'EXPIRED', plan_duration: '30 Days', expires_at: '2026-12-02T17:00:00Z' }, nowMs), false)
    assert.equal(isBulkExtendEligible({ status: 'BANNED', plan_duration: '30 Days', expires_at: futureExp }, nowMs), false)
    assert.equal(isBulkExtendEligible({ status: 'WAITING', plan_duration: '30 Days', expires_at: null }, nowMs), false)
    assert.equal(isBulkExtendEligible({ status: 'ACTIVE', plan_duration: '30 Days', expires_at: null }, nowMs), false)
    assert.equal(isBulkExtendEligible({ expires_at: null }, nowMs), false)
    assert.equal(isBulkExtendEligible({ status: 'UNKNOWN', expires_at: null }, nowMs), false)

    // Exclude 2 Hours, 1 Day, 3 Days (standard & [VIP]) from bulk extend & bulk bonus
    for (const shortPlan of ['2 Hours', '2 Hours [VIP]', '1 Day', '1 Day [VIP]', '3 Days', '3 Days [VIP]']) {
      assert.equal(isShortPlanExcludedFromBulk(shortPlan), true)
      assert.equal(isBulkExtendEligible({ status: 'ACTIVE', plan_duration: shortPlan, expires_at: futureExp }, nowMs), false)
      assert.equal(isBulkBonusEligible({ status: 'ACTIVE', plan_duration: shortPlan, expires_at: futureExp }, nowMs), false)
    }

    // 7+ Days activated keys ARE eligible for bulk extend & bonus
    for (const longPlan of ['7 Days', '7 Days [VIP]', '15 Days', '30 Days [VIP]']) {
      assert.equal(isShortPlanExcludedFromBulk(longPlan), false)
      assert.equal(isBulkExtendEligible({ status: 'ACTIVE', plan_duration: longPlan, expires_at: futureExp }, nowMs), true)
      assert.equal(isBulkBonusEligible({ status: 'PAUSED', is_paused: true, paused_at: nowMs ? new Date(nowMs - 1000).toISOString() : null, plan_duration: longPlan, expires_at: futureExp }, nowMs), true)
    }

    // Bulk pause skips unused WAITING keys; bulk resume still cleanly restores legacy paused WAITING rows
    assert.equal(isBulkPauseEligible({ status: 'WAITING', plan_duration: '7 Days', expires_at: null }, true, nowMs), false)
    assert.equal(isBulkPauseEligible({ status: 'ACTIVE', plan_duration: '1 Day', expires_at: futureExp }, true, nowMs), true)
    assert.equal(isBulkPauseEligible({ status: 'PAUSED', is_paused: true, expires_at: null }, false, nowMs), true)
    assert.equal(isBulkPauseEligible({ status: 'BANNED', is_paused: true, expires_at: futureExp }, false, nowMs), false)
  })

  test('2 Hours plan extends cumulatively in Hours and strips legacy VIP labels', () => {
    assert.equal(addPlanDaysLabel('2 Hours', 1), '26 Hours')
    assert.equal(addPlanDaysLabel('2 Hours [VIP]', 3), '74 Hours')
    assert.equal(addPlanDaysLabel('15 Days', 3), '18 Days')
    assert.equal(addPlanDaysLabel('30 Days [VIP]', 3), '33 Days')

    assert.equal(computeDurationMsFromPlan('26 Hours'), 26 * 3600000)
    assert.equal(computeDurationMsFromPlan('18 Days'), 18 * 86400000)
    assert.equal(computeDurationMsFromPlan('18 Days [VIP]'), 18 * 86400000)
    assert.equal(computeDurationMsFromPlan('1 Month'), 30 * 86400000)
  })

  test('computeExtensionCost handles owner roles and standard device multipliers; prefix sanitizes safely', () => {
    assert.equal(computeExtensionCost({ days: 7, username: 'debajoyti', devicesMax: 5 }), 0)
    assert.equal(computeExtensionCost({ days: 7, username: 'ryzen', role: 'owner', devicesMax: 5 }), 0)
    assert.equal(
      computeExtensionCost({ days: 7, username: 'any_owner', role: 'owner', devicesMax: 3 }),
      0
    )
    // Standard pricing without VIP surcharge: 7 Days base 100 * 2 devices = 200
    assert.equal(
      computeExtensionCost({ days: 7, username: 'reseller_sam', role: 'reseller', devicesMax: 2 }),
      200
    )
    assert.equal(sanitizeLicensePrefix('---'), 'RYMON')
    assert.equal(sanitizeLicensePrefix('  vip$01 '), 'VIP01')
    assert.equal(sanitizeLicensePrefix('ß-abc'), 'ABC')
    assert.equal(sanitizeLicensePrefix(' ab-1 '), 'AB1')
  })
})

// 14. KeyAuth Multi-App Version Policy Resolution & Isolation
describe('KeyAuth Multi-App Version Policy Resolution & Isolation', () => {
  test('isComparableSemVer and compareSemVer validate strict suffixes and handle 2.5 vs 2.5.0 / 2.10', () => {
    assert.equal(isComparableSemVer('2.5.0'), true)
    assert.equal(isComparableSemVer('v2.5'), true)
    assert.equal(isComparableSemVer('2.5.0-beta.1'), true)
    assert.equal(isComparableSemVer('2.5.0-'), false)
    assert.equal(isComparableSemVer('2.5.0+'), false)

    assert.equal(compareSemVer('2.5', '2.5.0'), 0)
    assert.equal(compareSemVer('2.9', '2.10'), -1)
    assert.equal(compareSemVer('2.6.0', '2.5.9'), 1)
  })

  test('Primary external kernal uses fallback policy only until explicit per-app version_mode is configured', () => {
    const legacyMinFf = resolveEffectiveAppVersionPolicy(
      { id: 'external_kernal_qr5v', name: 'external kernal', version: '2.5.0' },
      { apk_force_update: true, apk_latest_version: '2.6.0', apk_min_version: '2.4.0' }
    )
    assert.equal(legacyMinFf.version, '2.6.0')
    assert.equal(legacyMinFf.minVersion, '2.4.0')
    assert.equal(legacyMinFf.forceUpdate, true)
    assert.equal(legacyMinFf.versionMode, 'minimum')
    assert.equal(legacyMinFf.enforcedVersion, '2.4.0')

    const legacyStrictFf = resolveEffectiveAppVersionPolicy(
      { id: 'external_kernal_qr5v', name: 'external kernal', version: '2.5.0' },
      { apk_force_update: true, apk_latest_version: '2.6.0', apk_min_version: '2.6.0' }
    )
    assert.equal(legacyStrictFf.versionMode, 'strict')
    assert.equal(legacyStrictFf.enforcedVersion, '2.6.0')

    const explicitMinFf = resolveEffectiveAppVersionPolicy(
      { id: 'external_kernal_qr5v', name: 'external kernal', version: '2.7.0', min_version: '2.5.0', version_mode: 'minimum', force_update: true },
      { apk_force_update: false, apk_latest_version: '2.5.0', apk_min_version: '2.4.0' }
    )
    assert.equal(explicitMinFf.version, '2.7.0')
    assert.equal(explicitMinFf.minVersion, '2.5.0')
    assert.equal(explicitMinFf.versionMode, 'minimum')
    assert.equal(explicitMinFf.enforcedVersion, '2.5.0')
  })

  test('canExtendKeyByDays enforces 365-day cap on WAITING, ACTIVE, and PAUSED keys', () => {
    const now = Date.UTC(2026, 11, 3, 12, 0, 0)
    const dayMs = 86400000

    assert.equal(canExtendKeyByDays({ status: 'WAITING', plan_duration: '1 Year', expires_at: null }, 1, now), false)
    assert.equal(canExtendKeyByDays({ status: 'WAITING', plan_duration: '360 Days', expires_at: null }, 5, now), true)
    assert.equal(canExtendKeyByDays({ status: 'WAITING', plan_duration: '360 Days', expires_at: null }, 6, now), false)

    assert.equal(
      canExtendKeyByDays({ status: 'ACTIVE', expires_at: new Date(now + 360 * dayMs).toISOString() }, 5, now),
      true
    )
    assert.equal(
      canExtendKeyByDays({ status: 'ACTIVE', expires_at: new Date(now + 360 * dayMs).toISOString() }, 6, now),
      false
    )
    assert.equal(
      canExtendKeyByDays(
        {
          status: 'PAUSED',
          is_paused: true,
          paused_at: new Date(now - 5 * dayMs).toISOString(),
          expires_at: new Date(now + 358 * dayMs).toISOString()
        },
        3,
        now
      ),
      false
    )
    assert.equal(canExtendKeyByDays({ status: 'BANNED', expires_at: null, plan_duration: '1 Day' }, 1, now), false)

    // Bulk extend blocks WAITING & short <= 3 day plans while enforcing 365d cap on 7d+ active keys
    assert.equal(canBulkExtendKeyByDays({ status: 'WAITING', plan_duration: '30 Days', expires_at: null }, 1, now), false)
    assert.equal(
      canBulkExtendKeyByDays({ status: 'ACTIVE', plan_duration: '1 Day', expires_at: new Date(now + 1 * dayMs).toISOString() }, 1, now),
      false
    )
    assert.equal(
      canBulkExtendKeyByDays({ status: 'ACTIVE', plan_duration: '3 Days [VIP]', expires_at: new Date(now + 3 * dayMs).toISOString() }, 1, now),
      false
    )
    assert.equal(
      canBulkExtendKeyByDays({ status: 'ACTIVE', plan_duration: '7 Days', expires_at: new Date(now + 360 * dayMs).toISOString() }, 5, now),
      true
    )
    assert.equal(
      canBulkExtendKeyByDays({ status: 'ACTIVE', plan_duration: '7 Days', expires_at: new Date(now + 360 * dayMs).toISOString() }, 6, now),
      false
    )
  })

  test('Newly added custom KeyAuth apps never inherit global external kernal apk_force_update', () => {
    const customApp = resolveEffectiveAppVersionPolicy(
      { id: 'tool_x', name: 'Tool X', version: '1.0.0' },
      { apk_force_update: true, apk_latest_version: '2.6.0', apk_min_version: '2.5.0' }
    )
    assert.equal(customApp.version, '1.0.0')
    assert.equal(customApp.versionMode, 'optional')
    assert.equal(customApp.forceUpdate, false)

    const explicitMinNoAppMin = resolveEffectiveAppVersionPolicy(
      { id: 'external_kernal_qr5v', name: 'external kernal', version: '3.0.0', version_mode: 'minimum' },
      { apk_force_update: true, apk_latest_version: '3.0.0', apk_min_version: '1.0.0' }
    )
    assert.equal(explicitMinNoAppMin.minVersion, '3.0.0')
    assert.equal(explicitMinNoAppMin.enforcedVersion, '3.0.0')
  })
})

// 15. Granular Per-App Access, Capability Limits & Per-App Pricing
describe('Granular Per-App Access, Capability Limits & App Pricing', () => {
  const sampleApps = [
    { id: 'external_kernal_qr5v', name: 'external kernal', status: 'ACTIVE', icon: '🔥' },
    { id: 'tool_x', name: 'Tool X', status: 'ACTIVE', icon: '🛠️' },
    { id: 'ff_custom', name: 'external kernal Custom', status: 'ACTIVE', icon: '🎯' },
    { id: 'offline_mod', name: 'Offline Mod', status: 'MAINTENANCE', icon: '⚠️' }
  ]

  test('isCanonicalPrimaryApp rejects substring bypasses like external kernal Custom', () => {
    assert.equal(isCanonicalPrimaryApp('external kernal'), true)
    assert.equal(isCanonicalPrimaryApp('external_kernal_qr5v'), true)
    assert.equal(isCanonicalPrimaryApp('external kernal Custom'), false)
    assert.equal(isCanonicalPrimaryApp('Tool X'), false)
  })

  test('Reseller can be restricted to Tool X only with external kernal revoked', () => {
    const sellerToolOnly = {
      username: 'seller_a',
      role: 'reseller',
      permissions: {
        app_access_explicit: true,
        allow_primary_app: false,
        allow_custom_apps: false,
        allowed_apps: ['Tool X']
      }
    }
    const policy = { allow_admin_custom_apps: true, allow_reseller_custom_apps: false }

    assert.equal(isUserAllowedForApp(sellerToolOnly, 'external kernal', policy, sampleApps), false)
    assert.equal(isUserAllowedForApp(sellerToolOnly, 'Tool X', policy, sampleApps), true)
    assert.equal(isUserAllowedForApp(sellerToolOnly, 'external kernal Custom', policy, sampleApps), false)
    assert.equal(isUserAllowedForApp(sellerToolOnly, 'Offline Mod', policy, sampleApps), false)

    const permitted = getPermittedAppsForUser(sellerToolOnly, sampleApps, policy)
    assert.deepEqual(
      permitted.map((a) => a.name),
      ['Tool X']
    )

    const badge = formatUserAppAccessBadge(sellerToolOnly, sampleApps, policy)
    assert.equal(badge.allowPrimaryApp, false)
    assert.equal(badge.hasAny, true)
    assert.match(badge.label, /Tool X/)
  })

  test('Explicit Admin permissions block global role fallback when revoked and accurately match badge', () => {
    const lockedAdmin = {
      username: 'admin_locked',
      role: 'admin',
      permissions: {
        app_access_explicit: true,
        allow_primary_app: false,
        allow_custom_apps: false,
        allowed_apps: []
      }
    }
    const policy = { allow_admin_custom_apps: true, allow_reseller_custom_apps: false }
    assert.deepEqual(getPermittedAppsForUser(lockedAdmin, sampleApps, policy), [])
    const badge = formatUserAppAccessBadge(lockedAdmin, sampleApps, policy)
    assert.equal(badge.hasAny, false)
    assert.equal(badge.label, '🚫 No Apps')

    const nonExplicitAdmin = {
      username: 'admin_legacy',
      role: 'admin',
      permissions: { allow_custom_apps: false }
    }
    assert.equal(isUserAllowedForApp(nonExplicitAdmin, 'Tool X', policy, sampleApps), true)
    assert.match(formatUserAppAccessBadge(nonExplicitAdmin, sampleApps, policy).label, /Role/)
  })

  test('Non-owners cannot mint keys for MAINTENANCE, INACTIVE, or unregistered apps even with wildcard', () => {
    const wildcardReseller = {
      username: 'vip_reseller',
      role: 'reseller',
      permissions: { allow_custom_apps: true, app_access_explicit: true, allow_primary_app: true }
    }
    assert.equal(isUserAllowedForApp(wildcardReseller, 'Tool X', {}, sampleApps), true)
    assert.equal(isUserAllowedForApp(wildcardReseller, 'Offline Mod', {}, sampleApps), false)
    assert.equal(isUserAllowedForApp(wildcardReseller, 'Fake App', {}, sampleApps), false)
  })

  test('resolveUserLimits applies per-user capability overrides cleanly over role defaults', () => {
    const policy = {
      allow_admin_trial_keys: true,
      allow_reseller_trial_keys: false,
      reseller_max_devices_limit: 1,
      reseller_max_bulk_limit: 10
    }

    const pausedSeller = {
      username: 's1',
      role: 'reseller',
      permissions: { generate_key: false, allow_trial_keys: true, max_devices_override: 5, max_bulk_override: 25 }
    }
    const limits = resolveUserLimits(pausedSeller, policy)
    assert.equal(limits.canGenerateKeys, false)
    assert.equal(limits.allowTrialKeys, true)
    assert.equal(limits.maxDevices, 5)
    assert.equal(limits.maxBulk, 25)

    const lockedAdmin = {
      username: 'a1',
      role: 'admin',
      permissions: { allow_trial_keys: false, max_devices_override: 1 }
    }
    const adminLimits = resolveUserLimits(lockedAdmin, policy)
    assert.equal(adminLimits.canGenerateKeys, true)
    assert.equal(adminLimits.allowTrialKeys, false)
    assert.equal(adminLimits.maxDevices, 1)
  })

  test('resolveEffectivePriceMap protects per-app custom prices while preserving external kernal reseller rates', () => {
    const globalPrices = { '1 Day': 35, '30 Days': 350 }
    const appPricesMap = { 'tool x': { '1 Day': 100, '30 Days': 900 } }
    const userCustomPrices = {
      reseller1: { '1 Day': 20, '30 Days': 200 },
      'reseller1::tool x': { '1 Day': 80, '30 Days': 750 }
    }

    const ffRate = resolveEffectivePriceMap({
      globalPrices,
      appPricesMap,
      userCustomPrices,
      username: 'reseller1',
      game: 'external kernal'
    })
    assert.equal(ffRate['1 Day'], 20)

    const toolXOtherUser = resolveEffectivePriceMap({
      globalPrices,
      appPricesMap,
      userCustomPrices: { reseller2: { '1 Day': 20, '30 Days': 200 } },
      username: 'reseller2',
      game: 'Tool X'
    })
    assert.equal(toolXOtherUser['1 Day'], 100)

    const toolXCustomUser = resolveEffectivePriceMap({
      globalPrices,
      appPricesMap,
      userCustomPrices,
      username: 'reseller1',
      game: 'Tool X'
    })
    assert.equal(toolXCustomUser['1 Day'], 80)
  })

  test('Only Root Owner (debajoyti) bypasses app permissions; partner owner (ryzen) obeys debajoyti grants & overrides', () => {
    const policy = {
      allow_admin_custom_apps: true,
      allow_reseller_custom_apps: false,
      allow_admin_trial_keys: true,
      allow_reseller_trial_keys: false,
      reseller_max_devices_limit: 1,
      reseller_max_bulk_limit: 10
    }

    const rootUser = {
      username: 'debajoyti',
      role: 'owner',
      permissions: { generate_key: false, allow_primary_app: false, allow_custom_apps: false }
    }
    assert.equal(isUserAllowedForApp(rootUser, 'external kernal', policy, sampleApps), true)
    assert.equal(isUserAllowedForApp(rootUser, 'Tool X', policy, sampleApps), true)
    assert.equal(isUserAllowedForApp(rootUser, 'Offline Mod', policy, sampleApps), true)
    assert.deepEqual(resolveUserLimits(rootUser, policy), {
      canGenerateKeys: true,
      allowTrialKeys: true,
      maxDevices: 300,
      maxBulk: 50
    })

    // Default partner owner (ryzen): external kernal only until debajoyti grants custom/new apps; ₹0 cost still applies
    const ryzenDefault = {
      username: 'RYZEN',
      role: 'owner',
      permissions: { dashboard: true, generate_key: true, license_keys: true, allow_custom_apps: false }
    }
    assert.equal(isUserAllowedForApp(ryzenDefault, 'external kernal', policy, sampleApps), true)
    assert.equal(isUserAllowedForApp(ryzenDefault, 'Tool X', policy, sampleApps), false)
    assert.deepEqual(
      getPermittedAppsForUser(ryzenDefault, sampleApps, policy).map((a) => a.name),
      ['external kernal']
    )
    assert.equal(formatUserAppAccessBadge(ryzenDefault, sampleApps, policy).label, '🎮 external kernal Only')
    assert.deepEqual(resolveUserLimits(ryzenDefault, policy), {
      canGenerateKeys: true,
      allowTrialKeys: true,
      maxDevices: 300,
      maxBulk: 50
    })
    assert.equal(computeExtensionCost({ days: 7, username: 'ryzen', role: 'owner', devicesMax: 5 }), 0)

    // Root-scoped partner owner: granted Tool X, paused minting, custom device & batch caps
    const ryzenScoped = {
      username: 'ryzen',
      role: 'owner',
      permissions: {
        app_access_explicit: true,
        allow_primary_app: true,
        allow_custom_apps: false,
        allowed_apps: ['external kernal', 'Tool X'],
        generate_key: false,
        allow_trial_keys: false,
        max_devices_override: 5,
        max_bulk_override: 10
      }
    }
    assert.equal(isUserAllowedForApp(ryzenScoped, 'external kernal', policy, sampleApps), true)
    assert.equal(isUserAllowedForApp(ryzenScoped, 'Tool X', policy, sampleApps), true)
    assert.equal(isUserAllowedForApp(ryzenScoped, 'external kernal Custom', policy, sampleApps), false)
    assert.equal(isUserAllowedForApp(ryzenScoped, 'Offline Mod', policy, sampleApps), false)
    assert.deepEqual(resolveUserLimits(ryzenScoped, policy), {
      canGenerateKeys: false,
      allowTrialKeys: false,
      maxDevices: 5,
      maxBulk: 10
    })

    // Fully revoked partner owner
    const ryzenRevoked = {
      username: 'ryzen',
      role: 'owner',
      permissions: { app_access_explicit: true, allow_primary_app: false, allow_custom_apps: false, allowed_apps: [] }
    }
    assert.deepEqual(getPermittedAppsForUser(ryzenRevoked, sampleApps, policy), [])
    assert.equal(formatUserAppAccessBadge(ryzenRevoked, sampleApps, policy).label, '🚫 No Apps')
  })
})

describe('Dynamic Island Toast Tone Inference', () => {
  test('Classifies purge and moderation success messages as success instead of Action Failed', () => {
    assert.equal(inferIslandTone('🧹 Purged 14 EXPIRED keys!'), 'success')
    assert.equal(inferIslandTone('🧹 Purged 3 expired keys (@reseller1).'), 'success')
    assert.equal(inferIslandTone('🗑️ Key RYMON-FF-1234-5678 deleted.'), 'success')
    assert.equal(inferIslandTone('RYMON-FF-1234-5678 has been BANNED.'), 'success')
    assert.equal(inferIslandTone('RYMON-FF-1234-5678 has been UNBANNED.'), 'success')
    assert.equal(inferIslandTone('✓ Saved dedicated rates for "external kernal"!'), 'success')
  })

  test('Keeps empty-result notices informational and genuine failures danger/warning', () => {
    assert.equal(inferIslandTone('No EXPIRED keys found to delete.'), 'info')
    assert.equal(inferIslandTone('❌ Failed to purge expired keys.'), 'danger')
    assert.equal(inferIslandTone('Session expired — please sign in again.'), 'danger')
    assert.equal(inferIslandTone('⚠️ Daily limit reached'), 'warning')
    assert.equal(inferIslandTone('🔒 Permission Denied: Only Root Owner (@debajoyti) can edit.'), 'warning')
  })
})

describe('Creator Account Lifecycle & Cascading Key Blocking', () => {
  const now = Date.UTC(2026, 11, 16, 15, 0, 0)
  const freshHb = new Date(now - 20000).toISOString()
  const futureExp = new Date(now + 86400000).toISOString()
  const pastExp = new Date(now - 3600000).toISOString()

  const accountsMap = new Map([
    ['debajoyti', { username: 'debajoyti', role: 'owner', status: 'ACTIVE', expires_at: pastExp }],
    ['ryzen', { username: 'RYZEN', role: 'owner', status: 'BANNED', expires_at: futureExp }],
    ['admin_active', { username: 'admin_active', role: 'admin', status: 'ACTIVE', expires_at: futureExp }],
    ['admin_expired', { username: 'admin_expired', role: 'admin', status: 'ACTIVE', expires_at: pastExp }],
    ['reseller_banned', { username: 'reseller_banned', role: 'reseller', status: 'BANNED', expires_at: futureExp }],
    ['reseller_expired', { username: 'reseller_expired', role: 'reseller', status: 'ACTIVE', expires_at: pastExp }],
    ['reseller_ok', { username: 'reseller_ok', role: 'reseller', status: 'ACTIVE', expires_at: futureExp }],
  ])

  test('Blocks deleted, banned, and expired seller/admin accounts identically to PostgreSQL fn_rymon_creator_block_reason', () => {
    assert.equal(getCreatorAccountBlockReason('debajoyti', accountsMap, { checkDeleted: true, nowMs: now }), null)
    assert.equal(getCreatorAccountBlockReason('system', accountsMap, { checkDeleted: true, nowMs: now }), null)
    assert.equal(getCreatorAccountBlockReason('rymon', accountsMap, { checkDeleted: true, nowMs: now }), null)
    assert.equal(getCreatorAccountBlockReason('admin_active', accountsMap, { checkDeleted: true, nowMs: now }), null)
    assert.equal(getCreatorAccountBlockReason('reseller_ok', accountsMap, { checkDeleted: true, nowMs: now }), null)

    // Deleted creator missing from loaded staff directory
    assert.equal(getCreatorAccountBlockReason('deleted_user', accountsMap, { checkDeleted: true, nowMs: now }), 'deleted')
    // When full directory isn't loaded (checkDeleted=false), missing key isn't misclassified as deleted
    assert.equal(getCreatorAccountBlockReason('deleted_user', accountsMap, { checkDeleted: false, nowMs: now }), null)

    // Banned accounts (reseller OR non-root owner) -> banned
    assert.equal(getCreatorAccountBlockReason('reseller_banned', accountsMap, { checkDeleted: true, nowMs: now }), 'banned')
    assert.equal(getCreatorAccountBlockReason('ryzen', accountsMap, { checkDeleted: true, nowMs: now }), 'banned')

    // Expired BOTH admin & reseller accounts -> expired when autoPauseOnExpiry is true
    assert.equal(getCreatorAccountBlockReason('admin_expired', accountsMap, { autoPauseOnExpiry: true, nowMs: now }), 'expired')
    assert.equal(getCreatorAccountBlockReason('reseller_expired', accountsMap, { autoPauseOnExpiry: true, nowMs: now }), 'expired')
    assert.equal(getCreatorAccountBlockReason('reseller_expired', accountsMap, { autoPauseOnExpiry: false, nowMs: now }), null)
  })

  test('isLicenseKeyActivelyPlaying suppresses keys whose creator is deleted, banned, or expired', () => {
    const baseActiveKey = {
      status: 'ACTIVE',
      is_paused: false,
      device_hwid: 'HWID-XYZ',
      last_heartbeat: freshHb,
      expires_at: futureExp,
    }

    assert.equal(
      isLicenseKeyActivelyPlaying({ ...baseActiveKey, creator_username: 'reseller_ok' }, now, accountsMap, { checkDeleted: true }),
      true
    )
    assert.equal(
      isLicenseKeyActivelyPlaying({ ...baseActiveKey, creator_username: 'deleted_seller' }, now, accountsMap, { checkDeleted: true }),
      false
    )
    assert.equal(
      isLicenseKeyActivelyPlaying({ ...baseActiveKey, creator_username: 'reseller_banned' }, now, accountsMap, { checkDeleted: true }),
      false
    )
    assert.equal(
      isLicenseKeyActivelyPlaying({ ...baseActiveKey, creator_username: 'admin_expired' }, now, accountsMap, { checkDeleted: true, autoPauseOnExpiry: true }),
      false
    )
    assert.equal(
      isLicenseKeyActivelyPlaying({ ...baseActiveKey, creator_username: 'reseller_expired' }, now, accountsMap, { checkDeleted: true, autoPauseOnExpiry: true }),
      false
    )
  })
})

describe('Strict v1.0.0+ Per-App Version Isolation (external kernal & Custom Apps)', () => {
  test('Bumping external kernal or custom app to 1.1.1 in strict mode enforces exact lower-version rejection per app', () => {
    const ffStrict = resolveEffectiveAppVersionPolicy(
      { id: 'external_kernal_qr5v', name: 'external kernal', version: '1.1.1', min_version: '1.1.1', version_mode: 'strict', force_update: true },
      { apk_force_update: true, apk_latest_version: '1.1.1', apk_min_version: '1.1.1' }
    )
    const customAppStrict = resolveEffectiveAppVersionPolicy(
      { id: 'tool_x', name: 'Tool X', version: '1.0.0', min_version: '1.0.0', version_mode: 'strict', force_update: true },
      { apk_force_update: true, apk_latest_version: '1.1.1', apk_min_version: '1.1.1' }
    )

    assert.equal(ffStrict.versionMode, 'strict')
    assert.equal(ffStrict.enforcedVersion, '1.1.1')
    assert.equal(compareSemVer('1.0.0', ffStrict.enforcedVersion) < 0, true)
    assert.equal(compareSemVer('1.0', ffStrict.enforcedVersion) < 0, true)
    assert.equal(compareSemVer('1.1.1', ffStrict.enforcedVersion) >= 0, true)

    assert.equal(customAppStrict.version, '1.0.0')
    assert.equal(customAppStrict.versionMode, 'strict')
    assert.equal(customAppStrict.enforcedVersion, '1.0.0')
    assert.equal(compareSemVer('1.0.0', customAppStrict.enforcedVersion) >= 0, true)
    assert.equal(compareSemVer('0.9.0', customAppStrict.enforcedVersion) < 0, true)

    assert.equal(computeOlderSemVerSample('1.1.1'), '1.1.0')
    assert.equal(computeOlderSemVerSample('1.0.0'), '0.9.0')
    assert.equal(computeOlderSemVerSample('0.5.0'), '0.4.9')
    assert.equal(computeOlderSemVerSample('0.0.1'), '0.0.0')
    assert.equal(computeOlderSemVerSample('0.0.0'), '0.0.0-0')
    assert.equal(compareSemVer('0.0.0-0', '0.0.0') < 0, true)
    assert.equal(computeOlderSemVerSample('0.0.0-alpha'), '0.0.0-0')
    assert.equal(computeOlderSemVerSample('0.0.0-0'), null)
    const bigLower = computeOlderSemVerSample('9007199254740992.0.0')
    assert.equal(bigLower, '9007199254740991.9.0')
    assert.equal(compareSemVer(bigLower, '9007199254740992.0.0') < 0, true)
  })
})

// 13. RYMON Smart AI Assistant Intent & Role Isolation
describe('RYMON Smart AI Assistant Intent & Role Guard', () => {
  const now = Date.parse('2026-12-17T12:00:00Z')
  const sampleInput = {
    actorUsername: 'debajoyti',
    actorRole: 'owner',
    walletBalance: 0,
    nowMs: now,
    apps: [
      { id: 'external_kernal_qr5v', name: 'external kernal', status: 'ACTIVE', version: '1.0.4', version_mode: 'strict' },
      { id: 'mod_vip', name: 'Private Mod', status: 'ACTIVE', version: '1.1.0', version_mode: 'optional' },
    ],
    accounts: [
      { username: 'vivek', role: 'reseller', status: 'ACTIVE', balance: 450, expires_at: '2026-12-18T12:00:00Z' },
      { username: 'rahul', role: 'reseller', status: 'ACTIVE', balance: 900, expires_at: '2026-12-30T12:00:00Z' },
    ],
    keys: [
      {
        license_key: 'RYM-PLAY-0001',
        game: 'external kernal',
        status: 'ACTIVE',
        device_hwid: 'HWID-PLAY-1',
        last_heartbeat: '2026-12-17T11:59:10Z',
        expires_at: '2026-12-20T12:00:00Z',
        creator_username: 'vivek',
        plan_duration: '7 Days',
        devices_max: 1,
      },
      {
        license_key: 'RYM-WAIT-0002',
        game: 'external kernal',
        status: 'WAITING',
        expires_at: null,
        creator_username: 'vivek',
        plan_duration: '1 Day',
        devices_max: 1,
      },
      {
        license_key: 'RYM-EXP-0003',
        game: 'Private Mod',
        status: 'ACTIVE',
        expires_at: '2026-12-15T12:00:00Z',
        creator_username: 'rahul',
        plan_duration: '1 Day',
        devices_max: 1,
      },
    ],
  }

  test('buildCompactAiContext accurately summarizes telemetry and expiring resellers', () => {
    const ctx = buildCompactAiContext(sampleInput)
    assert.equal(ctx.isRootOwner, true)
    assert.equal(ctx.stats.totalKeys, 3)
    assert.equal(ctx.stats.playingNow, 1)
    assert.equal(ctx.stats.activeKeys, 1)
    assert.equal(ctx.stats.waitingKeys, 1)
    assert.equal(ctx.stats.expiredKeys, 1)
    assert.equal(ctx.expiringUsersSoon.length, 1)
    assert.equal(ctx.expiringUsersSoon[0].username, 'vivek')
  })

  test('parseLocalAiIntent answers live analytics and Hinglish balance queries without mutating', () => {
    const ctx = buildCompactAiContext(sampleInput)
    const playingRes = parseLocalAiIntent('How many keys are playing right now?', ctx)
    assert.match(playingRes.reply, /1.*playing/i)
    assert.equal(playingRes.proposal?.action, 'reply_only')
    assert.equal(playingRes.proposal?.requiresConfirm, false)

    const resellerCtx = buildCompactAiContext({ ...sampleInput, actorUsername: 'vivek', actorRole: 'reseller', walletBalance: 450 })
    const balRes = parseLocalAiIntent('kitna balance bacha hai', resellerCtx)
    assert.match(balRes.reply, /450/)
    assert.equal(balRes.proposal?.requiresConfirm, false)
  })

  test('parseLocalAiIntent extracts mint, bulk extend, purge, and version bump intents cleanly', () => {
    const ctx = buildCompactAiContext(sampleInput)

    const mintRes = parseLocalAiIntent('Mint 5 external kernal 7 day keys 2 devices prefix VIP', ctx)
    assert.equal(mintRes.proposal?.action, 'mint_keys')
    assert.equal(mintRes.proposal?.requiresConfirm, true)
    assert.equal(mintRes.proposal?.params.game, 'external kernal')
    assert.equal(mintRes.proposal?.params.quantity, 5)
    assert.equal(mintRes.proposal?.params.duration, '7 Days')
    assert.equal(mintRes.proposal?.params.devicesMax, 2)
    assert.equal(mintRes.proposal?.params.prefix, 'VIP')

    const extRes = parseLocalAiIntent('Extend @vivek keys by 3 days', ctx)
    assert.equal(extRes.proposal?.action, 'extend_bulk')
    assert.equal(extRes.proposal?.params.creatorUsername, 'vivek')
    assert.equal(extRes.proposal?.params.days, 3)

    const verRes = parseLocalAiIntent('Update external kernal version to 1.0.5 strict', ctx)
    assert.equal(verRes.proposal?.action, 'update_app_version')
    assert.equal(verRes.proposal?.params.appName, 'external kernal')
    assert.equal(verRes.proposal?.params.version, '1.0.5')
    assert.equal(verRes.proposal?.params.versionMode, 'strict')
    assert.equal(verRes.proposal?.deniedReason, undefined)

    const purgeRes = parseLocalAiIntent('Purge expired keys', ctx)
    assert.equal(purgeRes.proposal?.action, 'purge_keys')
    assert.equal(purgeRes.proposal?.params.purgeMode, 'EXPIRED')
  })

  test('role isolation blocks resellers from owner-only actions in local and edge responses', () => {
    const resellerCtx = buildCompactAiContext({
      ...sampleInput,
      actorUsername: 'vivek',
      actorRole: 'reseller',
      walletBalance: 450,
    })

    const verBlocked = parseLocalAiIntent('Update external kernal version to 2.0.0 strict', resellerCtx)
    assert.equal(verBlocked.proposal?.requiresConfirm, false)
    assert.match(String(verBlocked.proposal?.deniedReason || ''), /Root Owner/i)

    const topupBlocked = parseLocalAiIntent('Add 500 balance to rahul', resellerCtx)
    assert.equal(topupBlocked.proposal?.requiresConfirm, false)
    assert.match(String(topupBlocked.proposal?.deniedReason || ''), /Owner or Admin/i)

    const edgeAttempt = normalizeEdgeAiResponse(
      {
        reply: 'Attempting full wipe',
        provider: 'gemini',
        model: 'gemini-4-hydrogen',
        proposal: {
          action: 'purge_keys',
          title: 'Wipe All',
          summary: 'Delete all active keys',
          riskLevel: 'high',
          params: { purgeMode: 'ALL' },
        },
      },
      resellerCtx
    )
    assert.equal(edgeAttempt.proposal?.requiresConfirm, false)
    assert.match(String(edgeAttempt.proposal?.deniedReason || ''), /Owner or Admin/i)

    const directBlocked = enforceRolePolicyOnProposal(
      {
        id: 'test-1',
        action: 'update_app_status',
        title: 'Maintenance',
        summary: 'Maintenance mode',
        riskLevel: 'high',
        requiresConfirm: true,
        params: { appName: 'external kernal', appStatus: 'MAINTENANCE' },
      },
      resellerCtx
    )
    assert.ok(directBlocked?.deniedReason)
    assert.equal(directBlocked?.requiresConfirm, false)
  })
})

