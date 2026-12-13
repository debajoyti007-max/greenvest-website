import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import {
  getRymonVisualSnapshot,
  RYMON_THEME_LIST,
  setRymonQualityMode,
  setRymonTheme,
  subscribeRymonTheme,
  type RymonQualityMode,
} from '../lib/rymonTheme'

const QUALITY_OPTIONS: { id: RymonQualityMode; label: string; hint: string }[] = [
  { id: 'auto', label: 'Auto', hint: 'FPS Guard' },
  { id: 'high', label: 'High', hint: '4K Glass' },
  { id: 'balanced', label: 'Balanced', hint: '12px Blur' },
  { id: 'eco', label: 'Eco', hint: 'Max Battery' },
]

function useRymonVisuals() {
  return useSyncExternalStore(
    subscribeRymonTheme,
    getRymonVisualSnapshot,
    getRymonVisualSnapshot
  )
}

interface ThemePopupSwitcherProps {
  variant?: 'header' | 'drawer'
  onOpenChange?: (open: boolean) => void
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

export default function ThemePopupSwitcher({
  variant = 'header',
  onOpenChange,
}: ThemePopupSwitcherProps) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const backdropRef = useRef<HTMLDivElement | null>(null)
  const closeBtnRef = useRef<HTMLButtonElement | null>(null)
  const wasOpenRef = useRef(false)
  const onOpenChangeRef = useRef(onOpenChange)
  onOpenChangeRef.current = onOpenChange
  const visuals = useRymonVisuals()

  const setPopupOpen = (next: boolean) => {
    setOpen(next)
    onOpenChangeRef.current?.(next)
  }

  useEffect(() => {
    onOpenChangeRef.current?.(open)
    if (open) {
      wasOpenRef.current = true
      const raf = requestAnimationFrame(() => {
        const container = popoverRef.current
        if (!container) return
        const activeOption = container.querySelector<HTMLElement>('.sg-theme-option.is-active')
        const targetFocus = activeOption || closeBtnRef.current || container
        targetFocus.focus({ preventScroll: true })
      })
      return () => cancelAnimationFrame(raf)
    } else if (wasOpenRef.current) {
      wasOpenRef.current = false
      triggerRef.current?.focus({ preventScroll: true })
    }
  }, [open])

  useEffect(() => {
    if (!open) return

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setOpen(false)
        return
      }
      if (e.key === 'Tab' && popoverRef.current) {
        const focusables = Array.from(
          popoverRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
        ).filter((el) => el.offsetParent !== null)
        if (focusables.length === 0) return
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        const active = document.activeElement as HTMLElement | null
        if (!active || !popoverRef.current.contains(active)) {
          e.preventDefault()
          first.focus()
          return
        }
        if (e.shiftKey && active === first) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && active === last) {
          e.preventDefault()
          first.focus()
        }
      }
    }

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (
        popoverRef.current?.contains(target) ||
        triggerRef.current?.contains(target) ||
        backdropRef.current?.contains(target)
      ) {
        return
      }
      setOpen(false)
    }

    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('pointerdown', onPointerDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('pointerdown', onPointerDown)
    }
  }, [open])

  const portalContent =
    open && typeof document !== 'undefined'
      ? createPortal(
          <>
            <div
              ref={backdropRef}
              className="sg-theme-backdrop"
              onClick={() => setPopupOpen(false)}
              aria-hidden="true"
            />
            <div
              ref={popoverRef}
              role="dialog"
              aria-modal="true"
              aria-label="Appearance and Performance"
              data-variant={variant}
              className="sg-theme-popover sg-beam-card sg-modal-card"
            >
              <div className="sg-theme-pop-head">
                <div>
                  <div className="sg-theme-pop-kicker">APPEARANCE ENGINE</div>
                  <div className="sg-theme-pop-title">Console Theme</div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <span className="sg-theme-tier-badge">
                    {visuals.qualityMode === 'auto'
                      ? `AUTO · ${visuals.qualityTier.toUpperCase()}`
                      : visuals.qualityTier.toUpperCase()}
                  </span>
                  <button
                    ref={closeBtnRef}
                    type="button"
                    onClick={() => setPopupOpen(false)}
                    className="sg-theme-close-btn"
                    aria-label="Close theme switcher"
                  >
                    ✕
                  </button>
                </div>
              </div>

              <div className="sg-theme-list" role="radiogroup" aria-label="Color Theme">
                {RYMON_THEME_LIST.map((item) => {
                  const active = item.id === visuals.themeId
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => setRymonTheme(item.id)}
                      className={`sg-theme-option ${active ? 'is-active' : ''}`}
                    >
                      <span
                        className="sg-theme-swatch"
                        style={{
                          background: `linear-gradient(135deg, ${item.accentBright}, ${item.accentCore})`,
                          boxShadow: active ? `0 0 14px ${item.accentGlow}` : 'none',
                        }}
                        aria-hidden="true"
                      />
                      <span className="sg-theme-option-copy">
                        <span className="sg-theme-option-name">{item.label}</span>
                        <span className="sg-theme-option-sub">{item.subtitle}</span>
                      </span>
                      {active && (
                        <span className="sg-theme-check" aria-hidden="true">
                          ✓
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>

              <div className="sg-theme-divider" />

              <div className="sg-theme-quality-head">
                <span>Render Quality</span>
                <span className="sg-mono-num">
                  {visuals.preset.maxDpr.toFixed(2).replace(/\.00$/, '')}x DPR
                </span>
              </div>
              <div className="sg-theme-quality-grid" role="radiogroup" aria-label="Render Quality">
                {QUALITY_OPTIONS.map((q) => {
                  const active = visuals.qualityMode === q.id
                  return (
                    <button
                      key={q.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => setRymonQualityMode(q.id)}
                      className={`sg-quality-pill ${active ? 'is-active' : ''}`}
                      title={q.hint}
                    >
                      <span>{q.label}</span>
                    </button>
                  )
                })}
              </div>
            </div>
          </>,
          document.body
        )
      : null

  if (variant === 'drawer') {
    return (
      <>
        <button
          ref={triggerRef}
          type="button"
          onClick={() => setPopupOpen(!open)}
          className="sg-theme-drawer-btn"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label="Theme & Visual Quality"
        >
          <span
            className="sg-theme-trigger-orb"
            style={{
              background: `linear-gradient(135deg, ${visuals.theme.accentBright}, ${visuals.theme.accentCore})`,
              boxShadow: `0 0 12px ${visuals.theme.accentGlow}`,
            }}
            aria-hidden="true"
          />
          <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', minWidth: 0, flex: 1 }}>
            <span style={{ fontSize: '12px', fontWeight: 700, color: 'var(--text-main)' }}>
              Theme &amp; FX
            </span>
            <span style={{ fontSize: '10px', color: 'var(--accent-bright)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '100%' }}>
              {visuals.theme.label} · {visuals.qualityTier.toUpperCase()}
            </span>
          </span>
          <span className="sg-theme-drawer-chip">CHANGE</span>
        </button>
        {portalContent}
      </>
    )
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setPopupOpen(!open)}
        className="sg-theme-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="Theme & Visual Quality"
        title={`Theme: ${visuals.theme.label} (${visuals.qualityTier.toUpperCase()})`}
      >
        <span
          className="sg-theme-trigger-orb"
          style={{
            background: `linear-gradient(135deg, ${visuals.theme.accentBright}, ${visuals.theme.accentCore})`,
            boxShadow: `0 0 12px ${visuals.theme.accentGlow}`,
          }}
          aria-hidden="true"
        />
        <span className="sg-theme-trigger-label">Theme</span>
        <svg
          width="11"
          height="11"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          style={{
            transform: open ? 'rotate(180deg)' : 'rotate(0deg)',
            transition: 'transform 0.2s ease',
            opacity: 0.78,
          }}
        >
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>

      {portalContent}
    </>
  )
}
