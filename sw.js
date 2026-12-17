const CACHE_NAME = 'survival-llm-v3.5';
const GUIDES_CACHE_NAME = 'survival-llm-guides-v1';
const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/styles.css',
  './js/app.js',
  './js/api.js',
  './js/webgpu.js',
  './js/vendor/web-llm.js',
  './js/arch.js',
  './js/rag.js',
  './js/db.js',
  './js/emergency.js',
  './js/markdown.js',
  './js/i18n.js',
  './data/emergency_protocols.json',
  './data/guides_index.json',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

function fetchWithTimeout(request, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(request, { signal: controller.signal }).finally(() => clearTimeout(timer));
}

function isCaptivePortalResponse(urlStr, response) {
  const ct = (response.headers.get('content-type') || '').toLowerCase();
  const path = new URL(urlStr, self.location.origin).pathname.toLowerCase();
  if (
    (path.endsWith('.js') || path.endsWith('.css') || path.endsWith('.json') || path.endsWith('.webmanifest')) &&
    ct.includes('text/html')
  ) {
    return true;
  }
  return false;
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // Fetch core assets with explicit timeout & validation so an unavailable GitHub
    // or Wi-Fi captive portal NEVER corrupts or replaces a working offline cache.
    await Promise.all(
      CORE_ASSETS.map(async (assetUrl) => {
        const req = new Request(assetUrl, { cache: 'reload' });
        const res = await fetchWithTimeout(req, 8000);
        if (!res || !res.ok || isCaptivePortalResponse(assetUrl, res)) {
          throw new Error(`Échec mise en cache de ${assetUrl} (HTTP ${res ? res.status : 'timeout'})`);
        }
        await cache.put(req, res);
      })
    );
    await self.skipWaiting();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys.map((key) => {
        // CRITICAL: Only delete old 'survival-llm-v*' shell caches!
        // NEVER delete guide caches ('survival-llm-guides-*') or WebLLM caches ('webllm/*', 'tvmjs')!
        if (key.startsWith('survival-llm-v') && key !== CACHE_NAME) {
          return caches.delete(key);
        }
      })
    );
    // Claim clients silently WITHOUT forced client.navigate(), so offline/active sessions are never interrupted
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') {
    return;
  }

  const url = new URL(event.request.url);

  // Explicit reachability / update probe: bypass Service Worker cache so the app can test real GitHub availability
  if (url.searchParams.has('sw_probe') || event.request.headers.get('X-PWA-Update-Check') === '1') {
    return;
  }

  // 1. Cross-Origin WebLLM / HuggingFace / GitHub WASM requests:
  // Always serve from local CacheStorage ('webllm/model', 'webllm/config', 'webllm/wasm') with ignoreVary:true
  // if already downloaded once! Never re-download from the Internet once cached.
  if (url.origin !== self.location.origin) {
    if (
      url.hostname.includes('huggingface.co') ||
      url.hostname.includes('hf.co') ||
      url.hostname.includes('raw.githubusercontent.com')
    ) {
      event.respondWith((async () => {
        const cached = await caches.match(event.request, { ignoreVary: true, ignoreSearch: true });
        if (cached) {
          return cached;
        }
        return fetch(event.request);
      })());
    }
    return;
  }

  // 2. 100% Cache-First for ALL Same-Origin PWA assets (HTML, JS, CSS, WebLLM bundle, guides, icons)
  // Once installed, the PWA boots in 0ms from local CacheStorage with ZERO network requests!
  event.respondWith((async () => {
    const cachedResponse = await caches.match(event.request, { ignoreSearch: true, ignoreVary: true });
    if (cachedResponse) {
      return cachedResponse;
    }

    // For top-level navigation (e.g. without trailing slash or with query params),
    // immediately serve cached index.html BEFORE attempting network so Airplane Mode or dead GitHub NEVER stalls startup!
    if (event.request.mode === 'navigate') {
      const cachedIndex =
        (await caches.match('./index.html', { ignoreSearch: true, ignoreVary: true })) ||
        (await caches.match('./', { ignoreSearch: true, ignoreVary: true }));
      if (cachedIndex) {
        return cachedIndex;
      }
    }

    const isLargeGuideBundle = url.pathname.includes('/data/guides_');
    try {
      const networkResponse = await fetchWithTimeout(event.request, isLargeGuideBundle ? 30000 : 5000);
      if (networkResponse && networkResponse.status === 200 && !isCaptivePortalResponse(url.href, networkResponse)) {
        const respClone = networkResponse.clone();
        const targetCache = isLargeGuideBundle ? GUIDES_CACHE_NAME : CACHE_NAME;
        const cache = await caches.open(targetCache);
        await cache.put(event.request, respClone);
      }
      return networkResponse;
    } catch (err) {
      if (isLargeGuideBundle) {
        const fallbackGuides = await caches.match('./data/guides_index.json', { ignoreSearch: true });
        if (fallbackGuides) return fallbackGuides;
      }
      if (event.request.mode === 'navigate') {
        const fallbackIndex = await caches.match('./index.html', { ignoreSearch: true });
        if (fallbackIndex) return fallbackIndex;
      }
      throw err;
    }
  })());
});
