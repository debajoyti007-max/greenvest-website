import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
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

export default function ThemePopupSwitcher() {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const visuals = useRymonVisuals()

  useEffect(() => {
    if (!open) return

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) {
        return
      }
      setOpen(false)
    }

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('pointerdown', onPointerDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('pointerdown', onPointerDown)
    }
  }, [open])

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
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

      {open && (
        <div
          ref={popoverRef}
          role="dialog"
          aria-label="Appearance and Performance"
          className="sg-theme-popover sg-beam-card sg-modal-card"
        >
          <div className="sg-theme-pop-head">
            <div>
              <div className="sg-theme-pop-kicker">APPEARANCE ENGINE</div>
              <div className="sg-theme-pop-title">Console Theme</div>
            </div>
            <span className="sg-theme-tier-badge">
              {visuals.qualityMode === 'auto'
                ? `AUTO · ${visuals.qualityTier.toUpperCase()}`
                : visuals.qualityTier.toUpperCase()}
            </span>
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
            <span className="sg-mono-num">{visuals.preset.maxDpr.toFixed(2).replace(/\.00$/, '')}x DPR</span>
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
      )}
    </>
  )
}
