import { useEffect, useRef } from 'react'
import {
  getRymonVisualSnapshot,
  QUALITY_PRESETS,
  stepDownAutoQuality,
  subscribeRymonTheme,
} from '../lib/rymonTheme'

interface CyberCoreCanvasProps {
  isDashboard?: boolean
}

const STAGE_VERT_SRC = `
  attribute vec2 aPos;
  varying vec2 vUv;
  void main() {
    vUv = aPos * 0.5 + 0.5;
    gl_Position = vec4(aPos, 0.0, 1.0);
  }
`

const STAGE_FRAG_SRC = `
  #ifdef GL_FRAGMENT_PRECISION_HIGH
    precision highp float;
  #else
    precision mediump float;
  #endif

  uniform vec2 uResolution;
  uniform float uTime;
  uniform vec2 uMouse;
  uniform float uAspect;
  uniform float uQuality;
  uniform float uDim;
  uniform vec3 uAccentColor;
  uniform vec3 uSecondaryColor;
  varying vec2 vUv;

  float igNoise(vec2 coord) {
    return fract(52.9829189 * fract(dot(coord, vec2(0.06711056, 0.00583715))));
  }

  float triDither(vec2 coord) {
    return (igNoise(coord) + igNoise(coord + vec2(37.0, 17.0)) - 1.0) / 255.0;
  }

  void main() {
    vec3 col = vec3(0.016, 0.011, 0.033);
    vec2 p = (vUv - 0.5) * vec2(max(uAspect, 0.55), 1.0);

    if (uQuality < 0.5) {
      // Fast Eco Stage (low ALU cost for budget mobile & integrated GPUs)
      float horizonY = -0.07;
      float coreGlow = exp(-dot(p - vec2(0.0, horizonY), p - vec2(0.0, horizonY)) * 2.1);
      float secGlow = exp(-dot(p - vec2(0.24, 0.14), p - vec2(0.24, 0.14)) * 3.6);
      float horizonBeam = exp(-abs(p.y - horizonY) * 62.0);
      col += uAccentColor * coreGlow * 0.30;
      col += uSecondaryColor * secGlow * 0.15;
      col += mix(uAccentColor, vec3(1.0), 0.5) * horizonBeam * 0.28;
    } else {
      // Volumetric Procedural Stage: Silk Light Ribbons + Perspective Horizon Grid
      vec2 shift = vec2(-uMouse.x * 0.075, uMouse.y * 0.045);
      float horizonY = -0.07 + uMouse.y * 0.03;

      vec2 coreDelta = p - shift - vec2(0.0, horizonY + 0.04);
      float coreGlow = exp(-dot(coreDelta, coreDelta) * 2.15);
      float w1 = sin(p.x * 2.5 + uTime * 0.34 + shift.x * 3.6) * 0.105;
      float w2 = cos(p.x * 4.0 - uTime * 0.26) * 0.065;
      float ribbonA = exp(-abs(p.y - horizonY - 0.13 - w1) * 7.6);
      float ribbonB = exp(-abs(p.y - horizonY - 0.07 - w2) * 10.6);

      col += uAccentColor * coreGlow * 0.30;
      col += mix(uAccentColor, vec3(1.0), 0.22) * ribbonA * 0.20;
      col += uSecondaryColor * ribbonB * 0.23;

      // Crisp 3D perspective floor grid receding toward the horizon
      float distToHorizon = horizonY - p.y;
      if (distToHorizon > 0.002) {
        float depth = 0.26 / max(distToHorizon, 0.008);
        vec2 planeUv = vec2((p.x - shift.x * 0.5) * depth, depth + uTime * 0.32);
        vec2 cell = abs(fract(planeUv * 1.15 - 0.5) - 0.5);

        float pxSize = 1.35 / max(min(uResolution.x, uResolution.y), 1.0);
        vec2 aa = clamp(vec2(pxSize * depth * 3.8, pxSize * depth * depth * 2.4), vec2(0.008), vec2(0.45));
        float gx = (1.0 - smoothstep(0.0, aa.x, cell.x)) * (1.0 - smoothstep(0.16, 0.44, cell.x));
        float gy = (1.0 - smoothstep(0.0, aa.y, cell.y)) * (1.0 - smoothstep(0.14, 0.40, cell.y));
        float gridLine = max(gx, gy);

        float fade = exp(-depth * 0.115) * smoothstep(0.002, 0.04, distToHorizon);
        col += mix(uAccentColor, vec3(0.95), 0.32) * gridLine * fade * 0.28;
        col += uAccentColor * exp(-distToHorizon * 18.0) * 0.18;
      }

      // Crisp horizon bloom line
      float horizonBeam = exp(-abs(p.y - horizonY) * 86.0);
      col += mix(uAccentColor, vec3(1.0), 0.6) * horizonBeam * 0.32;
    }

    col *= uDim;
    col = clamp(col + triDither(gl_FragCoord.xy), 0.0, 1.0);
    gl_FragColor = vec4(col, 1.0);
  }
`

const SPARK_VERT_SRC = `
  attribute vec2 aPos;
  attribute vec4 aMeta; // x: speed, y: sizePx, z: alpha, w: phase
  uniform float uTime;
  uniform vec2 uMouse;
  uniform float uDpr;
  varying float vAlpha;

  void main() {
    float life = fract(aPos.y + uTime * aMeta.x + aMeta.w);
    float y = mix(-1.05, 1.05, life);
    float sway = sin(uTime * 0.9 + aMeta.w * 6.2831) * 0.035;
    float x = aPos.x + sway - uMouse.x * 0.03 * (0.4 + aMeta.z);
    float py = y + uMouse.y * 0.02 * (0.4 + aMeta.z);

    float fade = smoothstep(-1.05, -0.75, y) * (1.0 - smoothstep(0.68, 1.05, y));
    vAlpha = aMeta.z * fade;
    gl_Position = vec4(x, py, 0.0, 1.0);
    gl_PointSize = aMeta.y * uDpr;
  }
`

const SPARK_FRAG_SRC = `
  #ifdef GL_FRAGMENT_PRECISION_HIGH
    precision highp float;
  #else
    precision mediump float;
  #endif

  uniform vec3 uAccentColor;
  uniform float uDim;
  varying float vAlpha;

  void main() {
    vec2 c = gl_PointCoord * 2.0 - 1.0;
    float r2 = dot(c, c);
    if (r2 > 1.0) discard;
    float glow = exp(-r2 * 3.4) * (1.0 - r2);
    vec3 tint = mix(uAccentColor, vec3(1.0), 0.35);
    gl_FragColor = vec4(tint, glow * vAlpha * uDim);
  }
`

function compileShader(gl: WebGLRenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type)
  if (!shader) return null
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader)
    return null
  }
  return shader
}

function linkProgram(gl: WebGLRenderingContext, vertSrc: string, fragSrc: string): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc)
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc)
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs)
    if (fs) gl.deleteShader(fs)
    return null
  }
  const prog = gl.createProgram()
  if (!prog) {
    gl.deleteShader(vs)
    gl.deleteShader(fs)
    return null
  }
  gl.attachShader(prog, vs)
  gl.attachShader(prog, fs)
  gl.linkProgram(prog)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog)
    return null
  }
  return prog
}

export default function CyberCoreCanvas({ isDashboard = false }: CyberCoreCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const isDashboardRef = useRef(isDashboard)
  const syncModeRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    isDashboardRef.current = isDashboard
    syncModeRef.current?.()
  }, [isDashboard])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const canvas = canvasRef.current
    if (!canvas) return

    const motionQuery =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null
    let prefersReducedMotion = motionQuery?.matches ?? false

    let snapshot = getRymonVisualSnapshot()
    let width = window.innerWidth
    let height = window.innerHeight
    let dpr = Math.min(window.devicePixelRatio || 1, snapshot.preset.maxDpr)
    let rafId = 0
    let paused = document.hidden
    let scrollPauseUntil = 0
    let lastTime = performance.now()
    let lastEcoDraw = 0
    let animTimeSec = 0.8

    // FPS Watchdog state (auto-steps down tier if sustained frame time > 32ms)
    let fpsFrames = 0
    let fpsTimeSum = 0
    let warmupUntil = performance.now() + 1800

    const mouse = { x: 0, y: 0, targetX: 0, targetY: 0 }

    // ── Try Zero-Dependency WebGL2 / WebGL1 First ───────────────────────────
    interface WebGLResources {
      gl: WebGLRenderingContext
      stageProg: WebGLProgram
      sparkProg: WebGLProgram
      quadBuf: WebGLBuffer
      sparkPosBuf: WebGLBuffer
      sparkMetaBuf: WebGLBuffer
    }
    let isDisposed = false

    const tryInitWebGL = (): WebGLResources | null => {
      const ctxAttrs: WebGLContextAttributes = {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
        powerPreference: snapshot.qualityTier === 'eco' ? 'low-power' : 'high-performance',
      }
      const ctx =
        (canvas.getContext('webgl2', ctxAttrs) as WebGLRenderingContext | null) ||
        (canvas.getContext('webgl', ctxAttrs) as WebGLRenderingContext | null)
      if (!ctx) return null

      const sProg = linkProgram(ctx, STAGE_VERT_SRC, STAGE_FRAG_SRC)
      const pProg = linkProgram(ctx, SPARK_VERT_SRC, SPARK_FRAG_SRC)
      if (!sProg || !pProg) {
        if (sProg) ctx.deleteProgram(sProg)
        if (pProg) ctx.deleteProgram(pProg)
        return null
      }

      const qBuf = ctx.createBuffer()
      const pPosBuf = ctx.createBuffer()
      const pMetaBuf = ctx.createBuffer()
      if (!qBuf || !pPosBuf || !pMetaBuf) {
        if (qBuf) ctx.deleteBuffer(qBuf)
        if (pPosBuf) ctx.deleteBuffer(pPosBuf)
        if (pMetaBuf) ctx.deleteBuffer(pMetaBuf)
        ctx.deleteProgram(sProg)
        ctx.deleteProgram(pProg)
        return null
      }

      ctx.bindBuffer(ctx.ARRAY_BUFFER, qBuf)
      ctx.bufferData(ctx.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), ctx.STATIC_DRAW)

      const maxSparks = QUALITY_PRESETS.high.sparks
      const posArr = new Float32Array(maxSparks * 2)
      const metaArr = new Float32Array(maxSparks * 4)
      for (let i = 0; i < maxSparks; i++) {
        posArr[i * 2] = (Math.random() - 0.5) * 2.04
        posArr[i * 2 + 1] = Math.random()
        metaArr[i * 4] = 0.014 + Math.random() * 0.026
        metaArr[i * 4 + 1] = 4.5 + Math.random() * 8.5
        metaArr[i * 4 + 2] = 0.22 + Math.random() * 0.55
        metaArr[i * 4 + 3] = Math.random()
      }

      ctx.bindBuffer(ctx.ARRAY_BUFFER, pPosBuf)
      ctx.bufferData(ctx.ARRAY_BUFFER, posArr, ctx.STATIC_DRAW)

      ctx.bindBuffer(ctx.ARRAY_BUFFER, pMetaBuf)
      ctx.bufferData(ctx.ARRAY_BUFFER, metaArr, ctx.STATIC_DRAW)

      return {
        gl: ctx,
        stageProg: sProg,
        sparkProg: pProg,
        quadBuf: qBuf,
        sparkPosBuf: pPosBuf,
        sparkMetaBuf: pMetaBuf,
      }
    }

    const webgl = tryInitWebGL()
    const gl = webgl?.gl ?? null
    const stageProg = webgl?.stageProg ?? null
    const sparkProg = webgl?.sparkProg ?? null
    const quadBuf = webgl?.quadBuf ?? null
    const sparkPosBuf = webgl?.sparkPosBuf ?? null
    const sparkMetaBuf = webgl?.sparkMetaBuf ?? null
    const useWebGL = Boolean(webgl)

    // Cached WebGL uniform & attribute locations
    const stageLocs = webgl
      ? {
          aPos: webgl.gl.getAttribLocation(webgl.stageProg, 'aPos'),
          uResolution: webgl.gl.getUniformLocation(webgl.stageProg, 'uResolution'),
          uTime: webgl.gl.getUniformLocation(webgl.stageProg, 'uTime'),
          uMouse: webgl.gl.getUniformLocation(webgl.stageProg, 'uMouse'),
          uAspect: webgl.gl.getUniformLocation(webgl.stageProg, 'uAspect'),
          uQuality: webgl.gl.getUniformLocation(webgl.stageProg, 'uQuality'),
          uDim: webgl.gl.getUniformLocation(webgl.stageProg, 'uDim'),
          uAccentColor: webgl.gl.getUniformLocation(webgl.stageProg, 'uAccentColor'),
          uSecondaryColor: webgl.gl.getUniformLocation(webgl.stageProg, 'uSecondaryColor'),
        }
      : null

    const sparkLocs = webgl
      ? {
          aPos: webgl.gl.getAttribLocation(webgl.sparkProg, 'aPos'),
          aMeta: webgl.gl.getAttribLocation(webgl.sparkProg, 'aMeta'),
          uTime: webgl.gl.getUniformLocation(webgl.sparkProg, 'uTime'),
          uMouse: webgl.gl.getUniformLocation(webgl.sparkProg, 'uMouse'),
          uDpr: webgl.gl.getUniformLocation(webgl.sparkProg, 'uDpr'),
          uAccentColor: webgl.gl.getUniformLocation(webgl.sparkProg, 'uAccentColor'),
          uDim: webgl.gl.getUniformLocation(webgl.sparkProg, 'uDim'),
        }
      : null

    // ── Canvas2D Fallback State (Only used when WebGL is unavailable) ──────
    const ctx2d = !useWebGL ? canvas.getContext('2d', { alpha: false }) : null
    const fallbackParticles = !useWebGL
      ? Array.from({ length: QUALITY_PRESETS.high.fallbackParticles }, () => ({
          x: Math.random(),
          y: Math.random(),
          vx: (Math.random() - 0.5) * 0.0007,
          vy: -0.0004 - Math.random() * 0.0008,
          r: 1.4 + Math.random() * 2.4,
          a: 0.22 + Math.random() * 0.5,
        }))
      : []

    const resize = () => {
      width = window.innerWidth
      height = window.innerHeight
      dpr = Math.min(window.devicePixelRatio || 1, snapshot.preset.maxDpr)
      canvas.width = Math.max(1, Math.floor(width * dpr))
      canvas.height = Math.max(1, Math.floor(height * dpr))
      canvas.style.width = `${width}px`
      canvas.style.height = `${height}px`

      if (gl) {
        gl.viewport(0, 0, canvas.width, canvas.height)
      } else if (ctx2d) {
        ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0)
      }
    }
    resize()

    const renderWebGLFrame = () => {
      if (!gl || !stageProg || !sparkProg || !stageLocs || !sparkLocs) return
      const dashboardMode = isDashboardRef.current
      const dimFactor = dashboardMode ? 0.42 : 0.96
      const { rgb01, secRgb01 } = snapshot.theme

      gl.disable(gl.BLEND)
      gl.useProgram(stageProg)
      gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf)
      if (stageLocs.aPos >= 0) {
        gl.enableVertexAttribArray(stageLocs.aPos)
        gl.vertexAttribPointer(stageLocs.aPos, 2, gl.FLOAT, false, 0, 0)
      }
      gl.uniform2f(stageLocs.uResolution, canvas.width, canvas.height)
      gl.uniform1f(stageLocs.uTime, animTimeSec)
      gl.uniform2f(stageLocs.uMouse, mouse.x, mouse.y)
      gl.uniform1f(stageLocs.uAspect, width / Math.max(height, 1))
      gl.uniform1f(stageLocs.uQuality, snapshot.preset.uQuality)
      gl.uniform1f(stageLocs.uDim, dimFactor)
      gl.uniform3f(stageLocs.uAccentColor, rgb01[0], rgb01[1], rgb01[2])
      gl.uniform3f(stageLocs.uSecondaryColor, secRgb01[0], secRgb01[1], secRgb01[2])
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

      if (snapshot.preset.sparks > 0) {
        gl.enable(gl.BLEND)
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE)
        gl.useProgram(sparkProg)

        gl.bindBuffer(gl.ARRAY_BUFFER, sparkPosBuf)
        if (sparkLocs.aPos >= 0) {
          gl.enableVertexAttribArray(sparkLocs.aPos)
          gl.vertexAttribPointer(sparkLocs.aPos, 2, gl.FLOAT, false, 0, 0)
        }

        gl.bindBuffer(gl.ARRAY_BUFFER, sparkMetaBuf)
        if (sparkLocs.aMeta >= 0) {
          gl.enableVertexAttribArray(sparkLocs.aMeta)
          gl.vertexAttribPointer(sparkLocs.aMeta, 4, gl.FLOAT, false, 0, 0)
        }

        gl.uniform1f(sparkLocs.uTime, animTimeSec)
        gl.uniform2f(sparkLocs.uMouse, mouse.x, mouse.y)
        gl.uniform1f(sparkLocs.uDpr, dpr)
        gl.uniform3f(sparkLocs.uAccentColor, rgb01[0], rgb01[1], rgb01[2])
        gl.uniform1f(sparkLocs.uDim, dashboardMode ? 0.28 : 0.85)
        gl.drawArrays(gl.POINTS, 0, snapshot.preset.sparks)
        gl.disable(gl.BLEND)
      }
    }

    const renderCanvas2DFrame = (dtScale: number) => {
      if (!ctx2d) return
      const dashboardMode = isDashboardRef.current
      const dim = dashboardMode ? 0.42 : 1.0
      const rgb = snapshot.theme.rgb

      ctx2d.fillStyle = '#05030b'
      ctx2d.fillRect(0, 0, width, height)

      const gx = width * (0.5 - mouse.x * 0.05)
      const gy = height * (0.48 - mouse.y * 0.03)
      const grad = ctx2d.createRadialGradient(gx, gy, 0, gx, gy, Math.max(width, height) * 0.68)
      grad.addColorStop(0, `rgba(${rgb}, ${(0.28 * dim).toFixed(3)})`)
      grad.addColorStop(0.42, `rgba(${rgb}, ${(0.09 * dim).toFixed(3)})`)
      grad.addColorStop(1, 'rgba(5, 3, 11, 0)')
      ctx2d.fillStyle = grad
      ctx2d.fillRect(0, 0, width, height)

      const count = snapshot.preset.fallbackParticles
      for (let i = 0; i < count; i++) {
        const p = fallbackParticles[i]
        if (dtScale > 0) {
          p.x += p.vx * dtScale
          p.y += p.vy * dtScale
          if (p.y < -0.05) {
            p.y = 1.05
            p.x = Math.random()
          }
          if (p.x < -0.05) p.x = 1.05
          if (p.x > 1.05) p.x = -0.05
        }
        ctx2d.fillStyle = `rgba(${rgb}, ${(p.a * (dashboardMode ? 0.3 : 0.85)).toFixed(3)})`
        ctx2d.beginPath()
        ctx2d.arc(p.x * width, p.y * height, p.r, 0, Math.PI * 2)
        ctx2d.fill()
      }
    }

    const renderSingleFrame = (dtScale: number) => {
      if (isDisposed) return
      if (useWebGL) renderWebGLFrame()
      else renderCanvas2DFrame(dtScale)
    }

    const stepWatchdog = (rawDt: number, now: number) => {
      if (
        now < warmupUntil ||
        snapshot.qualityMode !== 'auto' ||
        snapshot.qualityTier === 'eco'
      ) {
        return
      }
      fpsFrames += 1
      fpsTimeSum += rawDt
      if (fpsFrames >= 45) {
        const avgMs = (fpsTimeSum / fpsFrames) * 1000
        fpsFrames = 0
        fpsTimeSum = 0
        if (avgMs > 32) {
          const stepped = stepDownAutoQuality()
          if (stepped) {
            warmupUntil = now + 1800
          }
        }
      }
    }

    const animate = (now: number) => {
      if (isDisposed || paused || prefersReducedMotion || isDashboardRef.current) {
        rafId = 0
        return
      }
      rafId = requestAnimationFrame(animate)
      if (now < scrollPauseUntil) return

      const rawDt = Math.max(0, (now - lastTime) * 0.001)
      stepWatchdog(rawDt, now)

      // Cap eco tier to ~30 FPS for battery preservation
      if (snapshot.qualityTier === 'eco' && now - lastEcoDraw < 30) return
      lastEcoDraw = now

      const dt = Math.min(rawDt, 0.05)
      lastTime = now
      animTimeSec += dt

      const smooth = 1 - Math.exp(-6.0 * dt)
      mouse.x += (mouse.targetX - mouse.x) * smooth
      mouse.y += (mouse.targetY - mouse.y) * smooth

      renderSingleFrame(dt * 60)
    }

    const syncLoopState = () => {
      if (isDisposed) return
      renderSingleFrame(0)
      if (prefersReducedMotion || isDashboardRef.current || paused) {
        if (rafId) {
          cancelAnimationFrame(rafId)
          rafId = 0
        }
        return
      }
      if (!rafId) {
        lastTime = performance.now()
        fpsFrames = 0
        fpsTimeSum = 0
        warmupUntil = lastTime + 1400
        rafId = requestAnimationFrame(animate)
      }
    }

    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse' || isDashboardRef.current) return
      mouse.targetX = (e.clientX / Math.max(1, width) - 0.5) * 2
      mouse.targetY = (e.clientY / Math.max(1, height) - 0.5) * 2
    }

    const onScroll = () => {
      scrollPauseUntil = performance.now() + 140
    }

    const onVisibility = () => {
      paused = document.hidden
      syncLoopState()
    }

    const onResize = () => {
      resize()
      syncLoopState()
    }

    const onMotionChange = (e: MediaQueryListEvent) => {
      prefersReducedMotion = e.matches
      syncLoopState()
    }

    const unsubscribeTheme = subscribeRymonTheme(() => {
      const next = getRymonVisualSnapshot()
      const dprChanged = next.preset.maxDpr !== snapshot.preset.maxDpr
      snapshot = next
      if (dprChanged) resize()
      renderSingleFrame(0)
    })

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

    syncModeRef.current = syncLoopState
    syncLoopState()

    return () => {
      isDisposed = true
      syncModeRef.current = null
      unsubscribeTheme()
      if (rafId) cancelAnimationFrame(rafId)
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
      if (gl) {
        if (quadBuf) gl.deleteBuffer(quadBuf)
        if (sparkPosBuf) gl.deleteBuffer(sparkPosBuf)
        if (sparkMetaBuf) gl.deleteBuffer(sparkMetaBuf)
        if (stageProg) gl.deleteProgram(stageProg)
        if (sparkProg) gl.deleteProgram(sparkProg)
      }
    }
  }, [])

  return (
    <>
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        style={{
          position: 'fixed',
          inset: 0,
          pointerEvents: 'none',
          zIndex: 0,
          display: 'block',
        }}
      />
      <div className="sg-stage-vignette" aria-hidden="true" />
      <div className="sg-stage-grain" aria-hidden="true" />
    </>
  )
}
