import {
  DEFAULT_KEY_PRICES,
  compareSemVer,
  findRegisteredAppEntry,
  isCanonicalFreeFireApp,
  isComparableSemVer,
  isLicenseEffectivelyExpired,
  isLicenseEffectivelyPaused,
  isLicenseKeyActivelyPlaying,
  type KeyAuthVersionMode,
} from './rymonKeyMath.ts'

export const RYMON_AI_GATEWAY_URL = 'https://greenvest.shop/connect?mode=ai'

export type AiRole = 'owner' | 'admin' | 'reseller' | 'streamer'
export type AiProviderSource = 'gemini' | 'cloudflare-ai' | 'local-engine'

export type AiDashboardTab =
  | 'overview'
  | 'keys'
  | 'generate'
  | 'extend'
  | 'referrals'
  | 'users'
  | 'add-balance'
  | 'advance'
  | 'apps'
  | 'connect-api'
  | 'delete'

export type AiActionType =
  | 'reply_only'
  | 'navigate_tab'
  | 'mint_keys'
  | 'extend_key'
  | 'extend_bulk'
  | 'bonus_key'
  | 'bonus_bulk'
  | 'pause_toggle_key'
  | 'pause_toggle_bulk'
  | 'reset_hwid_key'
  | 'reset_hwid_bulk'
  | 'ban_toggle_key'
  | 'ban_toggle_user'
  | 'purge_keys'
  | 'topup_balance'
  | 'update_app_version'
  | 'update_app_status'

export interface AiAppSnapshot {
  id: string
  name: string
  status: string
  version: string
  minVersion?: string
  versionMode?: KeyAuthVersionMode
}

export interface AiAccountSnapshot {
  username: string
  role: string
  status: string
  balance: number
  expiresAt?: string | null
  uplink?: string
}

export interface AiLicenseSnapshot {
  licenseKey: string
  game: string
  status: string
  creator: string
  planDuration: string
  devicesMax: number
  playing: boolean
  isPaused: boolean
  isExpired: boolean
  expiresAt?: string | null
}

export interface AiContextSummary {
  nowIso: string
  actorUsername: string
  actorRole: AiRole
  isRootOwner: boolean
  walletBalance: number
  stats: {
    totalKeys: number
    playingNow: number
    activeKeys: number
    waitingKeys: number
    pausedKeys: number
    expiredKeys: number
    bannedKeys: number
  }
  apps: AiAppSnapshot[]
  accounts: AiAccountSnapshot[]
  expiringUsersSoon: Array<{ username: string; role: string; expiresAt: string; hoursLeft: number }>
  sampleKeys: AiLicenseSnapshot[]
  prices: Record<string, number>
}

export interface AiActionProposal {
  id: string
  action: AiActionType
  title: string
  summary: string
  riskLevel: 'safe' | 'moderate' | 'high'
  requiresConfirm: boolean
  params: Record<string, string | number | boolean | undefined>
  deniedReason?: string
}

export interface AiAssistantResponse {
  reply: string
  provider: AiProviderSource
  model: string
  proposal: AiActionProposal | null
  note?: string
}

export interface AiChatHistoryTurn {
  role: 'user' | 'assistant'
  text: string
}

export interface BuildAiContextInput {
  actorUsername: string
  actorRole: AiRole
  walletBalance: number
  autoPauseOnExpiry?: boolean
  keys: Array<{
    license_key: string
    game?: string
    status?: string
    is_paused?: boolean
    paused_at?: string | null
    expires_at?: string | null
    device_hwid?: string | null
    last_heartbeat?: string | null
    creator_username?: string
    plan_duration?: string
    devices_max?: number
  }>
  accounts: Array<{
    username: string
    role?: string
    status?: string
    balance?: number
    expires_at?: string | null
    uplink?: string
  }>
  apps: Array<{
    id?: string
    name: string
    status?: string
    version?: string
    min_version?: string
    version_mode?: KeyAuthVersionMode
  }>
  prices?: Record<string, number>
  nowMs?: number
}

const VALID_DURATIONS = ['2 Hours', '1 Day', '3 Days', '7 Days', '15 Days', '30 Days'] as const
const VALID_TABS = new Set<AiDashboardTab>([
  'overview',
  'keys',
  'generate',
  'extend',
  'referrals',
  'users',
  'add-balance',
  'advance',
  'apps',
  'connect-api',
  'delete',
])

const VALID_ACTIONS = new Set<AiActionType>([
  'reply_only',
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
  'update_app_status',
])

function createProposalId(): string {
  return `ai_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
}

export function normalizeRole(raw?: string): AiRole {
  const lower = String(raw || '').trim().toLowerCase()
  if (lower === 'owner' || lower === 'admin' || lower === 'reseller') return lower
  return 'streamer'
}

export function normalizeDurationLabel(raw?: string): string {
  const clean = String(raw || '').trim().toLowerCase()
  if (!clean) return '1 Day'
  if (/2\s*(h|hr|hrs|hour|hours|ghant[ae]?)/.test(clean)) return '2 Hours'
  if (/30\s*(d|day|days|din)|1\s*month|month/.test(clean)) return '30 Days'
  if (/15\s*(d|day|days|din)|half\s*month/.test(clean)) return '15 Days'
  if (/7\s*(d|day|days|din)|1\s*week|week/.test(clean)) return '7 Days'
  if (/3\s*(d|day|days|din)/.test(clean)) return '3 Days'
  if (/1\s*(d|day|days|din)|24\s*h|one\s*day/.test(clean)) return '1 Day'
  const direct = VALID_DURATIONS.find((d) => d.toLowerCase() === clean)
  return direct || '1 Day'
}

export function resolveMatchedAppName(rawHint: string | undefined, apps: AiAppSnapshot[]): string {
  const clean = String(rawHint || '').trim()
  if (!clean) {
    return apps[0]?.name || 'Free Fire MAX'
  }
  const lower = clean.toLowerCase()
  const aliases = ['ff max', 'ffmax', 'free fire max', 'freefire max', 'ff', 'freefire']
  if (aliases.some((alias) => lower === alias || lower.includes(alias))) {
    const ffApp = apps.find((a) => isCanonicalFreeFireApp(a.name) || isCanonicalFreeFireApp(a.id))
    return ffApp?.name || 'Free Fire MAX'
  }
  const exact = findRegisteredAppEntry(apps, clean)
  if (exact) return exact.name
  const fuzzy = apps.find(
    (a) => a.name.toLowerCase().includes(lower) || a.id.toLowerCase().includes(lower)
  )
  return fuzzy?.name || apps[0]?.name || 'Free Fire MAX'
}

/** Build a strictly sanitized, credential-free snapshot for AI prompts & local insights. */
export function buildCompactAiContext(input: BuildAiContextInput): AiContextSummary {
  const nowMs = input.nowMs ?? Date.now()
  const actorLower = String(input.actorUsername || '').trim().toLowerCase()
  const actorRole = normalizeRole(input.actorRole)

  let playingNow = 0
  let activeKeys = 0
  let waitingKeys = 0
  let pausedKeys = 0
  let expiredKeys = 0
  let bannedKeys = 0

  const sampleKeys: AiLicenseSnapshot[] = []
  const accountsByLowerName = new Map(
    input.accounts
      .filter((a) => Boolean(a?.username))
      .map((a) => [String(a.username).trim().toLowerCase(), a])
  )
  const checkCreatorOpts = {
    checkDeleted: (actorRole === 'owner' || actorRole === 'admin') && input.accounts.length > 0,
    autoPauseOnExpiry: input.autoPauseOnExpiry !== false,
  }

  for (const k of input.keys) {
    const statusUpper = String(k.status || 'WAITING').trim().toUpperCase()
    const isPaused = isLicenseEffectivelyPaused(k)
    const isExpired = isLicenseEffectivelyExpired(k, nowMs)
    const playing = isLicenseKeyActivelyPlaying(k, nowMs, accountsByLowerName, checkCreatorOpts)

    if (playing) playingNow += 1
    if (statusUpper === 'BANNED') bannedKeys += 1
    else if (isPaused) pausedKeys += 1
    else if (isExpired) expiredKeys += 1
    else if (statusUpper === 'ACTIVE' && Boolean(k.expires_at)) activeKeys += 1
    else waitingKeys += 1

    if (sampleKeys.length < 25) {
      sampleKeys.push({
        licenseKey: String(k.license_key || '').trim().toUpperCase(),
        game: String(k.game || 'Free Fire MAX'),
        status: statusUpper,
        creator: String(k.creator_username || ''),
        planDuration: String(k.plan_duration || '1 Day'),
        devicesMax: Math.max(1, Number(k.devices_max || 1)),
        playing,
        isPaused,
        isExpired,
        expiresAt: k.expires_at || null,
      })
    }
  }

  const accounts: AiAccountSnapshot[] = input.accounts.slice(0, 40).map((a) => ({
    username: String(a.username || ''),
    role: String(a.role || 'reseller'),
    status: String(a.status || 'ACTIVE'),
    balance: Number(a.balance || 0),
    expiresAt: a.expires_at || null,
    uplink: a.uplink ? String(a.uplink) : undefined,
  }))

  const expiringUsersSoon: AiContextSummary['expiringUsersSoon'] = []
  for (const a of accounts) {
    if (!a.expiresAt) continue
    const expMs = new Date(a.expiresAt).getTime()
    if (!Number.isFinite(expMs)) continue
    const hoursLeft = Math.round(((expMs - nowMs) / 3600000) * 10) / 10
    if (hoursLeft <= 72) {
      expiringUsersSoon.push({
        username: a.username,
        role: a.role,
        expiresAt: a.expiresAt,
        hoursLeft,
      })
    }
  }

  const apps: AiAppSnapshot[] = input.apps.slice(0, 20).map((a) => ({
    id: String(a.id || ''),
    name: String(a.name || ''),
    status: String(a.status || 'ACTIVE').toUpperCase(),
    version: String(a.version || '1.0.0'),
    minVersion: a.min_version ? String(a.min_version) : undefined,
    versionMode: a.version_mode,
  }))

  return {
    nowIso: new Date(nowMs).toISOString(),
    actorUsername: String(input.actorUsername || ''),
    actorRole,
    isRootOwner: actorLower === 'debajoyti',
    walletBalance: Number(input.walletBalance || 0),
    stats: {
      totalKeys: input.keys.length,
      playingNow,
      activeKeys,
      waitingKeys,
      pausedKeys,
      expiredKeys,
      bannedKeys,
    },
    apps,
    accounts,
    expiringUsersSoon,
    sampleKeys,
    prices: input.prices ? { ...input.prices } : { ...DEFAULT_KEY_PRICES },
  }
}

/** Enforce RBAC and hierarchy boundaries before showing or running any AI action card. */
export function enforceRolePolicyOnProposal(
  proposal: AiActionProposal | null,
  ctx: AiContextSummary
): AiActionProposal | null {
  if (!proposal) return null

  const role = ctx.actorRole
  const isOwnerOrAdmin = role === 'owner' || role === 'admin'
  const action = proposal.action

  if (role === 'streamer') {
    return {
      ...proposal,
      requiresConfirm: false,
      deniedReason: 'Streamers do not have dashboard command access.',
    }
  }

  if ((action === 'update_app_version' || action === 'update_app_status') && !ctx.isRootOwner) {
    return {
      ...proposal,
      requiresConfirm: false,
      deniedReason: 'Permission Denied: Only Root Owner @debajoyti can modify KeyAuth app versions or maintenance mode.',
    }
  }

  if (action === 'navigate_tab') {
    const tab = String(proposal.params.tab || 'overview') as AiDashboardTab
    if (tab === 'apps' && !ctx.isRootOwner) {
      return {
        ...proposal,
        requiresConfirm: false,
        deniedReason: 'Permission Denied: Only Root Owner @debajoyti can access App Manager.',
      }
    }
    if ((tab === 'users' || tab === 'add-balance' || tab === 'referrals' || tab === 'connect-api') && !isOwnerOrAdmin) {
      return {
        ...proposal,
        requiresConfirm: false,
        deniedReason: 'Permission Denied: This section is restricted to Owner & Admin roles.',
      }
    }
  }

  if ((action === 'topup_balance' || action === 'ban_toggle_user') && !isOwnerOrAdmin) {
    return {
      ...proposal,
      requiresConfirm: false,
      deniedReason: 'Permission Denied: Only Owner or Admin can manage user balances or account bans.',
    }
  }

  if (action === 'topup_balance') {
    const target = String(proposal.params.targetUsername || '').trim().toLowerCase()
    if (target === 'debajoyti') {
      return {
        ...proposal,
        requiresConfirm: false,
        deniedReason: 'Root Owner @debajoyti has unlimited balance and cannot be modified.',
      }
    }
  }

  if (action === 'ban_toggle_user') {
    const target = String(proposal.params.targetUsername || '').trim().toLowerCase()
    if (target === 'debajoyti' || target === ctx.actorUsername.toLowerCase()) {
      return {
        ...proposal,
        requiresConfirm: false,
        deniedReason: 'Protected: You cannot ban yourself or the Root Owner.',
      }
    }
  }

  if (action === 'purge_keys') {
    const purgeMode = String(proposal.params.purgeMode || 'EXPIRED').toUpperCase()
    if (purgeMode === 'ALL' && !isOwnerOrAdmin) {
      return {
        ...proposal,
        requiresConfirm: false,
        deniedReason: 'Permission Denied: Full active key wipe requires Owner or Admin access. You can purge EXPIRED or UNUSED keys.',
      }
    }
  }

  if (action === 'extend_bulk' || action === 'bonus_bulk' || action === 'pause_toggle_bulk' || action === 'reset_hwid_bulk') {
    const creator = String(proposal.params.creatorUsername || '').trim()
    if (!isOwnerOrAdmin && creator && creator.toLowerCase() !== ctx.actorUsername.toLowerCase()) {
      return {
        ...proposal,
        requiresConfirm: false,
        deniedReason: 'Permission Denied: Resellers can only bulk-manage their own keys.',
      }
    }
  }

  return proposal
}

function findMentionedUsername(lowerPrompt: string, ctx: AiContextSummary): string | undefined {
  const atMatch = lowerPrompt.match(/@([a-z0-9._-]{2,32})/i)
  if (atMatch?.[1]) {
    const known = ctx.accounts.find((a) => a.username.toLowerCase() === atMatch[1].toLowerCase())
    if (known) return known.username
    return atMatch[1]
  }
  const sorted = [...ctx.accounts].sort((a, b) => b.username.length - a.username.length)
  for (const acc of sorted) {
    const uname = acc.username.toLowerCase()
    if (!uname) continue
    const escaped = uname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(`(?:^|\\s)${escaped}(?=$|\\s|['’]|'s|\\b)`, 'i')
    if (re.test(lowerPrompt)) {
      return acc.username
    }
  }
  return undefined
}

function extractLicenseKeyFromText(prompt: string): string | undefined {
  const match = prompt.match(/\b([A-Z0-9]{2,8}(?:-[A-Z0-9]{2,8}){1,5})\b/i)
  return match?.[1] ? match[1].toUpperCase() : undefined
}

function extractLastNumber(text: string, fallback: number): number {
  const m = text.match(/(\d+(?:\.\d+)?)/g)
  if (!m || m.length === 0) return fallback
  const n = Number(m[0])
  return Number.isFinite(n) ? n : fallback
}

/** Generate instant live analytics replies in English/Hinglish without network calls. */
export function answerLocalQuery(prompt: string, ctx: AiContextSummary): string | null {
  const lower = prompt.toLowerCase().trim()

  if (/\b(playing|online|live|active devices|khel|chal rahi|kitne online)\b/.test(lower)) {
    const playingList = ctx.sampleKeys.filter((k) => k.playing).slice(0, 6)
    const detail = playingList.length
      ? ` Live sample: ${playingList.map((k) => `${k.licenseKey} (${k.game})`).join(', ')}.`
      : ''
    return `Currently **${ctx.stats.playingNow}** keys are actively playing out of **${ctx.stats.activeKeys}** active and **${ctx.stats.totalKeys}** total keys.${detail}`
  }

  if (/\b(unused|waiting|stock|bina use|khali)\b/.test(lower) && !/\b(purge|delete|remove|wipe|hatao|saaf)\b/.test(lower)) {
    const unused = ctx.sampleKeys.filter((k) => k.status === 'WAITING').slice(0, 5)
    const preview = unused.length ? ` Recent unused: ${unused.map((k) => k.licenseKey).join(', ')}.` : ''
    return `You have **${ctx.stats.waitingKeys}** unused (WAITING) keys ready to activate.${preview}`
  }

  if (/\b(balance|wallet|paisa|rupay|kitna bacha|credits)\b/.test(lower) && !/\b(add|topup|top-up|set|send|bhejo|de do)\b/.test(lower)) {
    return ctx.isRootOwner
      ? `Your Root Owner (@${ctx.actorUsername}) wallet has **unlimited credits**, alongside **${ctx.stats.totalKeys}** total keys (${ctx.stats.playingNow} playing).`
      : `Wallet balance for **@${ctx.actorUsername}** is **₹${ctx.walletBalance.toLocaleString('en-IN')}** across **${ctx.stats.totalKeys}** scoped keys.`
  }

  if (/\b(expir|khatam|soon|renew)\b/.test(lower) && /\b(user|reseller|admin|account|seller|kiska)\b/.test(lower)) {
    if (ctx.expiringUsersSoon.length === 0) {
      return 'All reseller/admin accounts are healthy — none are expiring within the next 72 hours.'
    }
    const items = ctx.expiringUsersSoon.slice(0, 5).map((u) => {
      const label = u.hoursLeft <= 0 ? 'EXPIRED' : `${u.hoursLeft}h left`
      return `@${u.username} (${label})`
    })
    return `Accounts needing renewal soon (${ctx.expiringUsersSoon.length}): ${items.join(', ')}.`
  }

  if (/\b(app|apps|version|strict|minimum|optional|maintenance)\b/.test(lower) && /\b(what|which|show|list|status|kaun|kya|batao|check)\b/.test(lower)) {
    if (ctx.apps.length === 0) return 'No registered KeyAuth apps loaded yet.'
    const lines = ctx.apps.map(
      (a) => `• **${a.name}**: v${a.version} (${a.versionMode || 'optional'}, status: ${a.status})`
    )
    return `Registered KeyAuth Connect apps:\n${lines.join('\n')}`
  }

  if (/\b(price|prices|rate|rates|cost|kitne ka)\b/.test(lower)) {
    const summary = Object.entries(ctx.prices)
      .map(([dur, price]) => `${dur}: ₹${price}`)
      .join(' · ')
    return `Your current rate card: ${summary}.`
  }

  if (/\b(status|summary|overview|stats|report|hisab|batao)\b/.test(lower)) {
    return (
      `Live RYMON Telemetry:\n` +
      `• Playing Now: **${ctx.stats.playingNow}** | Active: **${ctx.stats.activeKeys}**\n` +
      `• Unused (Waiting): **${ctx.stats.waitingKeys}** | Paused: **${ctx.stats.pausedKeys}**\n` +
      `• Expired: **${ctx.stats.expiredKeys}** | Banned: **${ctx.stats.bannedKeys}** | Total: **${ctx.stats.totalKeys}**`
    )
  }

  return null
}

/** Deterministic offline English + Hinglish intent parser for instant $0 fallback & testing. */
export function parseLocalAiIntent(prompt: string, ctx: AiContextSummary): AiAssistantResponse {
  const raw = prompt.trim()
  const lower = raw.toLowerCase()

  if (!raw) {
    return {
      reply: 'Type or speak a command like "Mint 5 FF MAX 7 day keys" or "How many keys are playing?"',
      provider: 'local-engine',
      model: 'rymon-intent-v1',
      proposal: null,
    }
  }

  // 1. Direct query / analytics first when not requesting a mutation
  const looksLikeMutation = /\b(mint|generate|create|banao|extend|badhao|bonus|pause|stop|rok|resume|start|chalu|reset|unbind|ban|unban|block|purge|delete|wipe|remove|hatao|saaf|add balance|topup|top-up|set balance|bhejo|update|bump|version|maintenance|activate|open|go to|show tab)\b/.test(
    lower
  )
  if (!looksLikeMutation) {
    const answer = answerLocalQuery(raw, ctx)
    if (answer) {
      return {
        reply: answer,
        provider: 'local-engine',
        model: 'rymon-intent-v1',
        proposal: {
          id: createProposalId(),
          action: 'reply_only',
          title: 'Live Telemetry Answer',
          summary: answer,
          riskLevel: 'safe',
          requiresConfirm: false,
          params: {},
        },
      }
    }
  }

  const targetKey = extractLicenseKeyFromText(raw)
  const targetUser = findMentionedUsername(lower, ctx)

  // 2. App Version update (e.g. "update ff max version to 1.2.0 strict" / "bump version 1.0.5 minimum 1.0.2")
  if (/\b(version|semver)\b/.test(lower) && /\b(update|bump|set|change|karo|strict|minimum|optional)\b/.test(lower)) {
    const versionsFound = raw.match(/\bv?\d+\.\d+(?:\.\d+)?(?:-[a-z0-9.]+)?/gi) || []
    const cleanVersions = versionsFound
      .map((v) => v.replace(/^v/i, ''))
      .filter((v) => isComparableSemVer(v))
    const newVersion = cleanVersions[0]
    if (newVersion) {
      const appName = resolveMatchedAppName(raw, ctx.apps)
      let versionMode: KeyAuthVersionMode = 'strict'
      if (/\boptional\b/.test(lower)) versionMode = 'optional'
      else if (/\bminimum\b/.test(lower)) versionMode = 'minimum'
      else if (/\bstrict\b/.test(lower)) versionMode = 'strict'

      const minVersion =
        versionMode === 'minimum' && cleanVersions[1] && compareSemVer(cleanVersions[1], newVersion) < 0
          ? cleanVersions[1]
          : undefined

      const proposal = enforceRolePolicyOnProposal(
        {
          id: createProposalId(),
          action: 'update_app_version',
          title: `Update ${appName} to v${newVersion}`,
          summary: `Push KeyAuth Connect version v${newVersion} (${versionMode.toUpperCase()})${
            minVersion ? ` with min v${minVersion}` : ''
          } for ${appName}.`,
          riskLevel: 'high',
          requiresConfirm: true,
          params: {
            appName,
            version: newVersion,
            versionMode,
            minVersion,
          },
        },
        ctx
      )
      return {
        reply: proposal?.deniedReason || `Prepared KeyAuth version update for **${appName}** → **v${newVersion}** (${versionMode}). Review and confirm below.`,
        provider: 'local-engine',
        model: 'rymon-intent-v1',
        proposal,
      }
    }
  }

  // 3. App Maintenance / Active toggle
  if (/\bmaintenance\b/.test(lower) || (/\b(activate|online|disable|enable)\b/.test(lower) && /\b(app|free fire|ff)\b/.test(lower))) {
    const appName = resolveMatchedAppName(raw, ctx.apps)
    const turnOff = /\b(off|end|stop|disable maintenance|activate|resume|online|active)\b/.test(lower)
    const appStatus: 'ACTIVE' | 'MAINTENANCE' = turnOff ? 'ACTIVE' : 'MAINTENANCE'
    const proposal = enforceRolePolicyOnProposal(
      {
        id: createProposalId(),
        action: 'update_app_status',
        title: `${appStatus === 'MAINTENANCE' ? 'Enable Maintenance' : 'Restore Active'} • ${appName}`,
        summary: `Set ${appName} server status to ${appStatus}.`,
        riskLevel: 'high',
        requiresConfirm: true,
        params: {
          appName,
          appStatus,
        },
      },
      ctx
    )
    return {
      reply: proposal?.deniedReason || `Ready to set **${appName}** to **${appStatus}**. Confirm below to apply.`,
      provider: 'local-engine',
      model: 'rymon-intent-v1',
      proposal,
    }
  }

  // 4. Balance Top-Up / Set
  if (/\b(balance|wallet|topup|top-up|credits|rupay|rs)\b/.test(lower) && /\b(add|topup|top-up|set|send|give|bhejo|de do|badhao)\b/.test(lower)) {
    const amountMatch = raw.match(/(?:₹|rs\.?|inr|\$)?\s*(\d+(?:\.\d+)?)/i)
    const amount = amountMatch?.[1] ? Math.round(Number(amountMatch[1])) : 0
    if (targetUser && amount > 0) {
      const balanceMode: 'add' | 'set' = /\bset\b/.test(lower) ? 'set' : 'add'
      const proposal = enforceRolePolicyOnProposal(
        {
          id: createProposalId(),
          action: 'topup_balance',
          title: `${balanceMode === 'set' ? 'Set Balance' : 'Add Credits'} • @${targetUser}`,
          summary: `${balanceMode === 'set' ? 'Set' : 'Credit +'}₹${amount.toLocaleString('en-IN')} ${
            balanceMode === 'set' ? 'for' : 'to'
          } @${targetUser}.`,
          riskLevel: 'high',
          requiresConfirm: true,
          params: {
            targetUsername: targetUser,
            amount,
            balanceMode,
          },
        },
        ctx
      )
      return {
        reply: proposal?.deniedReason || `Prepared wallet ${balanceMode} of **₹${amount}** for **@${targetUser}**. Confirm below.`,
        provider: 'local-engine',
        model: 'rymon-intent-v1',
        proposal,
      }
    }
  }

  // 5. Purge / Delete Keys
  if (/\b(purge|delete|wipe|remove|clean|hatao|saaf)\b/.test(lower) && /\b(key|keys|expired|unused|waiting|all)\b/.test(lower)) {
    let purgeMode: 'EXPIRED' | 'UNUSED' | 'ALL' = 'EXPIRED'
    if (/\b(unused|waiting|khali)\b/.test(lower)) purgeMode = 'UNUSED'
    else if (/\ball\b/.test(lower) && !/\bexpired\b/.test(lower)) purgeMode = 'ALL'

    const proposal = enforceRolePolicyOnProposal(
      {
        id: createProposalId(),
        action: 'purge_keys',
        title: `Purge ${purgeMode} Keys${targetUser ? ` (@${targetUser})` : ''}`,
        summary: `Permanently delete ${purgeMode} keys${targetUser ? ` owned by @${targetUser}` : ' in your scope'}.`,
        riskLevel: 'high',
        requiresConfirm: true,
        params: {
          purgeMode,
          creatorUsername: targetUser,
        },
      },
      ctx
    )
    return {
      reply: proposal?.deniedReason || `Prepared cleanup for **${purgeMode}** keys${targetUser ? ` under @${targetUser}` : ''}. Confirm to execute.`,
      provider: 'local-engine',
      model: 'rymon-intent-v1',
      proposal,
    }
  }

  // 6. Mint / Generate Keys
  if (/\b(mint|generate|create|make|banao|nikalo)\b/.test(lower) && /\b(key|keys|license|licenses)\b/.test(lower)) {
    const qtyMatch =
      lower.match(/\b(?:mint|generate|create|make|banao|nikalo)\s+(\d{1,2})\b/) ||
      lower.match(/\b(\d{1,2})\s+(?:ff|free|key|keys|1|3|7|15|30|2)\b/)
    const rawQty = qtyMatch?.[1] ? parseInt(qtyMatch[1], 10) : 1
    const quantity = Math.min(50, Math.max(1, rawQty))

    const devMatch = lower.match(/(\d{1,3})\s*(?:device|devices|dev)\b/)
    const devicesMax = devMatch?.[1] ? Math.min(100, Math.max(1, parseInt(devMatch[1], 10))) : 1

    const durationHintMatch = lower.match(/\b(?:2\s*h\w*|1\s*d\w*|3\s*d\w*|7\s*d\w*|15\s*d\w*|30\s*d\w*|1\s*week|1\s*month|24\s*h\w*)\b/i)
    const duration = normalizeDurationLabel(durationHintMatch?.[0])

    const prefixMatch = raw.match(/\bprefix\s+([a-z0-9]{1,8})\b/i)
    const prefix = prefixMatch?.[1] ? prefixMatch[1].toUpperCase() : undefined
    const game = resolveMatchedAppName(raw, ctx.apps)

    const unitPrice = ctx.prices[duration] ?? DEFAULT_KEY_PRICES[duration] ?? 35
    const estCost = ctx.isRootOwner || ctx.actorRole === 'owner' ? 0 : unitPrice * quantity * devicesMax

    const proposal = enforceRolePolicyOnProposal(
      {
        id: createProposalId(),
        action: 'mint_keys',
        title: `Mint ${quantity}× ${duration} ${game}`,
        summary: `Generate ${quantity} key(s) • ${game} • ${duration} • ${devicesMax} device(s)${
          prefix ? ` • Prefix ${prefix}` : ''
        }${estCost > 0 ? ` • Est. ₹${estCost}` : ' • ₹0 (Owner)'}.`,
        riskLevel: quantity >= 10 || estCost > 0 ? 'moderate' : 'safe',
        requiresConfirm: true,
        params: {
          game,
          duration,
          quantity,
          devicesMax,
          prefix,
          estimatedCost: estCost,
        },
      },
      ctx
    )
    return {
      reply: proposal?.deniedReason || `Ready to mint **${quantity}× ${duration}** key(s) for **${game}** (${devicesMax} device${devicesMax > 1 ? 's' : ''}). Confirm below.`,
      provider: 'local-engine',
      model: 'rymon-intent-v1',
      proposal,
    }
  }

  // 7. Bonus Hours (Single or Bulk)
  if (/\bbonus\b/.test(lower) || /\b(ghante|ghanta|hrs?|hours?)\b/.test(lower)) {
    const hrMatch = lower.match(/(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours|ghante|ghanta)\b/)
    const hours = Math.min(2160, Math.max(0.5, hrMatch?.[1] ? Number(hrMatch[1]) : extractLastNumber(lower, 2)))
    const action: AiActionType = targetKey ? 'bonus_key' : 'bonus_bulk'
    const proposal = enforceRolePolicyOnProposal(
      {
        id: createProposalId(),
        action,
        title: targetKey ? `Bonus +${hours}h • ${targetKey}` : `Bulk Bonus +${hours}h${targetUser ? ` (@${targetUser})` : ''}`,
        summary: targetKey
          ? `Add +${hours} free bonus hours to ${targetKey}.`
          : `Grant +${hours} bonus hours across active keys${targetUser ? ` created by @${targetUser}` : ' in scope'}.`,
        riskLevel: targetKey ? 'moderate' : 'high',
        requiresConfirm: true,
        params: targetKey ? { licenseKey: targetKey, hours } : { hours, creatorUsername: targetUser },
      },
      ctx
    )
    return {
      reply: proposal?.deniedReason || `Prepared **+${hours}h** bonus grant. Review & confirm below.`,
      provider: 'local-engine',
      model: 'rymon-intent-v1',
      proposal,
    }
  }

  // 8. Extend Days (Single or Bulk)
  if (/\b(extend|badhao|renew|extra)\b/.test(lower)) {
    const dayMatch = lower.match(/(\d{1,2})\s*(?:d|day|days|din)\b/)
    const days = Math.min(30, Math.max(1, dayMatch?.[1] ? parseInt(dayMatch[1], 10) : Math.round(extractLastNumber(lower, 1))))
    const action: AiActionType = targetKey ? 'extend_key' : 'extend_bulk'
    const proposal = enforceRolePolicyOnProposal(
      {
        id: createProposalId(),
        action,
        title: targetKey ? `Extend +${days}d • ${targetKey}` : `Bulk Extend +${days}d${targetUser ? ` (@${targetUser})` : ''}`,
        summary: targetKey
          ? `Extend license ${targetKey} by +${days} day(s).`
          : `Extend eligible keys${targetUser ? ` for @${targetUser}` : ''} by +${days} day(s).`,
        riskLevel: targetKey ? 'moderate' : 'high',
        requiresConfirm: true,
        params: targetKey ? { licenseKey: targetKey, days } : { days, creatorUsername: targetUser },
      },
      ctx
    )
    return {
      reply: proposal?.deniedReason || `Prepared **+${days} day(s)** extension. Confirm below to proceed.`,
      provider: 'local-engine',
      model: 'rymon-intent-v1',
      proposal,
    }
  }

  // 9. Pause / Resume (Single or Bulk)
  if (/\b(pause|freeze|rok|resume|unpause|chalu)\b/.test(lower)) {
    const targetState: 'pause' | 'resume' = /\b(resume|unpause|chalu|start)\b/.test(lower) ? 'resume' : 'pause'
    const action: AiActionType = targetKey ? 'pause_toggle_key' : 'pause_toggle_bulk'
    const proposal = enforceRolePolicyOnProposal(
      {
        id: createProposalId(),
        action,
        title: `${targetState === 'pause' ? 'Pause' : 'Resume'} ${targetKey || (targetUser ? `@${targetUser} Keys` : 'All Eligible Keys')}`,
        summary: targetKey
          ? `${targetState === 'pause' ? 'Freeze timer on' : 'Resume timer on'} ${targetKey}.`
          : `${targetState === 'pause' ? 'Pause' : 'Resume'} active/paused keys${targetUser ? ` of @${targetUser}` : ''}.`,
        riskLevel: targetKey ? 'moderate' : 'high',
        requiresConfirm: true,
        params: targetKey
          ? { licenseKey: targetKey, targetState }
          : { targetState, creatorUsername: targetUser },
      },
      ctx
    )
    return {
      reply: proposal?.deniedReason || `Ready to **${targetState}** ${targetKey || (targetUser ? `@${targetUser}'s keys` : 'eligible keys')}. Confirm below.`,
      provider: 'local-engine',
      model: 'rymon-intent-v1',
      proposal,
    }
  }

  // 10. Reset HWID (Single or Bulk)
  if (/\b(reset|unbind|hwid)\b/.test(lower)) {
    const action: AiActionType = targetKey ? 'reset_hwid_key' : 'reset_hwid_bulk'
    const proposal = enforceRolePolicyOnProposal(
      {
        id: createProposalId(),
        action,
        title: targetKey ? `Reset HWID • ${targetKey}` : `Bulk Reset HWID${targetUser ? ` (@${targetUser})` : ''}`,
        summary: targetKey
          ? `Clear bound devices on ${targetKey}.`
          : `Unbind HWID slots for active keys${targetUser ? ` under @${targetUser}` : ''}.`,
        riskLevel: targetKey ? 'moderate' : 'high',
        requiresConfirm: true,
        params: targetKey ? { licenseKey: targetKey } : { creatorUsername: targetUser },
      },
      ctx
    )
    return {
      reply: proposal?.deniedReason || `Prepared HWID reset for **${targetKey || (targetUser ? `@${targetUser}` : 'all scoped keys')}**. Confirm below.`,
      provider: 'local-engine',
      model: 'rymon-intent-v1',
      proposal,
    }
  }

  // 11. Ban / Unban Key or User
  if (/\b(ban|unban|block|unblock)\b/.test(lower)) {
    const ban = !/\b(unban|unblock)\b/.test(lower)
    if (targetKey) {
      const proposal = enforceRolePolicyOnProposal(
        {
          id: createProposalId(),
          action: 'ban_toggle_key',
          title: `${ban ? 'Ban' : 'Unban'} Key • ${targetKey}`,
          summary: `${ban ? 'Block' : 'Restore'} license key ${targetKey}.`,
          riskLevel: 'high',
          requiresConfirm: true,
          params: { licenseKey: targetKey, ban },
        },
        ctx
      )
      return {
        reply: proposal?.deniedReason || `Ready to **${ban ? 'ban' : 'unban'}** key \`${targetKey}\`. Confirm below.`,
        provider: 'local-engine',
        model: 'rymon-intent-v1',
        proposal,
      }
    }
    if (targetUser) {
      const proposal = enforceRolePolicyOnProposal(
        {
          id: createProposalId(),
          action: 'ban_toggle_user',
          title: `${ban ? 'Ban' : 'Unban'} User • @${targetUser}`,
          summary: `${ban ? 'Suspend account and downline access for' : 'Unban'} @${targetUser}.`,
          riskLevel: 'high',
          requiresConfirm: true,
          params: { targetUsername: targetUser, ban },
        },
        ctx
      )
      return {
        reply: proposal?.deniedReason || `Ready to **${ban ? 'ban' : 'unban'}** user **@${targetUser}**. Confirm below.`,
        provider: 'local-engine',
        model: 'rymon-intent-v1',
        proposal,
      }
    }
  }

  // 12. Navigation tabs
  if (/\b(open|go to|switch|show|kholo|jao)\b/.test(lower)) {
    const tabMap: Array<[RegExp, AiDashboardTab, string]> = [
      [/\b(connect|api|sdk|integration)\b/, 'connect-api', 'Connect API'],
      [/\b(app manager|apps|version manager)\b/, 'apps', 'App Manager'],
      [/\b(purge|clean|cleanup)\b/, 'delete', 'Clean & Purge'],
      [/\b(user|users|reseller|account)\b/, 'users', 'Manage Users'],
      [/\b(balance|wallet|topup)\b/, 'add-balance', 'Wallet Top-Up'],
      [/\b(referral|invite)\b/, 'referrals', 'Referral Invites'],
      [/\b(price|pricing|rate|advance|policy|security)\b/, 'advance', 'Rates & Policy'],
      [/\b(extend|bonus)\b/, 'extend', 'Extend & Bonus'],
      [/\b(mint|generate)\b/, 'generate', 'Generate Key'],
      [/\b(key|keys|license)\b/, 'keys', 'Keys Inventory'],
      [/\b(overview|home|dashboard)\b/, 'overview', 'Overview'],
    ]
    for (const [pattern, tab, label] of tabMap) {
      if (pattern.test(lower)) {
        const proposal = enforceRolePolicyOnProposal(
          {
            id: createProposalId(),
            action: 'navigate_tab',
            title: `Open ${label}`,
            summary: `Switch dashboard view to ${label}.`,
            riskLevel: 'safe',
            requiresConfirm: false,
            params: { tab },
          },
          ctx
        )
        return {
          reply: proposal?.deniedReason || `Opening **${label}**...`,
          provider: 'local-engine',
          model: 'rymon-intent-v1',
          proposal,
        }
      }
    }
  }

  return {
    reply:
      'I can help you check live playing keys, balances, app versions, or prepare safe actions like:\n' +
      '• "Mint 5 FF MAX 7 day keys 2 devices"\n' +
      '• "Extend @vivek keys by 3 days"\n' +
      '• "Pause all keys" or "Purge expired keys"\n' +
      '• "Update Free Fire MAX version to 1.0.5 strict"',
    provider: 'local-engine',
    model: 'rymon-intent-v1',
    proposal: null,
  }
}

/** Validate & normalize a raw AI JSON plan returned from Edge (Gemini / Workers AI). */
export function normalizeEdgeAiResponse(
  rawData: Record<string, unknown>,
  ctx: AiContextSummary
): AiAssistantResponse {
  const reply = String(rawData.reply || '').trim() || 'Command analyzed.'
  const providerRaw = String(rawData.provider || '').toLowerCase()
  const provider: AiProviderSource =
    providerRaw === 'gemini'
      ? 'gemini'
      : providerRaw === 'cloudflare-ai'
        ? 'cloudflare-ai'
        : 'local-engine'
  const model = String(rawData.model || (provider === 'gemini' ? 'gemini-4-hydrogen' : 'workers-ai'))

  const rawProp =
    rawData.proposal && typeof rawData.proposal === 'object' && !Array.isArray(rawData.proposal)
      ? (rawData.proposal as Record<string, unknown>)
      : null

  if (!rawProp) {
    return { reply, provider, model, proposal: null }
  }

  const rawAction = String(rawProp.action || 'reply_only').trim() as AiActionType
  if (!VALID_ACTIONS.has(rawAction) || rawAction === 'reply_only') {
    return { reply, provider, model, proposal: null }
  }

  const rawParams =
    rawProp.params && typeof rawProp.params === 'object' && !Array.isArray(rawProp.params)
      ? (rawProp.params as Record<string, unknown>)
      : {}

  const params: Record<string, string | number | boolean | undefined> = {}

  if (rawAction === 'navigate_tab') {
    const tab = String(rawParams.tab || 'overview').toLowerCase() as AiDashboardTab
    params.tab = VALID_TABS.has(tab) ? tab : 'overview'
  } else if (rawAction === 'mint_keys') {
    const game = resolveMatchedAppName(String(rawParams.game || ''), ctx.apps)
    const duration = normalizeDurationLabel(String(rawParams.duration || '1 Day'))
    const quantity = Math.min(50, Math.max(1, Math.floor(Number(rawParams.quantity) || 1)))
    const devicesMax = Math.min(100, Math.max(1, Math.floor(Number(rawParams.devicesMax ?? rawParams.devices_max) || 1)))
    const prefix = rawParams.prefix ? String(rawParams.prefix).trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) : undefined
    const unitPrice = ctx.prices[duration] ?? DEFAULT_KEY_PRICES[duration] ?? 35
    const estimatedCost = ctx.isRootOwner || ctx.actorRole === 'owner' ? 0 : unitPrice * quantity * devicesMax
    Object.assign(params, { game, duration, quantity, devicesMax, prefix, estimatedCost })
  } else if (rawAction === 'extend_key' || rawAction === 'extend_bulk') {
    const days = Math.min(30, Math.max(1, Math.floor(Number(rawParams.days) || 1)))
    params.days = days
    if (rawAction === 'extend_key') {
      params.licenseKey = String(rawParams.licenseKey ?? rawParams.license_key ?? '').trim().toUpperCase()
      if (!params.licenseKey) return { reply, provider, model, proposal: null }
    } else if (rawParams.creatorUsername ?? rawParams.creator_username) {
      params.creatorUsername = String(rawParams.creatorUsername ?? rawParams.creator_username).trim()
    }
  } else if (rawAction === 'bonus_key' || rawAction === 'bonus_bulk') {
    const hours = Math.min(2160, Math.max(0.5, Number(rawParams.hours) || 1))
    params.hours = hours
    if (rawAction === 'bonus_key') {
      params.licenseKey = String(rawParams.licenseKey ?? rawParams.license_key ?? '').trim().toUpperCase()
      if (!params.licenseKey) return { reply, provider, model, proposal: null }
    } else if (rawParams.creatorUsername ?? rawParams.creator_username) {
      params.creatorUsername = String(rawParams.creatorUsername ?? rawParams.creator_username).trim()
    }
  } else if (rawAction === 'pause_toggle_key' || rawAction === 'pause_toggle_bulk') {
    const state = String(rawParams.targetState ?? rawParams.target_state ?? 'pause').toLowerCase() === 'resume' ? 'resume' : 'pause'
    params.targetState = state
    if (rawAction === 'pause_toggle_key') {
      params.licenseKey = String(rawParams.licenseKey ?? rawParams.license_key ?? '').trim().toUpperCase()
      if (!params.licenseKey) return { reply, provider, model, proposal: null }
    } else if (rawParams.creatorUsername ?? rawParams.creator_username) {
      params.creatorUsername = String(rawParams.creatorUsername ?? rawParams.creator_username).trim()
    }
  } else if (rawAction === 'reset_hwid_key') {
    params.licenseKey = String(rawParams.licenseKey ?? rawParams.license_key ?? '').trim().toUpperCase()
    if (!params.licenseKey) return { reply, provider, model, proposal: null }
  } else if (rawAction === 'reset_hwid_bulk') {
    if (rawParams.creatorUsername ?? rawParams.creator_username) {
      params.creatorUsername = String(rawParams.creatorUsername ?? rawParams.creator_username).trim()
    }
  } else if (rawAction === 'ban_toggle_key') {
    params.licenseKey = String(rawParams.licenseKey ?? rawParams.license_key ?? '').trim().toUpperCase()
    params.ban = rawParams.ban !== false
    if (!params.licenseKey) return { reply, provider, model, proposal: null }
  } else if (rawAction === 'ban_toggle_user') {
    params.targetUsername = String(rawParams.targetUsername ?? rawParams.target_username ?? '').trim()
    params.ban = rawParams.ban !== false
    if (!params.targetUsername) return { reply, provider, model, proposal: null }
  } else if (rawAction === 'purge_keys') {
    const rawMode = String(rawParams.purgeMode ?? rawParams.purge_mode ?? 'EXPIRED').toUpperCase()
    params.purgeMode = rawMode === 'UNUSED' || rawMode === 'ALL' ? rawMode : 'EXPIRED'
    if (rawParams.creatorUsername ?? rawParams.creator_username) {
      params.creatorUsername = String(rawParams.creatorUsername ?? rawParams.creator_username).trim()
    }
  } else if (rawAction === 'topup_balance') {
    params.targetUsername = String(rawParams.targetUsername ?? rawParams.target_username ?? '').trim()
    params.amount = Math.max(1, Math.round(Number(rawParams.amount) || 0))
    params.balanceMode = String(rawParams.balanceMode ?? rawParams.balance_mode ?? 'add').toLowerCase() === 'set' ? 'set' : 'add'
    if (!params.targetUsername || Number(params.amount) <= 0) return { reply, provider, model, proposal: null }
  } else if (rawAction === 'update_app_version') {
    const appName = resolveMatchedAppName(String(rawParams.appName ?? rawParams.app_name ?? ''), ctx.apps)
    const version = String(rawParams.version || '').trim().replace(/^v/i, '')
    if (!isComparableSemVer(version)) return { reply, provider, model, proposal: null }
    const rawMode = String(rawParams.versionMode ?? rawParams.version_mode ?? 'strict').toLowerCase()
    const versionMode: KeyAuthVersionMode =
      rawMode === 'optional' || rawMode === 'minimum' ? rawMode : 'strict'
    const minRaw = rawParams.minVersion ?? rawParams.min_version
    const minVersion =
      minRaw && isComparableSemVer(String(minRaw).trim().replace(/^v/i, ''))
        ? String(minRaw).trim().replace(/^v/i, '')
        : undefined
    params.appName = appName
    params.version = version
    params.versionMode = versionMode
    params.minVersion = minVersion
  } else if (rawAction === 'update_app_status') {
    const appName = resolveMatchedAppName(String(rawParams.appName ?? rawParams.app_name ?? ''), ctx.apps)
    const appStatus = String(rawParams.appStatus ?? rawParams.app_status ?? 'ACTIVE').toUpperCase() === 'MAINTENANCE' ? 'MAINTENANCE' : 'ACTIVE'
    params.appName = appName
    params.appStatus = appStatus
  }

  const rawRisk = String(rawProp.riskLevel || 'moderate').toLowerCase()
  const riskLevel: 'safe' | 'moderate' | 'high' =
    rawRisk === 'safe' || rawRisk === 'high' ? rawRisk : 'moderate'

  const candidate: AiActionProposal = {
    id: createProposalId(),
    action: rawAction,
    title: String(rawProp.title || rawAction).slice(0, 80),
    summary: String(rawProp.summary || reply).slice(0, 220),
    riskLevel,
    requiresConfirm: rawAction !== 'navigate_tab',
    params,
  }

  return {
    reply,
    provider,
    model,
    proposal: enforceRolePolicyOnProposal(candidate, ctx),
  }
}

/** Call Cloudflare Edge Gateway AI mode (`Gemini` + `Cloudflare Workers AI`) with instant local NLP fallback. */
export async function requestRymonAiAssistant(params: {
  prompt: string
  sessionToken: string
  context: AiContextSummary
  history?: AiChatHistoryTurn[]
  gatewayUrl?: string
}): Promise<AiAssistantResponse> {
  const cleanPrompt = params.prompt.trim()
  if (!cleanPrompt) {
    return parseLocalAiIntent('', params.context)
  }

  if (params.context.actorRole === 'streamer') {
    return {
      reply: 'Permission Denied: Staff credentials are required for RYMON AI.',
      provider: 'local-engine',
      model: 'rymon-intent-v1',
      proposal: null,
    }
  }

  const token = (params.sessionToken || '').trim()
  if (!token) {
    const fallback = parseLocalAiIntent(cleanPrompt, params.context)
    return {
      ...fallback,
      note: 'Offline session — using local RYMON intent engine.',
    }
  }

  try {
    const res = await fetch(params.gatewayUrl || RYMON_AI_GATEWAY_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        mode: 'ai',
        username: params.context.actorUsername,
        session_token: token,
        prompt: cleanPrompt.slice(0, 1000),
        history: (params.history || []).slice(-6).map((h) => ({
          role: h.role,
          text: String(h.text || '').slice(0, 320),
        })),
        context: params.context,
      }),
      signal: AbortSignal.timeout(14_000),
    })

    if (res.ok) {
      const data = (await res.json()) as Record<string, unknown>
      if (data && data.status === true) {
        return normalizeEdgeAiResponse(data, params.context)
      }
    }
  } catch {
    // Graceful local recovery below
  }

  const localRes = parseLocalAiIntent(cleanPrompt, params.context)
  return {
    ...localRes,
    note: 'Edge AI unavailable or quota reached — resolved instantaneously by local engine.',
  }
}
