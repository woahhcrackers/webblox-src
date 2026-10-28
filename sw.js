self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', event => {
  const url = event.request.url;
  if (!/^https?:\/\//.test(url) || new URL(url).origin === self.location.origin) return;

  event.respondWith(proxyRequest(event.request, url));
});

async function proxyRequest(request, originalUrl) {
  try {
    const proxyUrl = self.location.origin + '/__proxy__/' + originalUrl;

    const headers = {};
    for (const [key, value] of request.headers) {
      headers[key] = value;
    }

    const init = {
      method: request.method,
      headers,
      credentials: 'omit',
    };

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      try {
        const body = await request.arrayBuffer();
        if (body.byteLength > 0) init.body = body;
      } catch {}
    }

    const resp = await fetch(proxyUrl, init);
    return resp;
  } catch (err) {
    console.error('[sw] proxy failed for', originalUrl, err);
    return new Response(JSON.stringify({ error: err.message }), {
      status: 502,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}
