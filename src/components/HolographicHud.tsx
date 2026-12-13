import { useEffect, useRef, useState } from 'react'
import { getRymonVisualSnapshot, subscribeRymonTheme } from '../lib/rymonTheme'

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
  color = 'var(--accent-core, #e2c17d)',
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
 * Batched GPU-friendly pointer spotlight + spatial 3D micro-tilt tracker.
 * Reads all card rects in a single pass before writing CSS vars (--mx, --my, --rx, --ry)
 * to prevent layout thrashing, and disables itself automatically in eco tier or on touch.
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
    let pointerX = 0
    let pointerY = 0
    let isEco = getRymonVisualSnapshot().qualityTier === 'eco'

    const spotlightCollection = document.getElementsByClassName('sg-spotlight-card') as HTMLCollectionOf<HTMLElement>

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

    const unsubscribeQuality = subscribeRymonTheme(() => {
      const nextEco = getRymonVisualSnapshot().qualityTier === 'eco'
      if (nextEco && !isEco) cancelAndResetAll()
      isEco = nextEco
    })

    const onScroll = () => {
      scrollPauseUntil = performance.now() + 140
      cancelAndResetAll()
    }

    const onPointerMove = (e: PointerEvent) => {
      if (isEco || e.pointerType !== 'mouse' || performance.now() < scrollPauseUntil) return
      pointerX = e.clientX
      pointerY = e.clientY
      const target = e.target as HTMLElement | null
      const candidateTiltCard = (target?.closest?.('.sg-3d-card') as HTMLElement | null) ?? null
      pendingTiltCard = candidateTiltCard

      if (rafId) return
      const moveEpoch = tiltEpoch

      rafId = requestAnimationFrame(() => {
        rafId = 0
        if (isEco || moveEpoch !== tiltEpoch) return

        const viewH = window.innerHeight
        const len = spotlightCollection.length
        const cards: HTMLElement[] = []
        const rects: DOMRect[] = []

        // 1. Batched READ pass (prevents interleaved read/write layout thrashing)
        for (let i = 0; i < len; i++) {
          const el = spotlightCollection[i]
          cards.push(el)
          rects.push(el.getBoundingClientRect())
        }
        const tiltRect =
          pendingTiltCard && window.innerWidth > 900 && pendingTiltCard.dataset.tiltDisabled !== 'true'
            ? pendingTiltCard.getBoundingClientRect()
            : null

        // 2. Batched WRITE pass
        for (let i = 0; i < cards.length; i++) {
          const r = rects[i]
          if (r.width < 8 || r.height < 8 || r.bottom < -40 || r.top > viewH + 40) continue
          cards[i].style.setProperty('--mx', `${pointerX - r.left}px`)
          cards[i].style.setProperty('--my', `${pointerY - r.top}px`)
        }

        const nextTilt = pendingTiltCard
        if (activeTiltCard && activeTiltCard !== nextTilt) {
          resetTilt(activeTiltCard)
        }
        activeTiltCard = nextTilt
        pendingTiltCard = null

        if (!nextTilt) return
        if (!tiltRect || tiltRect.width < 16 || tiltRect.height < 16) {
          resetTilt(nextTilt)
          return
        }

        const nx = (pointerX - tiltRect.left) / tiltRect.width - 0.5
        const ny = (pointerY - tiltRect.top) / tiltRect.height - 0.5
        const maxDeg = Number(nextTilt.dataset.tiltMax) || 2.4
        const rx = (-ny * 2 * maxDeg).toFixed(2)
        const ry = (nx * 2 * maxDeg).toFixed(2)
        nextTilt.style.setProperty('--rx', `${rx}deg`)
        nextTilt.style.setProperty('--ry', `${ry}deg`)
      })
    }

    const onPointerOut = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse') return
      const leavingCard = ((e.target as HTMLElement | null)?.closest?.('.sg-3d-card') as HTMLElement | null) ?? null
      const tracked = activeTiltCard || pendingTiltCard || leavingCard
      if (!tracked) return
      const related = e.relatedTarget as Node | null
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
      unsubscribeQuality()
      cancelAndResetAll()
      window.removeEventListener('scroll', onScroll)
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerout', onPointerOut)
      window.removeEventListener('blur', onWindowBlur)
    }
  }, [])

  return null
}
