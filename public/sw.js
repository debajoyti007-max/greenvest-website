// RYMON GHOST CONNECT Service Worker (v4.0.0 - Game Realm Cache Busting Edition)
const CACHE_NAME = 'rymon-ghost-v4.0-game-realm'
const FONT_CACHE_NAME = 'rymon-fonts-v4.0'

const STATIC_ASSETS = [
  '/manifest.webmanifest',
  '/rymon_logo.jpg',
]

// Install: pre-cache core shell
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(STATIC_ASSETS).catch(() => {})
    })
  )
  self.skipWaiting()
})

// Activate: purge ALL old version caches (including legacy msveg-* caches)
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME && key !== FONT_CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    })
  )
  self.clients.claim()
})

// Message: allow client to trigger immediate activation of updated worker
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting()
  }
})

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET') return

  const url = new URL(request.url)

  // 1. Never intercept or cache Supabase database queries, auth, realtime, or connect API endpoints
  if (
    url.hostname.includes('supabase.co') ||
    url.pathname.startsWith('/rest/') ||
    url.pathname.startsWith('/auth/') ||
    url.pathname.startsWith('/api/') ||
    url.pathname === '/connect'
  ) {
    return
  }

  // 2. Cache Google Fonts (woff2 files from fonts.gstatic.com) - Cache First for instant rendering
  if (url.hostname === 'fonts.gstatic.com') {
    event.respondWith(
      caches.open(FONT_CACHE_NAME).then((cache) => {
        return cache.match(request).then((cachedResponse) => {
          if (cachedResponse) return cachedResponse
          return fetch(request).then((networkResponse) => {
            if (networkResponse && networkResponse.status === 200) {
              cache.put(request, networkResponse.clone())
            }
            return networkResponse
          })
        })
      })
    )
    return
  }

  // 3. Ignore other non-origin requests
  if (url.origin !== self.location.origin) return

  // 4. HTML Navigation: Always bypass HTTP & SW cache (matches no-store header in _headers)
  if (request.mode === 'navigate' || url.pathname === '/' || url.pathname.endsWith('.html')) {
    event.respondWith(
      fetch(request, { cache: 'no-store' }).catch(
        () =>
          new Response(
            '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline — RYMON StreamGuard</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#05030b;color:#f8f6fc;font-family:system-ui,sans-serif;text-align:center;padding:24px}h1{font-size:20px;margin:0 0 8px}p{color:#94a3b8;font-size:14px;margin:0}</style></head><body><main><h1>You are offline</h1><p>Reconnect to the internet and refresh RYMON StreamGuard.</p></main></body></html>',
            { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }
          )
      )
    )
    return
  }

  // 5. Immutable Content-Hashed Vite Assets (/assets/*) & Static Images:
  const isHashedAsset = url.pathname.startsWith('/assets/')
  const isImageOrMedia = /\.(webp|png|jpg|jpeg|svg|ico)$/i.test(url.pathname)

  if (isHashedAsset || isImageOrMedia) {
    event.respondWith(
      caches.match(request).then((cachedResponse) => {
        if (cachedResponse) return cachedResponse

        return fetch(request).then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200) {
            const copy = networkResponse.clone()
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy))
          }
          return networkResponse
        })
      })
    )
    return
  }

  // 6. Mutable root assets (manifest, favicon, etc.): Stale-While-Revalidate
  event.respondWith(
    caches.match(request).then((cachedResponse) => {
      const fetchPromise = fetch(request)
        .then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200) {
            const copy = networkResponse.clone()
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy))
          }
          return networkResponse
        })
        .catch(() => cachedResponse)

      return cachedResponse || fetchPromise
    })
  )
})
