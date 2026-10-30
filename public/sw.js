// One service worker for both transports. The mode is carried in the script URL, so switching
// modes replaces the registration rather than leaving two fetch handlers fighting over the
// same requests.
//
//   ?mode=node — the Node server serves this origin. Only cross-origin requests need rewriting, to
//                /__proxy__/ on the local server. Same-origin traffic is left to the network.
//   ?mode=wisp — no server. Same-origin files come from the static host via gen/routes.json,
//                and cross-origin requests are handed to the page, which tunnels them over
//                Cobalt's wisp client (epoxy's WebSocket never opens inside a worker).
const NODE_MODE = new URL(self.location.href).searchParams.get('mode') === 'node';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

const SETTINGS_URL = /^https:\/\/apis\.roblox\.com\/webblox\/settings(?:\?|$)/;

if (!NODE_MODE) {
  self.addEventListener('fetch', event => {
    if (!SETTINGS_URL.test(event.request.url)) return;
    event.stopImmediatePropagation();
    event.respondWith(settingsReply(event.request.url));
  });
}

async function settingsReply(url) {
  const pages = await self.clients.matchAll({ type: 'window' });
  const replies = await Promise.all(pages.map(page => new Promise(resolve => {
    const ch = new MessageChannel();
    const timer = setTimeout(() => resolve(null), 2000);
    ch.port1.onmessage = e => { clearTimeout(timer); resolve(e.data); };
    page.postMessage({ type: 'webblox-settings', url }, [ch.port2]);
  })));
  const body = replies.find(Boolean);
  return new Response(body || '{"error":"no page"}', {
    status: body ? 200 : 503,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    },
  });
}

// ---------------------------------------------------------------------------
// node
// ---------------------------------------------------------------------------
if (NODE_MODE) {
  self.addEventListener('fetch', event => {
    const url = event.request.url;
    if (!/^https?:\/\//.test(url) || new URL(url).origin === self.location.origin) return;
    event.respondWith(proxyRequest(event.request, url));
  });

  async function proxyRequest(request, originalUrl) {
    try {
      const proxyUrl = self.location.origin + '/__proxy__/' + originalUrl;

      const headers = {};
      for (const [key, value] of request.headers) headers[key] = value;

      const init = { method: request.method, headers, credentials: 'same-origin' };

      if (request.method !== 'GET' && request.method !== 'HEAD') {
        try {
          const body = await request.arrayBuffer();
          if (body.byteLength > 0) init.body = body;
        } catch {}
      }

      return await fetch(proxyUrl, init);
    } catch (err) {
      console.error('[sw] proxy failed for', originalUrl, err);
      return new Response(JSON.stringify({ error: err.message }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }
}

// ---------------------------------------------------------------------------
// wisp
// ---------------------------------------------------------------------------
if (!NODE_MODE) {
  const BUILD_ID = '038e4bd621bee962e64ed84fac16608407267adc';
  const WEBCLIENT = `/${BUILD_ID}/assets/webclient/`;
  const ISOLATION = {
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cross-Origin-Resource-Policy': 'cross-origin',
  };

  let routes = null;
  const loadRoutes = () => (routes ??= fetch('/gen/routes.json').then(r => r.json()));

  function isolate(resp) {
    if (resp.type === 'opaque' || resp.type === 'opaqueredirect') return resp;
    const headers = new Headers(resp.headers);
    for (const [k, v] of Object.entries(ISOLATION)) headers.set(k, v);
    return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers });
  }

  function text(status, body, extra = {}) {
    return isolate(new Response(body, { status, headers: { 'Content-Type': 'text/plain', ...extra } }));
  }

  self.addEventListener('fetch', event => {
    const { request } = event;
    if (!/^https?:/.test(request.url)) return;
    const url = new URL(request.url);
    if (url.origin !== self.location.origin) {
      event.respondWith(relay(request));
      return;
    }
    event.respondWith(serveLocal(request, url));
  });

  async function serveLocal(request, url) {
    const pathname = decodeURIComponent(url.pathname);
    const from = target => fetch(target, { headers: request.headers }).then(isolate);

    if (pathname.startsWith('/perf-collect/')) {
      return isolate(new Response('{}', { headers: { 'Content-Type': 'application/json' } }));
    }
    if (pathname === '/' || pathname === '/games/start') return from('/index.html');

    if (pathname.startsWith(WEBCLIENT)) {
      const served = (await loadRoutes())[pathname.slice(WEBCLIENT.length)];
      return served
        ? from(served)
        : text(404, `Not found: ${pathname}`, { 'Cache-Control': 'public, max-age=60' });
    }
    if (pathname.startsWith(`/${BUILD_ID}/`)) return from('/play.roblox.com' + pathname);
    return from(request.url);
  }

  // Cobalt's wisp client only works on a page, so every cross-origin request is handed to
  // the open window (js/upstream.js).
  async function relay(request) {
    try {
      let page = null;
      for (let i = 0; i < 50 && !page; i++) {
        [page] = await self.clients.matchAll({ type: 'window' });
        if (!page) await new Promise(r => setTimeout(r, 100));
      }
      if (!page) throw new Error('no window to relay through');

      const headers = {};
      for (const [k, v] of request.headers) headers[k] = v;
      const body = request.method === 'GET' || request.method === 'HEAD' ? null : await request.arrayBuffer();

      const reply = await new Promise((resolve, reject) => {
        const ch = new MessageChannel();
        const timer = setTimeout(() => reject(new Error('upstream timed out')), 120000);
        ch.port1.onmessage = e => { clearTimeout(timer); resolve(e.data); };
        page.postMessage(
          { type: 'webblox-fetch', url: request.url, method: request.method, headers, body },
          body && body.byteLength ? [ch.port2, body] : [ch.port2]
        );
      });
      if (!reply.ok) throw new Error(reply.error);
      const empty = [101, 204, 205, 304].includes(reply.status);
      return isolate(new Response(empty ? null : reply.body, {
        status: reply.status, statusText: reply.statusText, headers: reply.headers,
      }));
    } catch (err) {
      console.error('[sw] upstream failed for', request.url, err);
      return isolate(new Response(JSON.stringify({ error: String(err.message || err) }), {
        status: 502, headers: { 'Content-Type': 'application/json' },
      }));
    }
  }
}
