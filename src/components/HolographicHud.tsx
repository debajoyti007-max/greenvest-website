import { useEffect, useRef, useState } from 'react'

/**
 * Smooth ease-out animated counter so telemetry numbers roll dynamically instead of snapping.
 */
export function AnimatedCounter({
  value,
  prefix = '',
  suffix = '',
  durationMs = 680,
}: {
  value: number
  prefix?: string
  suffix?: string
  durationMs?: number
}) {
  const [display, setDisplay] = useState(value)
  const prevValueRef = useRef(value)

  useEffect(() => {
    const startVal = prevValueRef.current
    const endVal = Number.isFinite(value) ? value : 0
    if (startVal === endVal) {
      setDisplay(endVal)
      return
    }

    const startTime = performance.now()
    let rafId = 0

    const step = (now: number) => {
      const progress = Math.min(1, (now - startTime) / durationMs)
      const eased = 1 - Math.pow(1 - progress, 3)
      const current = Math.round(startVal + (endVal - startVal) * eased)
      setDisplay(current)
      if (progress < 1) {
        rafId = requestAnimationFrame(step)
      } else {
        prevValueRef.current = endVal
      }
    }

    rafId = requestAnimationFrame(step)
    return () => cancelAnimationFrame(rafId)
  }, [value, durationMs])

  return (
    <span style={{ fontVariantNumeric: 'tabular-nums' }}>
      {prefix}
      {display.toLocaleString('en-IN')}
      {suffix}
    </span>
  )
}

/**
 * Animated signal equalizer / telemetry spectrum bars.
 */
export function AudioWaveformBars({
  color = '#00f5ff',
  bars = 5,
  height = 16,
}: {
  color?: string
  bars?: number
  height?: number
}) {
  return (
    <span
      className="sg-wave-bars"
      aria-hidden="true"
      style={{
        display: 'inline-flex',
        alignItems: 'flex-end',
        gap: '2.5px',
        height: `${height}px`,
      }}
    >
      {Array.from({ length: bars }).map((_, idx) => (
        <span
          key={idx}
          className="sg-wave-bar"
          style={{
            width: '2.5px',
            height: `${height}px`,
            borderRadius: '2px',
            backgroundColor: color,
            boxShadow: `0 0 8px ${color}`,
            animationDelay: `${idx * 0.14}s`,
          }}
        />
      ))}
    </span>
  )
}

/**
 * Attaches a global GPU-friendly pointer spotlight + subtle spatial 3D micro-tilt tracker
 * updating CSS variables (--mx, --my, --rx, --ry) directly on DOM nodes without React re-renders.
 */
export function SpotlightTracker() {
  useEffect(() => {
    if (typeof window === 'undefined') return
    if (window.matchMedia?.('(pointer: coarse)')?.matches) return
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return

    let rafId = 0
    let tiltEpoch = 0
    let scrollPauseUntil = 0
    let activeTiltCard: HTMLElement | null = null
    let pendingTiltCard: HTMLElement | null = null

    const resetTilt = (card: HTMLElement | null) => {
      if (!card) return
      card.style.setProperty('--rx', '0deg')
      card.style.setProperty('--ry', '0deg')
    }

    const cancelAndResetAll = () => {
      tiltEpoch += 1
      if (rafId) {
        cancelAnimationFrame(rafId)
        rafId = 0
      }
      resetTilt(pendingTiltCard)
      resetTilt(activeTiltCard)
      pendingTiltCard = null
      activeTiltCard = null
    }

    const onScroll = () => {
      scrollPauseUntil = performance.now() + 140
      cancelAndResetAll()
    }

    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse' || performance.now() < scrollPauseUntil) return
      if (rafId) cancelAnimationFrame(rafId)
      const clientX = e.clientX
      const clientY = e.clientY
      const target = e.target as HTMLElement | null
      const moveEpoch = tiltEpoch
      const candidateTiltCard = (target?.closest?.('.sg-3d-card') as HTMLElement | null) ?? null
      pendingTiltCard = candidateTiltCard

      rafId = requestAnimationFrame(() => {
        rafId = 0
        if (moveEpoch !== tiltEpoch) return

        const spotCard = target?.closest?.('.sg-spotlight-card') as HTMLElement | null
        if (spotCard) {
          const rect = spotCard.getBoundingClientRect()
          spotCard.style.setProperty('--mx', `${clientX - rect.left}px`)
          spotCard.style.setProperty('--my', `${clientY - rect.top}px`)
        }

        if (activeTiltCard && activeTiltCard !== candidateTiltCard) {
          resetTilt(activeTiltCard)
        }
        activeTiltCard = candidateTiltCard
        pendingTiltCard = null
        if (!candidateTiltCard) return

        // Disable pointer micro-tilt while flipped (or on compact viewports)
        if (window.innerWidth <= 900 || candidateTiltCard.dataset.tiltDisabled === 'true') {
          resetTilt(candidateTiltCard)
          return
        }

        const rect = candidateTiltCard.getBoundingClientRect()
        if (rect.width < 16 || rect.height < 16) return
        const nx = (clientX - rect.left) / rect.width - 0.5
        const ny = (clientY - rect.top) / rect.height - 0.5
        const maxDeg = Number(candidateTiltCard.dataset.tiltMax) || 2.4
        const rx = (-ny * 2 * maxDeg).toFixed(2)
        const ry = (nx * 2 * maxDeg).toFixed(2)
        candidateTiltCard.style.setProperty('--rx', `${rx}deg`)
        candidateTiltCard.style.setProperty('--ry', `${ry}deg`)
      })
    }

    const onPointerOut = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse') return
      const leavingCard = ((e.target as HTMLElement | null)?.closest?.('.sg-3d-card') as HTMLElement | null) ?? null
      const tracked = activeTiltCard || pendingTiltCard || leavingCard
      if (!tracked) return
      const related = e.relatedTarget as Node | null
      // Preserve moves strictly between descendants inside the same 3D card
      if (related && tracked.contains(related)) return
      cancelAndResetAll()
    }

    const onWindowBlur = () => {
      cancelAndResetAll()
    }

    window.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('pointermove', onPointerMove, { passive: true })
    window.addEventListener('pointerout', onPointerOut, { passive: true })
    window.addEventListener('blur', onWindowBlur)
    return () => {
      cancelAndResetAll()
      window.removeEventListener('scroll', onScroll)
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerout', onPointerOut)
      window.removeEventListener('blur', onWindowBlur)
    }
  }, [])

  return null
}
