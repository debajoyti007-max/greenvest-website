import { lazy, Suspense } from 'react'
import { BrowserRouter, Route, Routes } from 'react-router-dom'

function lazyWithRetry<T extends React.ComponentType<any>>(
  factory: () => Promise<{ default: T }>
) {
  return lazy(async () => {
    try {
      return await factory()
    } catch (error) {
      if (typeof window !== 'undefined') {
        const storageKey = 'gv_chunk_retry_' + window.location.pathname
        const hasRetried = window.sessionStorage.getItem(storageKey)
        if (!hasRetried) {
          window.sessionStorage.setItem(storageKey, '1')
          if ('caches' in window) {
            try {
              const keys = await caches.keys()
              await Promise.all(keys.map((k) => caches.delete(k)))
            } catch {}
          }
          if ('serviceWorker' in navigator) {
            try {
              const regs = await navigator.serviceWorker.getRegistrations()
              await Promise.all(regs.map((r) => r.unregister()))
            } catch {}
          }
          window.location.href = window.location.pathname + '?reload=' + Date.now()
          return new Promise<{ default: T }>(() => {})
        }
        window.sessionStorage.removeItem(storageKey)
      }
      throw error
    }
  })
}

const RymonConnect = lazyWithRetry(() => import('./pages/RymonConnect'))

const routerBasename = import.meta.env.BASE_URL.replace(/\/$/, '') || undefined

function LoadingFallback() {
  return (
    <div
      style={{
        minHeight: '100vh',
        background: 'var(--bg-void, #05030b)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        color: 'var(--accent-core, #e2c17d)',
        fontFamily: 'system-ui, -apple-system, sans-serif',
      }}
    >
      <div style={{ textAlign: 'center' }}>
        <div
          style={{
            width: '44px',
            height: '44px',
            border: '3px solid var(--accent-soft, rgba(226, 193, 125, 0.16))',
            borderTopColor: 'var(--accent-core, #e2c17d)',
            borderRadius: '50%',
            animation: 'spin 0.8s linear infinite',
            margin: '0 auto 16px',
          }}
        />
        <div
          style={{
            fontSize: '12px',
            letterSpacing: '0.22em',
            textTransform: 'uppercase',
            color: '#94a3b8',
            fontWeight: 700,
          }}
        >
          CONNECTING RYMON CORE...
        </div>
      </div>
    </div>
  )
}

export default function App() {
  return (
    <BrowserRouter basename={routerBasename}>
      <Suspense fallback={<LoadingFallback />}>
        <Routes>
          <Route path="*" element={<RymonConnect />} />
        </Routes>
      </Suspense>
    </BrowserRouter>
  )
}
