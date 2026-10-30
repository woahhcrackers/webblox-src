const { PROXY_LOG } = require('./config');
const { ISOLATION_HEADERS, SKIP_RESPONSE_HEADERS, ROBLOX_HOST, COOKIE_HOST, CDN_ASSET_HOST, readBody, readCookie } = require('./shared');
const { clientId, markDelivered } = require('./delivered');
const { cookieHeader, storeCookies } = require('./session');
const { handleGameJoin } = require('./join');
const { proxyStats, inflight, CACHEABLE_HOST, BATCH_PATH, USERS_PATH, proxyCacheKey, proxyCacheTtl, proxyCacheGet, browserCacheControl, sendProxied, proxyCacheSet, retireServed } = require('./proxy-cache');
const { prefetchLocations, promotePrefetch } = require('./prefetch');
const upstream = require('./upstream');

const PROXY_PREFIX = '/__proxy__/';

// ASSET_LOG=1 lists every asset Roblox refuses inside a 200 batch response. The engine drops
// those silently, so a missing image otherwise leaves no trace. Ids only, never tokens.
const ASSET_LOG = process.env.ASSET_LOG === '1';
const refusedAssets = new Map();
const requestedAssets = [];
function auditBatch(request, response) {
  if (!Array.isArray(request) || !Array.isArray(response)) return;
  const byRequestId = new Map(request.map(item => [String(item.requestId), item]));
  for (const item of response) {
    if (item && !item.errors && requestedAssets.length < 20000) {
      const asked = byRequestId.get(String(item.requestId)) || {};
      const { requestId, ...fields } = asked;
      const location = item.locations?.[0] || {};
      requestedAssets.push({ ...fields, assetTypeId: item.assetTypeId, assetFormat: location.assetFormat, metadata: location.assetMetadatas || item.assetMetadatas, contentRepresentation: item.contentRepresentationSpecifier });
    }
    if (!item || !Array.isArray(item.errors) || !item.errors.length) continue;
    const asked = byRequestId.get(String(item.requestId)) || {};
    const id = asked.assetId ?? asked.assetVersionId ?? asked.contentRepresentation ?? '?';
    const error = item.errors[0];
    const key = `${id}:${error.code}`;
    const entry = refusedAssets.get(key) || { id, type: asked.assetType || item.assetTypeId || null, code: error.code, message: error.message, count: 0 };
    entry.count++;
    refusedAssets.set(key, entry);
    if (entry.count === 1) console.log(`[assets] refused id=${id} type=${entry.type} code=${error.code} ${error.message}`);
  }
}

const SKIP_REQUEST_HEADERS = new Set([
  'host', 'origin', 'referer', 'connection', 'accept-encoding', 'cookie',
  'sec-fetch-mode', 'sec-fetch-site', 'sec-fetch-dest', 'sec-ch-ua',
  'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'service-worker',
  'content-length', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer',
]);

function buildProxyHeaders(req, url, isRoblox) {
  const headers = {};
  for (const [key, val] of Object.entries(req.headers)) {
    if (!SKIP_REQUEST_HEADERS.has(key)) headers[key] = val;
  }
  if (isRoblox) {
    headers.origin = 'https://play.roblox.com';
    headers.referer = 'https://play.roblox.com/';
    const cookies = COOKIE_HOST.test(url.hostname) && cookieHeader();
    if (cookies) headers.cookie = cookies;
    if (headers['user-agent']) headers['user-agent'] = headers['user-agent'].replace(/Claude\/[\d.]+\s*/, '');
  } else {
    headers.origin = url.origin;
    headers.referer = url.origin + '/';
  }
  return headers;
}

function responseHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!SKIP_RESPONSE_HEADERS.has(k)) out[k] = v;
  }
  return out;
}

const elapsed = () => `@${(performance.now() / 1000).toFixed(2)}s`;

const APP_POLICY_URL = /^https:\/\/apis\.roblox\.com\/guac-v2\/v1\/bundles\/app-policy(?:[?#]|$)/;
const APP_POLICY_OVERRIDES = { EnableWebViewSupport: true };

async function patchAppPolicy(response, theme) {
  try {
    const policy = JSON.parse((await upstream.decode(response.body, response.encoding)).toString('utf8'));
    if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return response;
    Object.assign(policy, APP_POLICY_OVERRIDES);
    if (theme === 'Dark' || theme === 'Light') policy.ForceTheme = theme;
    const headers = { ...response.headers };
    delete headers.etag;
    return { ...response, headers, body: Buffer.from(JSON.stringify(policy)), encoding: '' };
  } catch {
    return response;
  }
}

async function readText(response) {
  try {
    return (await upstream.decode(response.body, response.encoding)).toString('utf8');
  } catch {
    return null;
  }
}

function delivered(client, url, entry) {
  markDelivered(client, url);
  if (entry) retireServed(entry);
}

async function handleProxy(req, res, targetUrl) {
  let url;
  try { url = new URL(targetUrl); } catch {
    res.writeHead(400, ISOLATION_HEADERS);
    res.end('Invalid proxy target URL');
    return;
  }
  const isRoblox = ROBLOX_HOST.test(url.hostname);
  const headers = buildProxyHeaders(req, url, isRoblox);
  const route = `${req.method} ${url.hostname}${url.pathname}`;
  const client = clientId(req);
  const isAsset = req.method === 'GET' && CDN_ASSET_HOST.test(url.hostname);

  let body;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    body = await readBody(req);
    if (!body.length) body = undefined;
  }

  if (PROXY_LOG) console.log(`[proxy] ${route}`);

  const cacheKey = proxyCacheKey(req.method, url, targetUrl, body);
  if (cacheKey) {
    const hit = proxyCacheGet(cacheKey);
    if (hit) {
      await sendProxied(req, res, hit, hit, 'hit');
      if (isAsset) delivered(client, url, hit);
      if (PROXY_LOG) console.log(`[proxy] ⇒ hit ${route} ${elapsed()}`);
      return;
    }
  }

  if (isRoblox && url.hostname === 'gamejoin.roblox.com' && req.method === 'POST') {
    try {
      await handleGameJoin(req, res, targetUrl, headers, body);
    } catch (err) {
      console.error('[gamejoin] error:', err.message);
      if (!res.headersSent) res.writeHead(502, ISOLATION_HEADERS);
      res.end('Proxy error');
    }
    return;
  }

  // A join asks for the same asset batch dozens of times at once; the engine has no
  // in-flight dedupe of its own. Let one request go upstream and make the rest wait for
  // its cache entry instead of repeating the round trip (and the 429s that follow).
  let release = null;
  if (cacheKey) {
    const pending = inflight.get(cacheKey);
    if (pending) {
      proxyStats.coalesced++;
      promotePrefetch(cacheKey);
      await pending;
      const shared = proxyCacheGet(cacheKey);
      if (shared) {
        await sendProxied(req, res, shared, shared, 'coalesced');
        if (isAsset) delivered(client, url, shared);
        if (PROXY_LOG) console.log(`[proxy] ⇒ coalesced ${route} ${elapsed()}`);
        return;
      }
    } else {
      let done;
      inflight.set(cacheKey, new Promise(resolve => { done = resolve; }));
      release = () => { inflight.delete(cacheKey); done(); };
    }
  }

  const started = performance.now();
  try {
    const up = await upstream.request(url, { method: req.method, headers, body });
    if (up.cookies.length) storeCookies(up.cookies);

    const encoding = upstream.contentEncoding(up.headers);
    const data = up.body;
    const resHeaders = responseHeaders(up.headers);
    if (isRoblox && req.method === 'GET' && up.status === 200 && CACHEABLE_HOST.test(url.hostname)) {
      resHeaders['cache-control'] = browserCacheControl(url.hostname);
    }

    if (PROXY_LOG || up.status >= 400) {
      console.log(`[proxy] → ${up.status} ${route} ${Math.round(performance.now() - started)}ms ${data.length}B ${encoding || '-'} ${up.headers['content-type'] || '-'} ${elapsed()}`);
    }

    let response = { status: up.status, headers: resHeaders, body: data, encoding };
    if (up.status === 200 && APP_POLICY_URL.test(targetUrl)) response = await patchAppPolicy(response, readCookie(req, 'webblox_theme'));
    const isBatch = up.status === 200 && req.method === 'POST' && BATCH_PATH.test(url.pathname);
    const isUsers = up.status === 200 && USERS_PATH.test(url.pathname);
    const text = isBatch || (cacheKey && isUsers) ? await readText(response) : null;
    let entry = null;
    if (cacheKey) {
      let ttl = proxyCacheTtl(req.method, up.headers);
      // Batch lookups answer 200 even when individual assets are refused (moderated). Keep
      // those for a minute only: an approval or retry should not stay stale for ten.
      if (text && text.includes('"errors"')) ttl = Math.min(ttl, 60 * 1000);
      entry = proxyCacheSet(cacheKey, response, ttl);
    }
    if (isBatch && text) {
      let json = null;
      try { json = JSON.parse(text); } catch {}
      if (json) {
        if (ASSET_LOG) {
          let asked = null;
          try { asked = JSON.parse(String(body || '[]')); } catch {}
          auditBatch(asked, json);
        }
        prefetchLocations(json, headers, client);
      }
    }

    await sendProxied(req, res, response, entry, null);
    if (isAsset && up.status === 200) delivered(client, url, entry);
  } catch (err) {
    console.error('[proxy]', route, '-', err.message);
    if (!res.headersSent) res.writeHead(502, ISOLATION_HEADERS);
    res.end('Proxy error');
  } finally {
    if (release) release();
  }
}

module.exports = {
  PROXY_PREFIX,
  handleProxy,
  ASSET_LOG,
  requestedAssets,
  refusedAssets,
};
