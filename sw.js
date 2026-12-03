// Service Worker for LLD Revision Hub
// Supports offline caching and Safari/Chrome HTTP Range requests (206 Partial Content) for audio

const CACHE_NAME = 'lld-hub-v14';
const AUDIO_CACHE = 'lld-audio-v2';

const UPDATED_AUDIO_REVISIONS = { uml: '2', composite: '2', isp: '2' };

// Bump when specific already-published audio assets change so offline caches refresh selectively
async function refreshUpdatedAudioAssets() {
  try {
    const audioCache = await caches.open(AUDIO_CACHE);
    await audioCache.delete('/audio/metadata.json');
    await Promise.all(
      Object.entries(UPDATED_AUDIO_REVISIONS).map(async ([slug, rev]) => {
        await audioCache.delete(`/audio-scripts/${slug}.txt`);
        const mp3Path = `/audio/${slug}.mp3`;
        if (await audioCache.match(mp3Path)) {
          const fresh = await fetch(`${mp3Path}?v=${rev}`, { cache: 'no-cache' });
          if (fresh && fresh.ok) {
            await audioCache.put(mp3Path, fresh);
          }
        }
      })
    );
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

function offlineHtmlResponse() {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Offline — LLD Revision Hub</title>
  <style>
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 1.5rem;
      background: #0B0B0B;
      color: #F4F3F1;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      box-sizing: border-box;
    }
    .card {
      max-width: 440px;
      width: 100%;
      background: #141413;
      border: 1px solid rgba(255, 255, 255, 0.14);
      border-radius: 10px;
      padding: 1.75rem;
      text-align: center;
    }
    .eyebrow {
      font-size: 0.72rem;
      font-weight: 600;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: #F5C451;
      margin-bottom: 0.5rem;
    }
    h1 {
      margin: 0 0 0.65rem;
      font-size: 1.35rem;
      line-height: 1.25;
    }
    p {
      margin: 0 0 1.25rem;
      font-size: 0.94rem;
      line-height: 1.55;
      color: rgba(244, 243, 241, 0.75);
    }
    .actions {
      display: flex;
      gap: 0.65rem;
      justify-content: center;
      flex-wrap: wrap;
    }
    a.btn {
      display: inline-block;
      padding: 0.62rem 1.15rem;
      border-radius: 6px;
      background: #F5C451;
      color: #0B0B0B;
      font-weight: 700;
      font-size: 0.88rem;
      text-decoration: none;
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="eyebrow">Offline Mode</div>
    <h1>Page Not Cached Offline</h1>
    <p>This lecture page has not been opened online on this device yet. Reconnect to view it, or return home to review cached modules and saved offline audio.</p>
    <div class="actions">
      <a class="btn" href="/">Back to Home</a>
    </div>
  </main>
</body>
</html>`;

  return new Response(html, {
    status: 503,
    statusText: 'Offline',
    headers: { 'Content-Type': 'text/html; charset=utf-8' }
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

  // 2. Audio scripts: cache-first with network fallback (for offline TTS fallback)
  if (url.pathname.startsWith('/audio-scripts/')) {
    event.respondWith(
      caches.open(AUDIO_CACHE).then(async (cache) => {
        const cached = await cache.match(request);
        if (cached) return cached;
        try {
          const response = await fetch(request);
          if (response && response.ok) {
            cache.put(request, response.clone());
          }
          return response;
        } catch {
          const fallback = await caches.match(request);
          return fallback || new Response('Offline', { status: 503, statusText: 'Offline' });
        }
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
        if (request.mode === 'navigate' || request.headers.get('accept')?.includes('text/html')) {
          if (url.pathname === '/' || url.pathname === '/index.html') {
            const homeCached = (await caches.match('/index.html')) || (await caches.match('/'));
            if (homeCached) return homeCached;
          }
          return offlineHtmlResponse();
        }
        return new Response('Offline', { status: 503, statusText: 'Offline' });
      })
  );
});
