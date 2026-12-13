import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from 'react'
import { Island, IslandNumber, IslandProvider, useIsland, type IslandMetricsOverrides } from '../lib/island'
import {
  dismissIslandActivity,
  extendIslandActivity,
  getRymonIslandState,
  subscribeRymonIsland,
  type IslandKeyMintPayload,
  type IslandPolicyPayload,
  type IslandProgressPayload,
  type IslandToastPayload,
  type IslandTone,
  type RymonIslandState,
} from '../lib/rymonIslandBus'

const RYMON_ISLAND_METRICS: IslandMetricsOverrides = {
  expanded: {
    shadow: {
      grain: { levels: 0, full: 0.004 },
    },
  },
}

const TONE_PALETTE: Record<IslandTone, { accent: string; softBg: string; border: string }> = {
  info: {
    accent: 'var(--accent-core, #e2c17d)',
    softBg: 'var(--accent-soft, rgba(226, 193, 125, 0.16))',
    border: 'var(--accent-rim, rgba(226, 193, 125, 0.44))',
  },
  success: {
    accent: '#05df72',
    softBg: 'rgba(5, 223, 114, 0.14)',
    border: 'rgba(5, 223, 114, 0.34)',
  },
  warning: {
    accent: '#f59e0b',
    softBg: 'rgba(245, 158, 11, 0.15)',
    border: 'rgba(245, 158, 11, 0.38)',
  },
  danger: {
    accent: '#ff4d6d',
    softBg: 'rgba(255, 77, 109, 0.16)',
    border: 'rgba(255, 77, 109, 0.4)',
  },
}

const stopPointer = (e: { stopPropagation: () => void }) => {
  e.stopPropagation()
}

const ToneIcon = ({ tone, kind }: { tone: IslandTone; kind: 'bolt' | 'shield' | 'pulse' | 'alert' | 'check' }) => {
  const color = TONE_PALETTE[tone].accent
  return (
    <span
      style={{
        width: 20,
        height: 20,
        borderRadius: 999,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: TONE_PALETTE[tone].softBg,
        color,
        flexShrink: 0,
      }}
    >
      {kind === 'bolt' && (
        <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M13 2L4 14h6l-1 8 9-12h-6l1-8z" />
        </svg>
      )}
      {kind === 'shield' && (
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
          <path d="m9 12 2 2 4-4" />
        </svg>
      )}
      {kind === 'check' && (
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M20 6 9 17l-5-5" />
        </svg>
      )}
      {kind === 'alert' && (
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 8v5" />
          <circle cx="12" cy="16.5" r="0.8" fill="currentColor" stroke="none" />
        </svg>
      )}
      {kind === 'pulse' && (
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 3a9 9 0 1 0 9 9" />
        </svg>
      )}
    </span>
  )
}

const pillActionBtnStyle = (accent: string, primary = false): CSSProperties => ({
  border: `1px solid ${primary ? accent : 'rgba(255,255,255,0.16)'}`,
  background: primary ? accent : 'rgba(255,255,255,0.08)',
  color: primary ? '#040508' : '#f1f5f9',
  fontSize: 11,
  fontWeight: 700,
  borderRadius: 999,
  padding: '5px 11px',
  lineHeight: 1.15,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
})

const CompactText = ({ children, color = '#f1f5f9' }: { children: ReactNode; color?: string }) => (
  <span
    style={{
      color,
      fontSize: 12,
      fontWeight: 600,
      whiteSpace: 'nowrap',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      maxWidth: 165,
      lineHeight: 1.2,
    }}
  >
    {children}
  </span>
)

function buildToastActivity(toast: IslandToastPayload, expandSelf: () => void) {
  const palette = TONE_PALETTE[toast.tone]
  const iconKind = toast.tone === 'danger' || toast.tone === 'warning' ? 'alert' : toast.tone === 'success' ? 'check' : 'bolt'
  const shortText = toast.message.length > 26 ? `${toast.message.slice(0, 24)}…` : toast.message

  return {
    id: 'rymon-toast',
    label: toast.message,
    priority: 30,
    alert: toast.alert,
    onPress: () => {
      extendIslandActivity('toast', 6000)
      expandSelf()
    },
    compact: {
      leading: (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <ToneIcon tone={toast.tone} kind={iconKind} />
          <CompactText>{shortText}</CompactText>
        </div>
      ),
      trailing: (
        <span style={{ color: palette.accent, fontSize: 10, fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase' }}>
          {toast.tone === 'danger' ? 'ERR' : toast.tone === 'warning' ? 'WARN' : 'OK'}
        </span>
      ),
    },
    minimal: <ToneIcon tone={toast.tone} kind={iconKind} />,
    expanded: {
      leading: (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <ToneIcon tone={toast.tone} kind={iconKind} />
          <span style={{ fontSize: 12, fontWeight: 700, color: '#f8fafc', whiteSpace: 'nowrap' }}>
            {toast.tone === 'danger' ? 'Action Failed' : toast.tone === 'warning' ? 'System Notice' : 'Rymon Ghost'}
          </span>
        </div>
      ),
      trailing: (
        <button
          type="button"
          onPointerDown={stopPointer}
          onClick={(e) => {
            e.stopPropagation()
            dismissIslandActivity('toast')
          }}
          style={pillActionBtnStyle(palette.accent, false)}
        >
          Dismiss
        </button>
      ),
      bottom: (
        <div style={{ fontSize: 12, color: 'rgba(241, 245, 249, 0.92)', lineHeight: 1.4, textAlign: 'left' }}>
          {toast.message}
        </div>
      ),
    },
  }
}

function buildKeyMintActivity(mint: IslandKeyMintPayload, expandSelf: () => void) {
  const palette = TONE_PALETTE.success
  const count = mint.keys.length
  const firstKey = mint.keys[0] ?? ''
  const previewKey = firstKey.length > 24 ? `${firstKey.slice(0, 12)}…${firstKey.slice(-6)}` : firstKey

  return {
    id: 'rymon-key-mint',
    label: `Generated ${count} ${count === 1 ? 'key' : 'keys'} (${mint.duration})`,
    priority: 60,
    alert: true,
    onPress: () => {
      extendIslandActivity('keyMint', 18000)
      expandSelf()
    },
    compact: {
      leading: (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <ToneIcon tone="success" kind="bolt" />
          <span style={{ fontSize: 12, fontWeight: 700, color: '#f8fafc', whiteSpace: 'nowrap' }}>
            <IslandNumber value={count} style={{ fontSize: 12, fontWeight: 700, fontVariantNumeric: 'tabular-nums' }} />{' '}
            {count === 1 ? 'Key' : 'Keys'}
          </span>
        </div>
      ),
      trailing: (
        <span style={{ color: palette.accent, fontSize: 11, fontWeight: 700, whiteSpace: 'nowrap' }}>
          {mint.duration}
        </span>
      ),
    },
    minimal: <ToneIcon tone="success" kind="bolt" />,
    expanded: {
      leading: (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <ToneIcon tone="success" kind="bolt" />
          <div style={{ display: 'flex', flexDirection: 'column', lineHeight: 1.15 }}>
            <span style={{ fontSize: 12, fontWeight: 700, color: '#f8fafc', whiteSpace: 'nowrap' }}>
              {count} {count === 1 ? 'Key Minted' : 'Keys Minted'}
            </span>
            <span style={{ fontSize: 10, color: 'rgba(148, 163, 184, 0.95)', whiteSpace: 'nowrap' }}>
              {mint.duration}{mint.gameName ? ` • ${mint.gameName}` : ''}
            </span>
          </div>
        </div>
      ),
      trailing: (
        <span
          style={{
            fontSize: 10,
            fontWeight: 700,
            padding: '2px 7px',
            borderRadius: 999,
            background: palette.softBg,
            color: palette.accent,
            border: `1px solid ${palette.border}`,
          }}
        >
          READY
        </span>
      ),
      bottom: (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div
            style={{
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
              fontSize: 11,
              color: '#e2e8f0',
              background: 'rgba(255, 255, 255, 0.06)',
              border: '1px solid rgba(255, 255, 255, 0.08)',
              borderRadius: 10,
              padding: '6px 9px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{previewKey}</span>
            {count > 1 && <span style={{ color: palette.accent, fontWeight: 700, flexShrink: 0 }}>+{count - 1} more</span>}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {mint.onCopyKeys && (
              <button
                type="button"
                onPointerDown={stopPointer}
                onClick={(e) => {
                  e.stopPropagation()
                  extendIslandActivity('keyMint', 15000)
                  mint.onCopyKeys?.()
                }}
                style={pillActionBtnStyle(palette.accent, true)}
              >
                {count > 1 ? 'Copy All Keys' : 'Copy Key'}
              </button>
            )}
            {mint.onCopySlip && (
              <button
                type="button"
                onPointerDown={stopPointer}
                onClick={(e) => {
                  e.stopPropagation()
                  extendIslandActivity('keyMint', 15000)
                  mint.onCopySlip?.()
                }}
                style={pillActionBtnStyle(palette.accent, false)}
              >
                Copy Slip
              </button>
            )}
            <button
              type="button"
              onPointerDown={stopPointer}
              onClick={(e) => {
                e.stopPropagation()
                dismissIslandActivity('keyMint')
              }}
              style={{ ...pillActionBtnStyle(palette.accent, false), marginLeft: 'auto' }}
            >
              Dismiss
            </button>
          </div>
        </div>
      ),
    },
  }
}

function buildProgressActivity(progress: IslandProgressPayload) {
  const palette = TONE_PALETTE[progress.tone]
  return {
    id: 'rymon-progress',
    label: progress.label,
    priority: 90,
    compact: {
      leading: (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <ToneIcon tone={progress.tone} kind="pulse" />
          <CompactText>{progress.label}</CompactText>
        </div>
      ),
      trailing: (
        <span style={{ color: palette.accent, fontSize: 10, fontWeight: 700, letterSpacing: '0.04em' }}>
          SYNC
        </span>
      ),
    },
    minimal: <ToneIcon tone={progress.tone} kind="pulse" />,
    expanded: {
      leading: (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <ToneIcon tone={progress.tone} kind="pulse" />
          <span style={{ fontSize: 12, fontWeight: 700, color: '#f8fafc', whiteSpace: 'nowrap' }}>{progress.label}</span>
        </div>
      ),
      trailing: (
        <span style={{ color: palette.accent, fontSize: 10, fontWeight: 700, letterSpacing: '0.04em' }}>
          SYNC
        </span>
      ),
      bottom: progress.detail ? (
        <div style={{ fontSize: 11, color: 'rgba(203, 213, 225, 0.92)', lineHeight: 1.35, textAlign: 'left' }}>
          {progress.detail}
        </div>
      ) : undefined,
    },
  }
}

function buildPolicyActivity(policy: IslandPolicyPayload, expandSelf: () => void) {
  const tone: IslandTone = policy.maintenance ? 'danger' : policy.forceUpdate ? 'warning' : 'success'
  const palette = TONE_PALETTE[tone]
  const badge = policy.maintenance ? 'LOCKDOWN' : policy.forceUpdate ? 'APK UPDATE' : 'ARMED'

  return {
    id: 'rymon-policy',
    label: policy.title,
    priority: 80,
    alert: true,
    onPress: () => {
      extendIslandActivity('policy', 8000)
      expandSelf()
    },
    compact: {
      leading: (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <ToneIcon tone={tone} kind="shield" />
          <CompactText>{policy.title}</CompactText>
        </div>
      ),
      trailing: (
        <span style={{ color: palette.accent, fontSize: 10, fontWeight: 700, whiteSpace: 'nowrap' }}>
          {badge}
        </span>
      ),
    },
    minimal: <ToneIcon tone={tone} kind="shield" />,
    expanded: {
      leading: (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <ToneIcon tone={tone} kind="shield" />
          <div style={{ display: 'flex', flexDirection: 'column', lineHeight: 1.15 }}>
            <span style={{ fontSize: 12, fontWeight: 700, color: '#f8fafc', whiteSpace: 'nowrap' }}>{policy.title}</span>
            <span style={{ fontSize: 10, color: palette.accent, fontWeight: 700 }}>{badge}</span>
          </div>
        </div>
      ),
      trailing: (
        <button
          type="button"
          onPointerDown={stopPointer}
          onClick={(e) => {
            e.stopPropagation()
            dismissIslandActivity('policy')
          }}
          style={pillActionBtnStyle(palette.accent, false)}
        >
          Dismiss
        </button>
      ),
      bottom: (
        <div style={{ fontSize: 11.5, color: 'rgba(226, 232, 240, 0.92)', lineHeight: 1.4, textAlign: 'left' }}>
          {policy.subtitle}
        </div>
      ),
    },
  }
}

const RymonIslandOrchestrator = ({
  snapshot,
  hasActive,
  onIdleSettled,
}: {
  snapshot: RymonIslandState
  hasActive: boolean
  onIdleSettled: () => void
}) => {
  const island = useIsland()
  const syncedSeqs = useRef<{ toast: number; keyMint: number; progress: number; policy: number }>({
    toast: 0,
    keyMint: 0,
    progress: 0,
    policy: 0,
  })
  const [settledIdle, setSettledIdle] = useState(!hasActive)

  useEffect(() => {
    if (hasActive || island.presentation !== 'idle') {
      setSettledIdle(false)
      return
    }
    const settleTimer = setTimeout(() => setSettledIdle(true), 360)
    const unmountTimer = setTimeout(() => onIdleSettled(), 600)
    return () => {
      clearTimeout(settleTimer)
      clearTimeout(unmountTimer)
    }
  }, [hasActive, island.presentation, onIdleSettled])

  useEffect(() => {
    if (snapshot.progress) {
      if (syncedSeqs.current.progress !== snapshot.progress.seq) {
        syncedSeqs.current.progress = snapshot.progress.seq
        island.start(buildProgressActivity(snapshot.progress))
      }
    } else if (syncedSeqs.current.progress !== 0) {
      syncedSeqs.current.progress = 0
      island.end('rymon-progress')
    }

    if (snapshot.policy) {
      if (syncedSeqs.current.policy !== snapshot.policy.seq) {
        syncedSeqs.current.policy = snapshot.policy.seq
        island.start(buildPolicyActivity(snapshot.policy, () => island.expand('rymon-policy')))
      }
    } else if (syncedSeqs.current.policy !== 0) {
      syncedSeqs.current.policy = 0
      island.end('rymon-policy')
    }

    if (snapshot.keyMint) {
      if (syncedSeqs.current.keyMint !== snapshot.keyMint.seq) {
        syncedSeqs.current.keyMint = snapshot.keyMint.seq
        island.start(buildKeyMintActivity(snapshot.keyMint, () => island.expand('rymon-key-mint')))
      }
    } else if (syncedSeqs.current.keyMint !== 0) {
      syncedSeqs.current.keyMint = 0
      island.end('rymon-key-mint')
    }

    if (snapshot.toast) {
      if (syncedSeqs.current.toast !== snapshot.toast.seq) {
        syncedSeqs.current.toast = snapshot.toast.seq
        island.start(buildToastActivity(snapshot.toast, () => island.expand('rymon-toast')))
      }
    } else if (syncedSeqs.current.toast !== 0) {
      syncedSeqs.current.toast = 0
      island.end('rymon-toast')
    }
  }, [island, snapshot])

  const shouldShow = hasActive || island.presentation !== 'idle' || !settledIdle

  return (
    <Island
      placement="viewport"
      backdrop="#040508"
      keyline="auto"
      label="Rymon Live Activity"
      style={{
        top: 'env(safe-area-inset-top, 0px)',
        zIndex: 1300,
        opacity: shouldShow ? 1 : 0,
        transition: 'opacity 220ms cubic-bezier(0.22, 1, 0.36, 1)',
        pointerEvents: 'none',
      }}
    />
  )
}

const RymonDynamicIsland = () => {
  const snapshot = useSyncExternalStore(subscribeRymonIsland, getRymonIslandState, getRymonIslandState)
  const hasActive =
    snapshot.toast !== null || snapshot.keyMint !== null || snapshot.progress !== null || snapshot.policy !== null
  const [hostMounted, setHostMounted] = useState(hasActive)

  useEffect(() => {
    if (hasActive) setHostMounted(true)
  }, [hasActive])

  const handleIdleSettled = useCallback(() => {
    const current = getRymonIslandState()
    const stillActive =
      current.toast !== null || current.keyMint !== null || current.progress !== null || current.policy !== null
    if (!stillActive) setHostMounted(false)
  }, [])

  if (!hostMounted && !hasActive) return null

  return (
    <IslandProvider metrics={RYMON_ISLAND_METRICS}>
      <RymonIslandOrchestrator snapshot={snapshot} hasActive={hasActive} onIdleSettled={handleIdleSettled} />
    </IslandProvider>
  )
}

export default RymonDynamicIsland
