const { PROXY_LOG } = require('./config');
const { ISOLATION_HEADERS, SKIP_RESPONSE_HEADERS, readBody } = require('./shared');
const { cookieHeader, storeCookies } = require('./session');
const { handleGameJoin } = require('./join');
const { proxyCache, proxyStats, inflight, CACHEABLE_HOST, proxyCacheKey, proxyCacheTtl, encodeForClient, proxyCacheGet, browserCacheControl, serveProxyHit, proxyCacheSet } = require('./proxy-cache');
const { prefetchLocations, promotePrefetch } = require('./prefetch');

const PROXY_PREFIX = '/__proxy__/';

// ASSET_LOG=1 lists every asset Roblox refuses inside a 200 batch response. The engine drops
// those silently, so a missing image otherwise leaves no trace. Ids only, never tokens.
const ASSET_LOG = process.env.ASSET_LOG === '1';
const refusedAssets = new Map();
const requestedAssets = [];
function auditBatch(requestBody, responseBody) {
  let request, response;
  try {
    request = JSON.parse(String(requestBody || '[]'));
    response = JSON.parse(responseBody.toString('utf8'));
  } catch { return; }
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

function buildProxyHeaders(req) {
  const headers = {};
  const skip = new Set([
    'host', 'origin', 'referer', 'connection', 'accept-encoding', 'cookie',
    'sec-fetch-mode', 'sec-fetch-site', 'sec-fetch-dest', 'sec-ch-ua',
    'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'service-worker',
    'content-length',
  ]);
  for (const [key, val] of Object.entries(req.headers)) {
    if (!skip.has(key.toLowerCase())) headers[key] = val;
  }
  return headers;
}

async function handleProxy(req, res, targetUrl) {
  const headers = buildProxyHeaders(req);

  let parsedTarget;
  try { parsedTarget = new URL(targetUrl); } catch {
    res.writeHead(400, ISOLATION_HEADERS);
    res.end('Invalid proxy target URL');
    return;
  }
  const isRoblox = /(^|\.)(roblox\.com|rbxcdn\.com|robloxlabs\.com)$/.test(parsedTarget.hostname);
  if (isRoblox) {
    headers['Origin'] = 'https://www.roblox.com';
    headers['Referer'] = 'https://www.roblox.com/';
    const cookies = cookieHeader();
    if (cookies) headers['Cookie'] = cookies;
    if (headers['rbx-user-agent']) {
      headers['rbx-user-agent'] = headers['rbx-user-agent']
        .replace(/Roblox\/Web\s+\w+\s+Desktop/, 'Roblox/WinInet')
        .replace(/\s*Browser\/\S+/, '');
    }
    if (headers['user-agent']) {
      headers['user-agent'] = headers['user-agent']
        .replace(/Claude\/[\d.]+\s*/, '');
    }
  } else {
    headers['Origin'] = parsedTarget.origin;
    headers['Referer'] = parsedTarget.origin + '/';
  }

  let body = null;
  if (!['GET', 'HEAD'].includes(req.method)) {
    body = await readBody(req);
    if (body.length === 0) body = undefined;
  }

  if (PROXY_LOG) console.log(`[proxy] ${req.method} ${parsedTarget.hostname}${parsedTarget.pathname}`);

  const cacheKey = proxyCacheKey(req, targetUrl, body);
  if (cacheKey) {
    const hit = proxyCacheGet(cacheKey);
    if (hit) {
      await serveProxyHit(req, res, hit, 'hit');
      if (PROXY_LOG) console.log(`[proxy] ⇒ hit ${req.method} ${parsedTarget.hostname}${parsedTarget.pathname} @${(performance.now() / 1000).toFixed(2)}s`);
      return;
    }
  }

  // Special handling for game join API — try web UA first, fallback to native
  if (isRoblox && parsedTarget.hostname === 'gamejoin.roblox.com' && req.method === 'POST') {
    try {
      await handleGameJoin(req, res, targetUrl, headers, body);
    } catch (err) {
      console.error('[gamejoin] error:', err.message);
      res.writeHead(502, ISOLATION_HEADERS);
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
        await serveProxyHit(req, res, shared, 'coalesced');
        if (PROXY_LOG) console.log(`[proxy] ⇒ coalesced ${req.method} ${parsedTarget.hostname}${parsedTarget.pathname} @${(performance.now() / 1000).toFixed(2)}s`);
        return;
      }
      // The leader did not produce a cacheable response; fall through and do our own.
    } else {
      let done;
      inflight.set(cacheKey, new Promise(resolve => { done = resolve; }));
      release = () => { inflight.delete(cacheKey); done(); };
    }
  }

  const upstreamStart = performance.now();
  try {
    const resp = await fetch(targetUrl, {
      method: req.method,
      headers,
      body,
      redirect: 'follow',
    });

    if (isRoblox) storeCookies(resp.headers.getSetCookie());

    const resHeaders = {};
    for (const [k, v] of resp.headers) {
      if (!SKIP_RESPONSE_HEADERS.has(k)) resHeaders[k] = v;
    }
    Object.assign(resHeaders, ISOLATION_HEADERS);
    if (isRoblox && req.method === 'GET' && resp.status === 200 &&
        CACHEABLE_HOST.test(parsedTarget.hostname)) {
      resHeaders['Cache-Control'] = browserCacheControl(parsedTarget.hostname);
    }
    const data = Buffer.from(await resp.arrayBuffer());

    if (PROXY_LOG || resp.status >= 400) {
      console.log(`[proxy] → ${resp.status} ${req.method} ${parsedTarget.hostname}${parsedTarget.pathname} ${Math.round(performance.now() - upstreamStart)}ms ${data.length}B ${resp.headers.get('content-encoding') || '-'} ${resp.headers.get('content-type') || '-'} @${(performance.now() / 1000).toFixed(2)}s`);
    }

    if (cacheKey) {
      let ttl = proxyCacheTtl(req.method, resp.headers);
      // Batch lookups answer 200 even when individual assets are refused (moderated). Keep
      // those for a minute only: an approval or retry should not stay stale for ten.
      if (data.includes('"errors"') && /\/v1\/(assets\/batch|users)$/.test(parsedTarget.pathname)) {
        ttl = Math.min(ttl, 60 * 1000);
      }
      proxyCacheSet(cacheKey, resp.status, resHeaders, data, ttl);
    }
    if (resp.status === 200 && req.method === 'POST' && /\/v1\/assets\/batch$/.test(parsedTarget.pathname)) {
      if (ASSET_LOG) auditBatch(body, data);
      prefetchLocations(data, headers);
    }

    const entry = cacheKey ? proxyCache.get(cacheKey) : null;
    const out = await encodeForClient(req, resHeaders, data, entry);
    resHeaders['Content-Length'] = out.length;
    res.writeHead(resp.status, resHeaders);
    res.end(out);
  } catch (err) {
    console.error('[proxy]', req.method, targetUrl, '-', err.message);
    res.writeHead(502, ISOLATION_HEADERS);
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
