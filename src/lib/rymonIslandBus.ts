export type IslandTone = 'info' | 'success' | 'warning' | 'danger'

export type IslandActivityKind = 'toast' | 'keyMint' | 'progress' | 'policy'

export interface IslandToastPayload {
  seq: number
  message: string
  tone: IslandTone
  alert: boolean
  expiresAt: number
}

export interface IslandKeyMintPayload {
  seq: number
  keys: readonly string[]
  duration: string
  gameName?: string
  expiresAt: number
  onCopyKeys?: () => void
  onCopySlip?: () => void
}

export interface IslandProgressPayload {
  seq: number
  label: string
  detail?: string
  tone: IslandTone
}

export interface IslandPolicyPayload {
  seq: number
  title: string
  subtitle: string
  forceUpdate: boolean
  maintenance: boolean
  expiresAt: number
}

export interface RymonIslandState {
  toast: IslandToastPayload | null
  keyMint: IslandKeyMintPayload | null
  progress: IslandProgressPayload | null
  policy: IslandPolicyPayload | null
}

type TimedKind = 'toast' | 'keyMint' | 'policy'

let nextSeq = 1
let state: RymonIslandState = {
  toast: null,
  keyMint: null,
  progress: null,
  policy: null,
}

const listeners = new Set<() => void>()
const expiryTimers: Partial<Record<TimedKind, ReturnType<typeof setTimeout>>> = {}

const notify = () => {
  for (const listener of [...listeners]) {
    listener()
  }
}

const clearKindTimer = (kind: TimedKind) => {
  const timer = expiryTimers[kind]
  if (timer !== undefined) {
    clearTimeout(timer)
    delete expiryTimers[kind]
  }
}

const scheduleExpiry = (kind: TimedKind, seq: number, durationMs: number) => {
  clearKindTimer(kind)
  expiryTimers[kind] = setTimeout(() => {
    delete expiryTimers[kind]
    const current = state[kind]
    if (!current || current.seq !== seq) return
    state = { ...state, [kind]: null }
    notify()
  }, durationMs)
}

export const inferIslandTone = (message: string): IslandTone => {
  const trimmed = message.trim()

  // 1. Explicit emoji/symbol severity prefixes always take precedence
  if (/^(❌|⛔|🚫|🛑)/.test(trimmed)) {
    return 'danger'
  }
  if (/^(⚠️|⚠|🔒|🛡️)/.test(trimmed)) {
    return 'warning'
  }
  if (/^(✅|⚡|➕|🔄|📋|🎉|🧹|🗑️|✓|🔑|📥|🎁|👑)/.test(trimmed)) {
    // Still flag explicit error phrasing if a caller prefixed a failure notice
    if (/\b(failed|failure|error|denied|forbidden|unable to|rejected)\b/i.test(trimmed)) {
      return 'danger'
    }
    return 'success'
  }

  // 2. Explicit failure phrases (avoids false positives on nouns like "Purged 14 EXPIRED keys!")
  if (
    /\b(failed|failure|error|denied|invalid|insufficient|forbidden|rejected|cannot|session expired|has expired|is expired|key expired|pass expired|is banned|unable to|unavailable|timed out|lockout)\b/i.test(
      trimmed
    )
  ) {
    return 'danger'
  }

  // 3. Explicit success actions
  if (
    /\b(purged|deleted|copied|generated|saved|updated|success|succeeded|renewed|granted|cleared|restored|reverted|unbanned|banned|paused|resumed|connected|registered|created|removed|extended|synced|verified|picked)\b/i.test(
      trimmed
    )
  ) {
    return 'success'
  }

  // 4. Neutral / informational notices before warnings
  if (/^(ℹ️|\bNo\b)/i.test(trimmed)) {
    return 'info'
  }

  if (/\b(warning|maintenance|force update|caution|limit reached|not found)\b/i.test(trimmed)) {
    return 'warning'
  }

  return 'info'
}

export const stripLeadingEmoji = (message: string): string => {
  return message.replace(/^[\p{Extended_Pictographic}\uFE0F\u200D]+\s*/u, '').trim()
}

export const emitIslandToast = (
  message: string,
  options?: { durationMs?: number; tone?: IslandTone; alert?: boolean }
): void => {
  const cleanMsg = stripLeadingEmoji(message) || message.trim()
  if (!cleanMsg) return
  const tone = options?.tone ?? inferIslandTone(message)
  const alert = options?.alert ?? (tone === 'danger' || tone === 'warning')
  const durationMs = options?.durationMs ?? (alert ? 4200 : 3400)
  const seq = nextSeq++
  const expiresAt = Date.now() + durationMs

  state = {
    ...state,
    toast: { seq, message: cleanMsg, tone, alert, expiresAt },
  }
  scheduleExpiry('toast', seq, durationMs)
  notify()
}

export const emitIslandKeyMint = (
  payload: Omit<IslandKeyMintPayload, 'seq' | 'expiresAt'> & { durationMs?: number }
): void => {
  if (payload.keys.length === 0) return
  const durationMs = payload.durationMs ?? 24000
  const seq = nextSeq++
  const expiresAt = Date.now() + durationMs

  state = {
    ...state,
    keyMint: {
      seq,
      keys: [...payload.keys],
      duration: payload.duration,
      gameName: payload.gameName,
      expiresAt,
      onCopyKeys: payload.onCopyKeys,
      onCopySlip: payload.onCopySlip,
    },
  }
  scheduleExpiry('keyMint', seq, durationMs)
  notify()
}

export const startIslandProgress = (
  label: string,
  options?: { detail?: string; tone?: IslandTone }
): number => {
  const seq = nextSeq++
  state = {
    ...state,
    progress: {
      seq,
      label,
      detail: options?.detail,
      tone: options?.tone ?? 'info',
    },
  }
  notify()
  return seq
}

export const endIslandProgress = (token?: number): void => {
  if (!state.progress) return
  if (token !== undefined && state.progress.seq !== token) return
  state = { ...state, progress: null }
  notify()
}

export const emitIslandPolicyAlert = (
  payload: Omit<IslandPolicyPayload, 'seq' | 'expiresAt'> & { durationMs?: number }
): void => {
  const durationMs = payload.durationMs ?? 6500
  const seq = nextSeq++
  const expiresAt = Date.now() + durationMs

  state = {
    ...state,
    policy: {
      seq,
      title: payload.title,
      subtitle: payload.subtitle,
      forceUpdate: payload.forceUpdate,
      maintenance: payload.maintenance,
      expiresAt,
    },
  }
  scheduleExpiry('policy', seq, durationMs)
  notify()
}

export const extendIslandActivity = (kind: TimedKind, extraMs = 12000): void => {
  const current = state[kind]
  if (!current) return
  const nextExpiry = Math.max(current.expiresAt, Date.now() + extraMs)
  const delay = Math.max(500, nextExpiry - Date.now())
  state = { ...state, [kind]: { ...current, expiresAt: nextExpiry } }
  scheduleExpiry(kind, current.seq, delay)
}

export const dismissIslandActivity = (kind: IslandActivityKind): void => {
  if (kind !== 'progress') {
    clearKindTimer(kind)
  }
  if (!state[kind]) return
  state = { ...state, [kind]: null }
  notify()
}

export const clearAllIslandActivities = (): void => {
  clearKindTimer('toast')
  clearKindTimer('keyMint')
  clearKindTimer('policy')
  if (!state.toast && !state.keyMint && !state.progress && !state.policy) return
  state = { toast: null, keyMint: null, progress: null, policy: null }
  notify()
}

export const getRymonIslandState = (): RymonIslandState => state

export const subscribeRymonIsland = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
