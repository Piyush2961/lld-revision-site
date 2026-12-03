// Service Worker for LLD Revision Hub
// Supports offline caching and Safari/Chrome HTTP Range requests (206 Partial Content) for audio

const CACHE_NAME = 'lld-hub-v12';
const AUDIO_CACHE = 'lld-audio-v2';

// Bump when specific already-published audio assets change so offline caches refresh selectively
async function refreshUpdatedAudioAssets() {
  try {
    const audioCache = await caches.open(AUDIO_CACHE);
    await Promise.all([
      audioCache.delete('/audio/metadata.json'),
      audioCache.delete('/audio-scripts/uml.txt')
    ]);
    const hadUmlAudio = await audioCache.match('/audio/uml.mp3');
    if (hadUmlAudio) {
      const fresh = await fetch('/audio/uml.mp3?v=2', { cache: 'no-cache' });
      if (fresh && fresh.ok) {
        await audioCache.put('/audio/uml.mp3', fresh);
      }
    }
  } catch {
    // Offline during SW activation; keep existing entries until next online refresh
  }
}

const CORE_ASSETS = [
  '/',
  '/index.html',
  '/privacy.html',
  '/favicon.ico',
  '/css/style.css',
  '/js/sync-config.js',
  '/js/cloud-sync.js',
  '/js/app.js',
  '/js/audio-player.js',
  '/manifest.json',
  '/icons/favicon.svg',
  '/icons/favicon-32.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png',
  '/audio/metadata.json'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      // Add assets individually so one missing optional file never fails install
      return Promise.allSettled(
        CORE_ASSETS.map((url) => cache.add(url).catch(() => {}))
      );
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    Promise.all([
      caches.keys().then((keys) => {
        return Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME && key !== AUDIO_CACHE)
            .map((key) => caches.delete(key))
        );
      }),
      refreshUpdatedAudioAssets()
    ])
  );
  self.clients.claim();
});

// Build a proper 206 Partial Content response from a cached full 200 Response.
// Required by iOS Safari & macOS Safari for <audio> playback from Cache API.
async function handleRangeRequest(request, cachedResponse) {
  const rangeHeader = request.headers.get('range');
  const fullBuffer = await cachedResponse.arrayBuffer();
  const totalBytes = fullBuffer.byteLength;

  if (!rangeHeader) {
    return new Response(fullBuffer, {
      status: 200,
      statusText: 'OK',
      headers: {
        'Content-Type': cachedResponse.headers.get('Content-Type') || 'audio/mpeg',
        'Content-Length': String(totalBytes),
        'Accept-Ranges': 'bytes'
      }
    });
  }

  const match = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
  if (!match) {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${totalBytes}` }
    });
  }

  let start = match[1] ? parseInt(match[1], 10) : 0;
  let end = match[2] ? parseInt(match[2], 10) : totalBytes - 1;

  // Suffix byte range: bytes=-500
  if (!match[1] && match[2]) {
    const suffixLength = parseInt(match[2], 10);
    start = Math.max(0, totalBytes - suffixLength);
    end = totalBytes - 1;
  }

  end = Math.min(end, totalBytes - 1);

  if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= totalBytes) {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${totalBytes}` }
    });
  }

  const sliced = fullBuffer.slice(start, end + 1);
  return new Response(sliced, {
    status: 206,
    statusText: 'Partial Content',
    headers: {
      'Content-Type': cachedResponse.headers.get('Content-Type') || 'audio/mpeg',
      'Content-Range': `bytes ${start}-${end}/${totalBytes}`,
      'Content-Length': String(sliced.byteLength),
      'Accept-Ranges': 'bytes'
    }
  });
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // 1. Audio MP3 files: serve cached with proper 206 Range support, otherwise stream from network
  if (url.pathname.startsWith('/audio/') && url.pathname.endsWith('.mp3')) {
    event.respondWith(
      caches.open(AUDIO_CACHE).then(async (cache) => {
        const cached = await cache.match(url.pathname);
        if (cached) {
          return handleRangeRequest(request, cached);
        }
        // Not cached offline yet — let browser/Netlify handle Range streaming directly
        return fetch(request);
      })
    );
    return;
  }

  // 2. Audio scripts & metadata: cache-first with network fallback
  if (url.pathname.startsWith('/audio-scripts/') || url.pathname === '/audio/metadata.json') {
    event.respondWith(
      caches.open(AUDIO_CACHE).then(async (cache) => {
        const cached = await cache.match(request);
        if (cached) return cached;
        const response = await fetch(request);
        if (response.ok) {
          cache.put(request, response.clone());
        }
        return response;
      })
    );
    return;
  }

  // 3. HTML, CSS, JS, JSON, Icons: network-first so Netlify updates appear right away, with offline cache fallback
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response && response.ok && response.status === 200) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
        }
        return response;
      })
      .catch(async () => {
        const cached = await caches.match(request);
        if (cached) return cached;
        if (request.headers.get('accept')?.includes('text/html')) {
          return caches.match('/index.html');
        }
        return new Response('Offline', { status: 503, statusText: 'Offline' });
      })
  );
});
