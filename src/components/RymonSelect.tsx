import React, { useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

export interface RymonSelectOption {
  value: string
  label: string
  sublabel?: string
  badge?: string
  icon?: string
  disabled?: boolean
}

export interface RymonSelectChangeEvent {
  target: { value: string; name?: string }
  currentTarget: { value: string; name?: string }
}

export interface RymonSelectProps {
  value?: string | number
  defaultValue?: string | number
  onChange?: (e: RymonSelectChangeEvent) => void
  children?: React.ReactNode
  options?: RymonSelectOption[]
  style?: React.CSSProperties
  className?: string
  disabled?: boolean
  required?: boolean
  name?: string
  id?: string
  title?: string
  placeholder?: string
  sheetTitle?: string
  'aria-label'?: string
}

function flattenText(node: React.ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(flattenText).join('')
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return flattenText(node.props.children)
  }
  return ''
}

function extractOptionsFromChildren(children: React.ReactNode): RymonSelectOption[] {
  const result: RymonSelectOption[] = []
  const visit = (node: React.ReactNode) => {
    React.Children.forEach(node, (child) => {
      if (!React.isValidElement<Record<string, unknown>>(child)) return
      if (child.type === React.Fragment) {
        visit(child.props.children as React.ReactNode)
        return
      }
      if (child.type === 'optgroup') {
        visit(child.props.children as React.ReactNode)
        return
      }
      if (child.type === 'option') {
        const rawText = flattenText(child.props.children as React.ReactNode).replace(/\s+/g, ' ').trim()
        const rawVal = child.props.value !== undefined ? String(child.props.value) : rawText
        result.push({
          value: rawVal,
          label: rawText || rawVal,
          disabled: Boolean(child.props.disabled),
        })
      }
    })
  }
  visit(children)
  return result
}

const LEADING_ICON_RE = /^((?:\p{Extended_Pictographic}|\u200d|\ufe0f|[\u2600-\u27bf])+)\s*/u

function parseOptionDisplay(opt: RymonSelectOption): {
  icon?: string
  title: string
  badge?: string
  sublabel?: string
  isAddAction: boolean
} {
  let text = opt.label.trim()
  let icon = opt.icon
  let badge = opt.badge
  let sublabel = opt.sublabel
  const isAddAction = opt.value === '__CUSTOM__' || /^(\+|➕)\s*add\b/i.test(text)

  if (!icon) {
    const iconMatch = text.match(LEADING_ICON_RE)
    if (iconMatch?.[1]) {
      icon = iconMatch[1]
      text = text.slice(iconMatch[0].length).trim()
    }
  }

  // Strip leading placeholder dashes like "-- Choose Account --"
  const placeholderMatch = text.match(/^--\s*(.*?)\s*--$/)
  if (placeholderMatch?.[1]) {
    text = placeholderMatch[1].trim()
  }

  if (isAddAction) {
    return {
      icon: '+',
      title: text.replace(/\.{3}$/, '').replace(/\/ Type New Custom Game/i, 'New App').trim() || 'Add New App',
      badge: badge || 'NEW',
      sublabel: sublabel || 'Register an application',
      isAddAction: true,
    }
  }

  // Parse trailing "(meta • meta)" into clean title + sublabel + optional badge
  if (!badge && !sublabel) {
    const parenMatch = text.match(/^(.*?)\s*\(([^()]{1,64})\)\s*$/)
    if (parenMatch?.[1] && parenMatch?.[2]) {
      const candidateTitle = parenMatch[1].trim()
      const inner = parenMatch[2].trim()
      if (candidateTitle.length >= 1) {
        text = candidateTitle
        if (inner.includes('•')) {
          const parts = inner.split('•').map((p) => p.trim()).filter(Boolean)
          if (parts.length >= 2) {
            badge = parts[0].length <= 16 ? parts[0].toUpperCase() : undefined
            sublabel = parts.length > (badge ? 1 : 0) ? parts.slice(badge ? 1 : 0).join(' · ') : undefined
          } else {
            badge = inner
          }
        } else {
          badge = inner
            .replace(/^Primary KeyAuth App$/i, 'PRIMARY')
            .replace(/^KeyAuth App$/i, 'APP')
            .replace(/^Root Owner Only$/i, 'OWNER')
        }
      }
    }
  }

  // Clean inline " • " metadata when not already split
  if (!sublabel && text.includes(' • ')) {
    const [head, ...rest] = text.split(' • ').map((s) => s.trim()).filter(Boolean)
    if (head && rest.length > 0) {
      text = head
      sublabel = rest.join(' · ')
    }
  }

  // Strip noisy trailing stars or filler words from option labels
  text = text.replace(/\s+★\s*CUSTOM(?:\s+APP\s+RATE)?/i, () => {
    if (!badge) badge = 'CUSTOM'
    return ''
  }).trim()

  return {
    icon,
    title: text || opt.label,
    badge: badge && badge.length <= 20 ? badge : undefined,
    sublabel: sublabel || (badge && badge.length > 20 ? badge : undefined),
    isAddAction: false,
  }
}

export default function RymonSelect({
  value,
  defaultValue,
  onChange,
  children,
  options: optionsProp,
  style,
  className,
  disabled = false,
  name,
  id,
  title,
  placeholder = 'Select option',
  sheetTitle,
  'aria-label': ariaLabel,
}: RymonSelectProps) {
  const autoId = useId()
  const listboxId = `${autoId}-listbox`
  const [open, setOpen] = useState(false)
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 640 : false
  )
  const [panelPos, setPanelPos] = useState<{
    top: number
    left: number
    width: number
    maxHeight: number
    placement: 'bottom' | 'top'
  } | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)

  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  const parsedOptions = useMemo(
    () => (optionsProp ? optionsProp : extractOptionsFromChildren(children)),
    [optionsProp, children]
  )

  const currentValue = value !== undefined ? String(value) : defaultValue !== undefined ? String(defaultValue) : ''
  const selectedIndex = parsedOptions.findIndex((o) => o.value === currentValue)
  const selectedOption = selectedIndex >= 0 ? parsedOptions[selectedIndex] : parsedOptions[0]
  const selectedDisplay = selectedOption ? parseOptionDisplay(selectedOption) : null

  const updatePopoverPosition = () => {
    const mobile = typeof window !== 'undefined' ? window.innerWidth <= 640 : false
    setIsMobile(mobile)
    if (mobile || !triggerRef.current) {
      setPanelPos(null)
      return
    }
    const rect = triggerRef.current.getBoundingClientRect()
    const spaceBelow = window.innerHeight - rect.bottom - 14
    const spaceAbove = rect.top - 14
    const estHeight = Math.min(340, Math.max(120, parsedOptions.length * 52 + 20))
    const openUp = spaceBelow < Math.min(estHeight, 220) && spaceAbove > spaceBelow
    const maxHeight = Math.max(140, Math.min(360, openUp ? spaceAbove : spaceBelow))
    const width = Math.max(rect.width, 220)
    const maxLeft = Math.max(12, window.innerWidth - width - 12)
    const left = Math.max(12, Math.min(rect.left, maxLeft))
    const top = openUp ? Math.max(12, rect.top - 8) : rect.bottom + 8
    setPanelPos({ top, left, width, maxHeight, placement: openUp ? 'top' : 'bottom' })
  }

  useEffect(() => {
    if (!open) return
    setActiveIndex(selectedIndex >= 0 ? selectedIndex : 0)
    updatePopoverPosition()

    const handleResize = () => updatePopoverPosition()
    const handleScroll = (e: Event) => {
      if (panelRef.current && e.target instanceof Node && panelRef.current.contains(e.target)) return
      if (!isMobile) updatePopoverPosition()
    }
    const handlePointerDown = (e: MouseEvent | TouchEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (triggerRef.current?.contains(target)) return
      if (panelRef.current?.contains(target)) return
      setOpen(false)
    }
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setOpen(false)
        triggerRef.current?.focus({ preventScroll: true })
        return
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setActiveIndex((idx) => {
          for (let step = 1; step <= parsedOptions.length; step++) {
            const next = (idx + step) % parsedOptions.length
            if (!parsedOptions[next]?.disabled) return next
          }
          return idx
        })
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setActiveIndex((idx) => {
          for (let step = 1; step <= parsedOptions.length; step++) {
            const next = (idx - step + parsedOptions.length) % parsedOptions.length
            if (!parsedOptions[next]?.disabled) return next
          }
          return idx
        })
        return
      }
      if (e.key === 'Home') {
        e.preventDefault()
        const first = parsedOptions.findIndex((o) => !o.disabled)
        if (first >= 0) setActiveIndex(first)
        return
      }
      if (e.key === 'End') {
        e.preventDefault()
        for (let i = parsedOptions.length - 1; i >= 0; i--) {
          if (!parsedOptions[i]?.disabled) {
            setActiveIndex(i)
            break
          }
        }
        return
      }
      if (e.key === 'Enter' || e.key === ' ') {
        const chosen = parsedOptions[activeIndex]
        if (chosen && !chosen.disabled) {
          e.preventDefault()
          commitSelection(chosen.value)
        }
      }
    }

    window.addEventListener('resize', handleResize)
    window.addEventListener('scroll', handleScroll, true)
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKey, true)
    return () => {
      window.removeEventListener('resize', handleResize)
      window.removeEventListener('scroll', handleScroll, true)
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKey, true)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, parsedOptions.length, isMobile, activeIndex])

  useEffect(() => {
    if (!open || !panelRef.current) return
    const activeEl = panelRef.current.querySelector<HTMLElement>('[data-active="true"]')
    activeEl?.scrollIntoView({ block: 'nearest' })
  }, [open, activeIndex])

  const commitSelection = (nextVal: string) => {
    setOpen(false)
    if (onChange) {
      const target = { value: nextVal, name }
      onChange({ target, currentTarget: target })
    }
    triggerRef.current?.focus({ preventScroll: true })
  }

  const labelHint = sheetTitle || ariaLabel || title || 'Select Option'

  const triggerWidthStyle: React.CSSProperties = {}
  if (style?.width !== undefined) triggerWidthStyle.width = style.width
  if (style?.minWidth !== undefined) triggerWidthStyle.minWidth = style.minWidth
  if (style?.maxWidth !== undefined) triggerWidthStyle.maxWidth = style.maxWidth
  if (style?.flex !== undefined) triggerWidthStyle.flex = style.flex

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={open ? listboxId : undefined}
        aria-label={ariaLabel || title || selectedDisplay?.title || placeholder}
        disabled={disabled}
        title={title}
        className={`sg-rselect-trigger ${open ? 'is-open' : ''} ${className || ''}`}
        style={{
          ...triggerWidthStyle,
          ...(style?.padding !== undefined ? { padding: style.padding } : {}),
          ...(style?.fontSize !== undefined ? { fontSize: style.fontSize } : {}),
          ...(style?.borderRadius !== undefined ? { borderRadius: style.borderRadius } : {}),
          ...(style?.borderColor !== undefined ? { borderColor: style.borderColor } : {}),
        }}
        onClick={() => {
          if (disabled) return
          if (!open) updatePopoverPosition()
          setOpen((prev) => !prev)
        }}
      >
        <span className="sg-rselect-value">
          {selectedDisplay ? (
            <>
              {selectedDisplay.icon && (
                <span
                  className={`sg-rselect-icon-badge ${selectedDisplay.isAddAction ? 'is-add' : ''}`}
                  aria-hidden="true"
                >
                  {selectedDisplay.icon}
                </span>
              )}
              <span className="sg-rselect-value-text">{selectedDisplay.title}</span>
              {selectedDisplay.badge && (
                <span className={`sg-rselect-chip ${selectedDisplay.isAddAction ? 'is-add' : ''}`}>
                  {selectedDisplay.badge}
                </span>
              )}
            </>
          ) : (
            <span className="sg-rselect-placeholder">{placeholder}</span>
          )}
        </span>
        <svg
          className={`sg-rselect-chevron ${open ? 'is-open' : ''}`}
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className={`sg-rselect-portal ${isMobile ? 'is-mobile' : 'is-desktop'}`}
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setOpen(false)
            }}
          >
            <div
              ref={panelRef}
              id={listboxId}
              role="listbox"
              aria-label={labelHint}
              className={`sg-rselect-panel ${isMobile ? 'is-sheet' : 'is-popover'} ${
                panelPos?.placement === 'top' ? 'is-above' : ''
              }`}
              style={
                !isMobile && panelPos
                  ? {
                      position: 'fixed',
                      left: `${panelPos.left}px`,
                      width: `${panelPos.width}px`,
                      maxHeight: `${panelPos.maxHeight}px`,
                      top: panelPos.placement === 'bottom' ? `${panelPos.top}px` : undefined,
                      bottom:
                        panelPos.placement === 'top'
                          ? `${window.innerHeight - panelPos.top}px`
                          : undefined,
                    }
                  : undefined
              }
            >
              {isMobile && (
                <div className="sg-rselect-sheet-head">
                  <div className="sg-rselect-grabber" aria-hidden="true" />
                  <div className="sg-rselect-sheet-title-row">
                    <span className="sg-rselect-sheet-title">{labelHint}</span>
                    <button
                      type="button"
                      className="sg-rselect-sheet-close"
                      aria-label="Close menu"
                      onClick={() => setOpen(false)}
                    >
                      ✕
                    </button>
                  </div>
                </div>
              )}

              <div className="sg-rselect-list">
                {parsedOptions.map((opt, idx) => {
                  const isSelected = opt.value === currentValue
                  const isActive = idx === activeIndex
                  const disp = parseOptionDisplay(opt)
                  return (
                    <button
                      key={`${opt.value}-${idx}`}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      data-active={isActive ? 'true' : 'false'}
                      disabled={opt.disabled}
                      className={`sg-rselect-option ${isSelected ? 'is-selected' : ''} ${
                        isActive ? 'is-active' : ''
                      } ${disp.isAddAction ? 'is-add-action' : ''}`}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={() => {
                        if (!opt.disabled) commitSelection(opt.value)
                      }}
                    >
                      <span
                        className={`sg-rselect-opt-icon ${disp.isAddAction ? 'is-add' : ''} ${
                          isSelected ? 'is-selected' : ''
                        }`}
                        aria-hidden="true"
                      >
                        {disp.isAddAction ? (
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
                            <line x1="12" y1="5" x2="12" y2="19" />
                            <line x1="5" y1="12" x2="19" y2="12" />
                          </svg>
                        ) : (
                          disp.icon || disp.title.replace(/^@/, '').charAt(0).toUpperCase()
                        )}
                      </span>

                      <span className="sg-rselect-opt-body">
                        <span className="sg-rselect-opt-title">{disp.title}</span>
                        {disp.sublabel && <span className="sg-rselect-opt-sub">{disp.sublabel}</span>}
                      </span>

                      {disp.badge && (
                        <span className={`sg-rselect-opt-badge ${isSelected ? 'is-selected' : ''}`}>
                          {disp.badge}
                        </span>
                      )}

                      <span className={`sg-rselect-check ${isSelected ? 'is-selected' : ''}`} aria-hidden="true">
                        {isSelected ? (
                          <svg
                            width="12"
                            height="12"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="3.2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <polyline points="20 6 9 17 4 12" />
                          </svg>
                        ) : null}
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  )
}
