import { useEffect, useRef } from 'react'

interface CyberCoreCanvasProps {
  isDashboard?: boolean
  accentHex?: string
}

interface NodePoint {
  x: number
  y: number
  z: number
  vx: number
  vy: number
  vz: number
  size: number
  hue: 'slate' | 'ice' | 'amber' | 'silver'
}

// Low-poly geodesic vertices & edges for the 3D holographic reactor core
const PHI = (1 + Math.sqrt(5)) / 2
const RAW_VERTS: [number, number, number][] = [
  [-1, PHI, 0], [1, PHI, 0], [-1, -PHI, 0], [1, -PHI, 0],
  [0, -1, PHI], [0, 1, PHI], [0, -1, -PHI], [0, 1, -PHI],
  [PHI, 0, -1], [PHI, 0, 1], [-PHI, 0, -1], [-PHI, 0, 1],
]
const ICOSA_VERTS = RAW_VERTS.map(([x, y, z]) => {
  const len = Math.hypot(x, y, z)
  return [x / len, y / len, z / len] as [number, number, number]
})
const ICOSA_EDGES: [number, number][] = []
for (let i = 0; i < ICOSA_VERTS.length; i++) {
  for (let j = i + 1; j < ICOSA_VERTS.length; j++) {
    const d = Math.hypot(
      ICOSA_VERTS[i][0] - ICOSA_VERTS[j][0],
      ICOSA_VERTS[i][1] - ICOSA_VERTS[j][1],
      ICOSA_VERTS[i][2] - ICOSA_VERTS[j][2]
    )
    if (d < 1.15) ICOSA_EDGES.push([i, j])
  }
}

const PALETTE_MAP = {
  slate: '148, 163, 184',
  ice: '186, 230, 253',
  amber: '245, 158, 11',
  silver: '226, 232, 240',
} as const

export default function CyberCoreCanvas({
  isDashboard = false,
  accentHex = '#00f5ff',
}: CyberCoreCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const pointerRef = useRef({ x: 0, y: 0, targetX: 0, targetY: 0 })
  const isDashboardRef = useRef(isDashboard)
  const accentRef = useRef(accentHex)
  const redrawRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    isDashboardRef.current = isDashboard
    redrawRef.current?.()
  }, [isDashboard])

  useEffect(() => {
    accentRef.current = accentHex
  }, [accentHex])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d', { alpha: true })
    if (!ctx) return

    const motionQuery =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null
    const isReducedMotion = () => motionQuery?.matches ?? false
    const lowCores = typeof navigator !== 'undefined' && (navigator.hardwareConcurrency || 8) <= 4

    let width = window.innerWidth
    let height = window.innerHeight
    let dpr = 1
    let animId = 0
    let paused = document.hidden
    let scrollPauseUntil = 0
    let lastDrawTime = 0

    const resize = () => {
      width = window.innerWidth
      height = window.innerHeight
      // Keep DPR <= 1 on phones / low-core GPUs and <= 1.25 on desktop to prevent pixel fill bloat
      const rawDpr = window.devicePixelRatio || 1
      dpr = width < 900 || lowCores ? 1 : Math.min(rawDpr, 1.25)
      canvas.width = Math.floor(width * dpr)
      canvas.height = Math.floor(height * dpr)
      canvas.style.width = `${width}px`
      canvas.style.height = `${height}px`
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    }
    resize()

    const isCompact = width < 900 || lowCores
    const nodeCount = isCompact ? 14 : 26
    const nodes: NodePoint[] = Array.from({ length: nodeCount }, (_, idx) => ({
      x: (Math.random() - 0.5) * width * 1.1,
      y: (Math.random() - 0.5) * height * 1.1,
      z: Math.random() * 520 + 60,
      vx: (Math.random() - 0.5) * 0.32,
      vy: (Math.random() - 0.5) * 0.28,
      vz: (Math.random() - 0.5) * 0.4,
      size: 1.0 + (idx % 3) * 0.65,
      hue: idx % 7 === 0 ? 'amber' : idx % 3 === 0 ? 'ice' : idx % 2 === 0 ? 'silver' : 'slate',
    }))

    // Pre-allocated typed buffers avoid GC churn every frame
    const projSx = new Float32Array(nodeCount)
    const projSy = new Float32Array(nodeCount)
    const projScale = new Float32Array(nodeCount)
    const vertX = new Float32Array(ICOSA_VERTS.length)
    const vertY = new Float32Array(ICOSA_VERTS.length)
    const vertZ = new Float32Array(ICOSA_VERTS.length)

    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse') return
      pointerRef.current.targetX = (e.clientX / Math.max(1, width) - 0.5) * 2
      pointerRef.current.targetY = (e.clientY / Math.max(1, height) - 0.5) * 2
    }

    const onScroll = () => {
      // Yield canvas compositor budget while the user actively scrolls lists/tables
      scrollPauseUntil = performance.now() + 180
    }

    const onVisibility = () => {
      paused = document.hidden
    }

    const onResize = () => {
      const prevW = Math.max(1, width)
      const prevH = Math.max(1, height)
      resize()
      const sx = width / prevW
      const sy = height / prevH
      if (sx !== 1 || sy !== 1) {
        for (let i = 0; i < nodes.length; i++) {
          nodes[i].x *= sx
          nodes[i].y *= sy
        }
      }
      startOrStopLoop()
    }

    let time = 0.6

    const drawScene = (stepScale: number) => {
      time += 0.009 * stepScale
      const p = pointerRef.current
      p.x += (p.targetX - p.x) * 0.08
      p.y += (p.targetY - p.y) * 0.08

      ctx.clearRect(0, 0, width, height)

      const dashboardMode = isDashboardRef.current
      const globalAlphaScale = dashboardMode ? 0.24 : 0.62
      const camOffsetX = p.x * 20
      const camOffsetY = p.y * 14

      // 1. Subtle architectural 3D geodesic wireframe (muted titanium slate, no neon floor grid)
      const coreRadius = dashboardMode
        ? Math.min(width, height) * 0.24
        : Math.min(width, height) * (isCompact ? 0.3 : 0.28)
      const coreCenterX = dashboardMode ? width * 0.82 - camOffsetX * 0.4 : width * 0.5 - camOffsetX * 0.4
      const coreCenterY = dashboardMode ? height * 0.34 - camOffsetY * 0.3 : height * 0.45 - camOffsetY * 0.3

      const rotY = time * 0.35 + p.x * 0.35
      const rotX = time * 0.22 + p.y * 0.28
      const cosY = Math.cos(rotY)
      const sinY = Math.sin(rotY)
      const cosX = Math.cos(rotX)
      const sinX = Math.sin(rotX)

      for (let i = 0; i < ICOSA_VERTS.length; i++) {
        const [vx, vy, vz] = ICOSA_VERTS[i]
        const x1 = vx * cosY - vz * sinY
        const z1 = vx * sinY + vz * cosY
        const y2 = vy * cosX - z1 * sinX
        const z2 = vy * sinX + z1 * cosX
        const scale = 3.4 / (3.4 + z2)
        vertX[i] = coreCenterX + x1 * coreRadius * scale
        vertY[i] = coreCenterY + y2 * coreRadius * scale
        vertZ[i] = z2
      }

      ctx.save()
      const coreGlow = ctx.createRadialGradient(
        coreCenterX,
        coreCenterY,
        coreRadius * 0.1,
        coreCenterX,
        coreCenterY,
        coreRadius * 1.35
      )
      coreGlow.addColorStop(0, dashboardMode ? 'rgba(148, 163, 184, 0.04)' : 'rgba(148, 163, 184, 0.08)')
      coreGlow.addColorStop(0.6, dashboardMode ? 'rgba(15, 23, 42, 0.02)' : 'rgba(245, 158, 11, 0.03)')
      coreGlow.addColorStop(1, 'transparent')
      ctx.fillStyle = coreGlow
      ctx.beginPath()
      ctx.arc(coreCenterX, coreCenterY, coreRadius * 1.35, 0, Math.PI * 2)
      ctx.fill()

      ctx.strokeStyle = dashboardMode ? 'rgba(148, 163, 184, 0.07)' : 'rgba(148, 163, 184, 0.13)'
      ctx.lineWidth = 0.85
      ctx.setLineDash([4, 10])
      ctx.beginPath()
      ctx.ellipse(
        coreCenterX,
        coreCenterY,
        coreRadius * 1.28,
        coreRadius * 0.42,
        Math.sin(time * 0.3) * 0.25 + p.x * 0.12,
        0,
        Math.PI * 2
      )
      ctx.stroke()
      ctx.setLineDash([])

      ctx.lineWidth = dashboardMode ? 0.75 : 0.95
      for (const [a, b] of ICOSA_EDGES) {
        const depthAlpha = Math.max(0.04, 0.34 - ((vertZ[a] + vertZ[b]) * 0.5) * 0.12) * globalAlphaScale
        ctx.strokeStyle = `rgba(148, 163, 184, ${depthAlpha})`
        ctx.beginPath()
        ctx.moveTo(vertX[a], vertY[a])
        ctx.lineTo(vertX[b], vertY[b])
        ctx.stroke()
      }

      for (let i = 0; i < ICOSA_VERTS.length; i++) {
        const vAlpha = Math.max(0.1, 0.55 - vertZ[i] * 0.2) * globalAlphaScale
        ctx.fillStyle = i % 4 === 0 ? `rgba(245, 158, 11, ${vAlpha})` : `rgba(226, 232, 240, ${vAlpha})`
        ctx.beginPath()
        ctx.arc(vertX[i], vertY[i], dashboardMode ? 1.2 : 1.7, 0, Math.PI * 2)
        ctx.fill()
      }
      ctx.restore()

      // 2. Depth Spatial Nodes (static on dashboard for zero idle GPU overhead)
      const fov = 540
      const boundX = width * 0.62
      const boundY = height * 0.62
      for (let i = 0; i < nodeCount; i++) {
        const n = nodes[i]
        if (stepScale > 0) {
          n.x += n.vx * stepScale
          n.y += n.vy * stepScale
          n.z += n.vz * stepScale

          if (n.x > boundX) n.x = -boundX
          else if (n.x < -boundX) n.x = boundX
          if (n.y > boundY) n.y = -boundY
          else if (n.y < -boundY) n.y = boundY
          if (n.z > 580) n.z = 60
          else if (n.z < 60) n.z = 580
        }

        const safeZ = Math.max(60, fov + n.z)
        const scale = fov / safeZ
        projSx[i] = width * 0.5 + (n.x - camOffsetX * (n.z * 0.003)) * scale
        projSy[i] = height * 0.5 + (n.y - camOffsetY * (n.z * 0.003)) * scale
        projScale[i] = scale
      }

      const maxLinkDist = isCompact ? 85 : 120
      const maxLinkDistSq = maxLinkDist * maxLinkDist
      for (let i = 0; i < nodeCount; i++) {
        const ax = projSx[i]
        const ay = projSy[i]
        if (ax < -40 || ax > width + 40 || ay < -40 || ay > height + 40) continue

        if (!dashboardMode) {
          for (let j = i + 1; j < nodeCount; j++) {
            const dx = ax - projSx[j]
            const dy = ay - projSy[j]
            const distSq = dx * dx + dy * dy
            if (distSq < maxLinkDistSq) {
              const dist = Math.sqrt(distSq)
              const strength = (1 - dist / maxLinkDist) * 0.14 * globalAlphaScale
              ctx.strokeStyle = `rgba(${PALETTE_MAP[nodes[i].hue]}, ${strength})`
              ctx.lineWidth = 0.7
              ctx.beginPath()
              ctx.moveTo(ax, ay)
              ctx.lineTo(projSx[j], projSy[j])
              ctx.stroke()
            }
          }
        }

        const dotAlpha = Math.min(0.65, projScale[i] * 0.75) * globalAlphaScale
        ctx.fillStyle = `rgba(${PALETTE_MAP[nodes[i].hue]}, ${dotAlpha})`
        ctx.beginPath()
        ctx.arc(ax, ay, Math.max(0.8, nodes[i].size * projScale[i]), 0, Math.PI * 2)
        ctx.fill()
      }
    }

    const renderFrame = (now: number) => {
      if (isDashboardRef.current || isReducedMotion()) {
        animId = 0
        return
      }
      animId = requestAnimationFrame(renderFrame)
      if (paused || now < scrollPauseUntil) return

      // ~20 FPS ambient drift strictly on the login gateway; Dashboard stays static for zero battery drain
      if (now - lastDrawTime < 50) return
      const dtScale = lastDrawTime > 0 ? Math.min(2.5, (now - lastDrawTime) / 16.67) : 1
      lastDrawTime = now

      drawScene(dtScale)
    }

    const startOrStopLoop = () => {
      drawScene(0)
      if (isReducedMotion() || isDashboardRef.current) {
        if (animId) {
          cancelAnimationFrame(animId)
          animId = 0
        }
        return
      }
      if (!animId) {
        lastDrawTime = 0
        animId = requestAnimationFrame(renderFrame)
      }
    }

    const onMotionChange = () => {
      startOrStopLoop()
    }

    window.addEventListener('resize', onResize, { passive: true })
    window.addEventListener('pointermove', onPointerMove, { passive: true })
    window.addEventListener('scroll', onScroll, { passive: true })
    document.addEventListener('visibilitychange', onVisibility)
    if (motionQuery) {
      if (typeof motionQuery.addEventListener === 'function') {
        motionQuery.addEventListener('change', onMotionChange)
      } else if (typeof motionQuery.addListener === 'function') {
        motionQuery.addListener(onMotionChange)
      }
    }

    redrawRef.current = startOrStopLoop
    startOrStopLoop()

    return () => {
      redrawRef.current = null
      if (animId) cancelAnimationFrame(animId)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('scroll', onScroll)
      document.removeEventListener('visibilitychange', onVisibility)
      if (motionQuery) {
        if (typeof motionQuery.removeEventListener === 'function') {
          motionQuery.removeEventListener('change', onMotionChange)
        } else if (typeof motionQuery.removeListener === 'function') {
          motionQuery.removeListener(onMotionChange)
        }
      }
    }
  }, [])

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      style={{
        position: 'fixed',
        inset: 0,
        pointerEvents: 'none',
        zIndex: 0,
        opacity: 0.95,
      }}
    />
  )
}
