export type RymonThemeId = 'gold' | 'cobalt' | 'violet' | 'crimson' | 'silver'
export type RymonQualityTier = 'high' | 'balanced' | 'eco'
export type RymonQualityMode = 'auto' | RymonQualityTier

export interface RymonThemeConfig {
  id: RymonThemeId
  label: string
  subtitle: string
  swatch: string
  accentCore: string
  accentBright: string
  accentSecondary: string
  accentGlow: string
  accentSoft: string
  accentRim: string
  btnInk: string
  rgb: string
  rgb01: [number, number, number]
  secRgb01: [number, number, number]
}

export interface RymonQualityPreset {
  tier: RymonQualityTier
  maxDpr: number
  sparks: number
  fallbackParticles: number
  uQuality: number
}

export const RYMON_THEMES: Record<RymonThemeId, RymonThemeConfig> = {
  gold: {
    id: 'gold',
    label: 'Obsidian Gold',
    subtitle: 'Signature Executive',
    swatch: '#e2c17d',
    accentCore: '#e2c17d',
    accentBright: '#fff3d6',
    accentSecondary: '#8e55ff',
    accentGlow: 'rgba(226, 193, 125, 0.56)',
    accentSoft: 'rgba(226, 193, 125, 0.16)',
    accentRim: 'rgba(226, 193, 125, 0.44)',
    btnInk: '#08070b',
    rgb: '226, 193, 125',
    rgb01: [0.886, 0.757, 0.49],
    secRgb01: [0.557, 0.333, 1.0],
  },
  cobalt: {
    id: 'cobalt',
    label: 'Cyber Cobalt',
    subtitle: 'Tactical Telemetry',
    swatch: '#2b7fff',
    accentCore: '#2b7fff',
    accentBright: '#9fd0ff',
    accentSecondary: '#38bdf8',
    accentGlow: 'rgba(43, 127, 255, 0.6)',
    accentSoft: 'rgba(43, 127, 255, 0.18)',
    accentRim: 'rgba(43, 127, 255, 0.46)',
    btnInk: '#ffffff',
    rgb: '43, 127, 255',
    rgb01: [0.169, 0.498, 1.0],
    secRgb01: [0.22, 0.741, 0.973],
  },
  violet: {
    id: 'violet',
    label: 'Royal Violet',
    subtitle: 'Phantom Core',
    swatch: '#8e55ff',
    accentCore: '#8e55ff',
    accentBright: '#dec4ff',
    accentSecondary: '#ec4899',
    accentGlow: 'rgba(142, 85, 255, 0.6)',
    accentSoft: 'rgba(142, 85, 255, 0.18)',
    accentRim: 'rgba(142, 85, 255, 0.46)',
    btnInk: '#ffffff',
    rgb: '142, 85, 255',
    rgb01: [0.557, 0.333, 1.0],
    secRgb01: [0.925, 0.282, 0.6],
  },
  crimson: {
    id: 'crimson',
    label: 'Crimson Rose',
    subtitle: 'Kinetic Neon',
    swatch: '#ff3b9a',
    accentCore: '#ff3b9a',
    accentBright: '#ffd6eb',
    accentSecondary: '#a855f7',
    accentGlow: 'rgba(255, 59, 154, 0.56)',
    accentSoft: 'rgba(255, 59, 154, 0.16)',
    accentRim: 'rgba(255, 118, 186, 0.42)',
    btnInk: '#ffffff',
    rgb: '255, 59, 154',
    rgb01: [1.0, 0.231, 0.604],
    secRgb01: [0.659, 0.333, 0.969],
  },
  silver: {
    id: 'silver',
    label: 'Titanium Silver',
    subtitle: 'Monochrome Slate',
    swatch: '#e2e8f0',
    accentCore: '#e2e8f0',
    accentBright: '#ffffff',
    accentSecondary: '#94a3b8',
    accentGlow: 'rgba(255, 255, 255, 0.4)',
    accentSoft: 'rgba(255, 255, 255, 0.12)',
    accentRim: 'rgba(255, 255, 255, 0.34)',
    btnInk: '#050508',
    rgb: '226, 232, 240',
    rgb01: [0.886, 0.91, 0.941],
    secRgb01: [0.58, 0.639, 0.722],
  },
}

export const RYMON_THEME_LIST: RymonThemeConfig[] = [
  RYMON_THEMES.gold,
  RYMON_THEMES.cobalt,
  RYMON_THEMES.violet,
  RYMON_THEMES.crimson,
  RYMON_THEMES.silver,
]

export const QUALITY_PRESETS: Record<RymonQualityTier, RymonQualityPreset> = {
  high: {
    tier: 'high',
    maxDpr: 1.75,
    sparks: 160,
    fallbackParticles: 40,
    uQuality: 2.0,
  },
  balanced: {
    tier: 'balanced',
    maxDpr: 1.25,
    sparks: 80,
    fallbackParticles: 24,
    uQuality: 1.0,
  },
  eco: {
    tier: 'eco',
    maxDpr: 1.0,
    sparks: 36,
    fallbackParticles: 14,
    uQuality: 0.0,
  },
}

const THEME_STORAGE_KEY = 'rymon_theme_id'
const QUALITY_STORAGE_KEY = 'rymon_quality_mode'

export interface RymonVisualSnapshot {
  themeId: RymonThemeId
  theme: RymonThemeConfig
  qualityMode: RymonQualityMode
  qualityTier: RymonQualityTier
  preset: RymonQualityPreset
}

function readStorage(key: string): string | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeStorage(key: string, value: string): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(key, value)
  } catch {
    // Ignore private-mode storage failures
  }
}

/**
 * Hardware-aware initial quality tier selection so mobile/low-memory devices
 * default to responsive rendering without manual configuration.
 */
export function detectInitialQualityTier(): RymonQualityTier {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return 'balanced'
  }
  const nav = navigator as Navigator & {
    deviceMemory?: number
    connection?: { saveData?: boolean }
  }
  const mem = nav.deviceMemory ?? 8
  const cores = nav.hardwareConcurrency ?? 8
  const saveData = Boolean(nav.connection?.saveData)
  const isCoarse = window.matchMedia?.('(pointer: coarse)')?.matches ?? false

  if (saveData || mem <= 2 || cores <= 2) return 'eco'
  if (mem <= 4 || cores <= 4 || isCoarse || window.innerWidth <= 900) return 'balanced'
  return 'high'
}

function isValidThemeId(val: string | null): val is RymonThemeId {
  return Boolean(val && val in RYMON_THEMES)
}

function isValidQualityMode(val: string | null): val is RymonQualityMode {
  return val === 'auto' || val === 'high' || val === 'balanced' || val === 'eco'
}

const savedTheme = readStorage(THEME_STORAGE_KEY)
const savedQualityMode = readStorage(QUALITY_STORAGE_KEY)

let currentThemeId: RymonThemeId = isValidThemeId(savedTheme) ? savedTheme : 'gold'
let currentQualityMode: RymonQualityMode = isValidQualityMode(savedQualityMode) ? savedQualityMode : 'auto'
let currentQualityTier: RymonQualityTier =
  currentQualityMode === 'auto' ? detectInitialQualityTier() : currentQualityMode

const listeners = new Set<() => void>()

let currentSnapshot: RymonVisualSnapshot = buildSnapshot()

function buildSnapshot(): RymonVisualSnapshot {
  return {
    themeId: currentThemeId,
    theme: RYMON_THEMES[currentThemeId],
    qualityMode: currentQualityMode,
    qualityTier: currentQualityTier,
    preset: QUALITY_PRESETS[currentQualityTier],
  }
}

function applyDomAttributes(): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.dataset.theme = currentThemeId
  root.dataset.quality = currentQualityTier
}

function notify(): void {
  currentSnapshot = buildSnapshot()
  applyDomAttributes()
  listeners.forEach((fn) => fn())
}

export function initRymonTheme(): RymonVisualSnapshot {
  applyDomAttributes()
  return currentSnapshot
}

export function getRymonVisualSnapshot(): RymonVisualSnapshot {
  return currentSnapshot
}

export function setRymonTheme(themeId: RymonThemeId): void {
  if (!(themeId in RYMON_THEMES) || themeId === currentThemeId) return
  currentThemeId = themeId
  writeStorage(THEME_STORAGE_KEY, themeId)
  notify()
}

export function setRymonQualityMode(mode: RymonQualityMode): void {
  if (!isValidQualityMode(mode)) return
  const nextTier = mode === 'auto' ? detectInitialQualityTier() : mode
  if (mode === currentQualityMode && nextTier === currentQualityTier) return
  currentQualityMode = mode
  currentQualityTier = nextTier
  writeStorage(QUALITY_STORAGE_KEY, mode)
  notify()
}

/**
 * Called by the WebGL/Canvas FPS watchdog when sustained frame times exceed
 * budget in Auto mode; steps down one tier without touching user manual overrides.
 */
export function stepDownAutoQuality(): RymonQualityTier | null {
  if (currentQualityMode !== 'auto' || currentQualityTier === 'eco') return null
  const next: RymonQualityTier = currentQualityTier === 'high' ? 'balanced' : 'eco'
  currentQualityTier = next
  notify()
  return next
}

export function subscribeRymonTheme(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
