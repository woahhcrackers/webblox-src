// Page side of the service worker's cross-origin relay: every request the engine makes to
// Roblox goes out through Cobalt's wisp client (cb_fetch). Holds the join, header and cache
// logic the Node server handles in node mode.
(() => {
  const udmux = new Map(); // "host:port" -> { token, pepperId, tokenGenAlgorithm }
  window.webblox = { udmux };

  const JAR_KEY = 'cobalt-cookies';
  const SESSION_DOMAINS = ['roblox.com', 'rbxcdn.com', 'robloxlabs.com'];
  const ROBLOX_HOST = /(^|\.)(roblox\.com|rbxcdn\.com|robloxlabs\.com)$/;
  const SKIP_RESPONSE_HEADERS = new Set([
    'content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'set-cookie',
    'access-control-allow-origin', 'access-control-allow-credentials', 'access-control-allow-headers',
    'access-control-allow-methods', 'access-control-expose-headers', 'cross-origin-opener-policy',
    'cross-origin-embedder-policy', 'cross-origin-resource-policy', 'strict-transport-security',
  ]);

  function hasSession() {
    try { return JSON.parse(localStorage.getItem(JAR_KEY) || '[]').some(c => c.n === '.ROBLOSECURITY'); } catch { return false; }
  }

  function storeSession(value) {
    let all = [];
    try { all = JSON.parse(localStorage.getItem(JAR_KEY) || '[]'); } catch {}
    all = all.filter(c => c.n !== '.ROBLOSECURITY');
    for (const d of SESSION_DOMAINS) {
      all.push({ n: '.ROBLOSECURITY', v: value, d, h: false, p: '/', s: true, o: true, e: 0, ss: 'none' });
    }
    localStorage.setItem(JAR_KEY, JSON.stringify(all));
  }

  // The session lives only in Cobalt's cookie jar (this origin's localStorage).
  const sessionReady = hasSession() ? Promise.resolve() : new Promise(resolve => {
    const box = document.createElement('form');
    box.style.cssText = 'position:fixed;z-index:99999;inset:0;background:#000d;color:#fff;display:flex;flex-direction:column;gap:12px;align-items:center;justify-content:center;font:14px sans-serif';
    box.innerHTML = '<div>Paste your .ROBLOSECURITY cookie value (stored only in this browser, sent only through your wisp server)</div>' +
      '<input type="password" name="c" style="width:420px;padding:8px" autocomplete="off"><button style="padding:8px 16px">Continue</button>';
    box.onsubmit = e => {
      e.preventDefault();
      const v = box.c.value.trim().replace(/^\.ROBLOSECURITY=/, '');
      if (!v) return;
      storeSession(v);
      box.remove();
      resolve();
    };
    const mount = () => document.body.appendChild(box);
    document.body ? mount() : addEventListener('DOMContentLoaded', mount);
  });

  const spoofNativeUa = headers => {
    const copy = { ...headers };
    if (copy['rbx-user-agent']) {
      copy['rbx-user-agent'] = copy['rbx-user-agent']
        .replace(/Roblox\/Web\s+\w+\s+Desktop/, 'Roblox/WinInet')
        .replace(/\s*Browser\/\S+/, '');
    }
    return copy;
  };

  // --- response cache -------------------------------------------------------------
  const cache = new Map();
  const CACHE_LIMIT = 512 * 1024 * 1024;
  const ENTRY_LIMIT = 64 * 1024 * 1024;
  let cacheBytes = 0;
  const CACHEABLE_HOST = /(^|\.)(rbxcdn\.com|assetdelivery\.roblox\.com|contentdelivery\.roblox\.com|thumbnails\.roblox\.com|assetgame\.roblox\.com|clientsettingscdn\.roblox\.com|clientsettings\.roblox\.com|users\.roblox\.com)$/i;

  async function cacheKey(method, url, body) {
    const u = new URL(url);
    if (!CACHEABLE_HOST.test(u.hostname)) return null;
    if (method === 'GET' || method === 'HEAD') return `G ${url}`;
    if (method === 'POST' && (/\/v1\/assets\/batch$/.test(u.pathname) || /\/v1\/users$/.test(u.pathname))) {
      const digest = await crypto.subtle.digest('SHA-1', body || new ArrayBuffer(0));
      return `P ${url} ${[...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')}`;
    }
    return null;
  }

  function cacheTtl(method, headers) {
    const cc = headers.get('cache-control') || '';
    const m = cc.match(/max-age=(\d+)/i);
    if (m) return Math.min(Number(m[1]), 30 * 24 * 3600) * 1000;
    if (/no-store/i.test(cc)) return 0;
    if (method === 'POST') return 10 * 60 * 1000;
    if (/no-cache/i.test(cc)) return 60 * 1000;
    return 60 * 60 * 1000;
  }

  function cacheGet(key) {
    const hit = cache.get(key);
    if (!hit) return null;
    if (hit.expires <= Date.now()) { cache.delete(key); cacheBytes -= hit.body.byteLength; return null; }
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }

  function cacheSet(key, entry, ttl) {
    if (!ttl || entry.status !== 200 || entry.body.byteLength > ENTRY_LIMIT) return;
    if (cache.has(key)) { cacheBytes -= cache.get(key).body.byteLength; cache.delete(key); }
    cache.set(key, { ...entry, expires: Date.now() + ttl });
    cacheBytes += entry.body.byteLength;
    while (cacheBytes > CACHE_LIMIT && cache.size > 1) {
      const [k, v] = cache.entries().next().value;
      cache.delete(k);
      cacheBytes -= v.body.byteLength;
    }
  }

  // --- join -----------------------------------------------------------------------
  function rememberUdmuxToken(joinScript) {
    const endpoint = joinScript && joinScript.UdmuxEndpoints && joinScript.UdmuxEndpoints[0];
    if (!endpoint || !joinScript.TokenValue) return;
    const token = Uint8Array.from(atob(joinScript.TokenValue), c => c.charCodeAt(0));
    if (token.length !== 16) return;
    udmux.set(`${endpoint.Address}:${endpoint.Port}`, {
      token, pepperId: joinScript.PepperId || 0, tokenGenAlgorithm: joinScript.TokenGenAlgorithm || 0,
    });
    console.log('[local-relay] stored join token for', `${endpoint.Address}:${endpoint.Port}`);
  }

  async function wisp(url, init) {
    const r = await cb_fetch(url, { ...init, redirect: 'follow' });
    return { status: r.status, statusText: r.statusText, headers: r.headers, body: await r.arrayBuffer() };
  }

  async function handleGameJoin(url, method, headers, body) {
    let r = await wisp(url, { method, headers, body });
    let json = null;
    try { json = JSON.parse(new TextDecoder().decode(r.body)); } catch {}

    // The web UA is refused by some places even though the native client can join them.
    const refused = r.status === 403 || (r.status === 200 && json && !json.joinScript &&
      (json.status === 6 || json.status === 12 ||
       (json.message && /permission|not allowed|playtesters|unable to join/i.test(json.message))));
    if (refused) {
      console.log('[gamejoin] retrying with native UA');
      r = await wisp(url, { method, headers: spoofNativeUa(headers), body });
      json = null;
      try { json = JSON.parse(new TextDecoder().decode(r.body)); } catch {}
      if (r.status === 200 && json && json.joinScript) {
        rememberUdmuxToken(json.joinScript);
        // Non-web joins return gameFqdn=null, which makes the engine try "https://nil:port".
        const ep = json.joinScript.UdmuxEndpoints && json.joinScript.UdmuxEndpoints[0];
        if (ep && !json.joinScript.gameFqdn) json.joinScript.gameFqdn = ep.Address;
        r.body = new TextEncoder().encode(JSON.stringify(json)).buffer;
      }
    } else if (r.status === 200 && json && json.joinScript) {
      rememberUdmuxToken(json.joinScript);
    }
    return r;
  }

  const APP_POLICY_URL = /^https:\/\/apis\.roblox\.com\/guac-v2\/v1\/bundles\/app-policy(?:[?#]|$)/;
  const APP_POLICY_OVERRIDES = { EnableWebViewSupport: true };
  function patchAppPolicy(r) {
    try {
      const policy = JSON.parse(new TextDecoder().decode(r.body));
      if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return r;
      Object.assign(policy, APP_POLICY_OVERRIDES);
      policy.ForceTheme = matchMedia('(prefers-color-scheme: dark)').matches ? 'Dark' : 'Light';
      return { ...r, body: new TextEncoder().encode(JSON.stringify(policy)).buffer };
    } catch {
      return r;
    }
  }

  // --- request --------------------------------------------------------------------
  async function upstream({ url, method, headers, body }) {
    await sessionReady;
    const target = new URL(url);
    headers = { ...headers };
    delete headers.cookie;
    delete headers['content-length'];
    delete headers.referer;
    delete headers.origin;
    const isRoblox = ROBLOX_HOST.test(target.hostname);
    if (isRoblox) {
      headers.origin = 'https://www.roblox.com';
      headers.referer = 'https://www.roblox.com/';
      Object.assign(headers, spoofNativeUa(headers));
    } else {
      headers.origin = target.origin;
      headers.referer = target.origin + '/';
    }
    if (body && !body.byteLength) body = null;

    const key = await cacheKey(method, url, body);
    if (key) {
      const hit = cacheGet(key);
      if (hit) return { status: hit.status, statusText: hit.statusText, headers: hit.headers, body: hit.body.slice(0) };
    }

    // Prefer the web join; the native-UA retry is inside handleGameJoin.
    let r = (isRoblox && target.hostname === 'gamejoin.roblox.com' && method === 'POST')
      ? await handleGameJoin(url, method, headers, body)
      : await wisp(url, { method, headers, body });
    if (r.status === 200 && APP_POLICY_URL.test(url)) r = patchAppPolicy(r);

    const resHeaders = [];
    for (const [k, v] of r.headers) if (!SKIP_RESPONSE_HEADERS.has(k)) resHeaders.push([k, v]);
    if (r.status >= 400) console.log(`[proxy] → ${r.status} ${method} ${target.hostname}${target.pathname}`);

    if (key) {
      let ttl = cacheTtl(method, r.headers);
      // Batch lookups answer 200 even when individual assets are refused; keep those briefly.
      if (/\/v1\/(assets\/batch|users)$/.test(target.pathname) &&
          new TextDecoder().decode(r.body).includes('"errors"')) ttl = Math.min(ttl, 60 * 1000);
      cacheSet(key, { status: r.status, statusText: r.statusText, headers: resHeaders, body: r.body.slice(0) }, ttl);
    }
    return { status: r.status, statusText: r.statusText, headers: resHeaders, body: r.body };
  }

  navigator.serviceWorker.addEventListener('message', async event => {
    const msg = event.data;
    if (!msg || msg.type !== 'webblox-fetch') return;
    const port = event.ports[0];
    try {
      const r = await upstream(msg);
      port.postMessage({ ok: true, ...r }, [r.body]);
    } catch (err) {
      console.error('[proxy]', msg.method, msg.url, '-', err.message || err);
      port.postMessage({ ok: false, error: String(err.message || err) });
    }
  });
})();
