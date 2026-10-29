const zlib = require('zlib');
const crypto = require('crypto');
const { ISOLATION_HEADERS } = require('./shared');

// ---------------------------------------------------------------------------
// Asset response cache.
// One join issues ~950 proxied requests, and the asset lookups repeat on every reload.
// Keeping the responses in memory removes both the latency and the upstream traffic.
// ---------------------------------------------------------------------------
const proxyCache = new Map(); // key -> { status, headers, body, expires }
const PROXY_CACHE_LIMIT = 512 * 1024 * 1024;
const PROXY_ENTRY_LIMIT = 64 * 1024 * 1024;
let proxyCacheBytes = 0;
const proxyStats = { hits: 0, misses: 0, coalesced: 0, bytesServed: 0, prefetched: 0 };
// Requests for the same key that are currently on the wire to Roblox.
const inflight = new Map();

const CACHEABLE_HOST = /(^|\.)(rbxcdn\.com|assetdelivery\.roblox\.com|contentdelivery\.roblox\.com|thumbnails\.roblox\.com|assetgame\.roblox\.com|clientsettingscdn\.roblox\.com|clientsettings\.roblox\.com|users\.roblox\.com)$/i;
// Diagnostics: treat every origin as cacheable so the proxy cache and its request
// coalescing can be measured against a local upstream. Never enable it for normal use.
const PROXY_CACHE_ALL = process.env.PROXY_CACHE_ALL === '1';

function proxyCacheKey(req, targetUrl, body) {
  let parsed;
  try { parsed = new URL(targetUrl); } catch { return null; }
  if (!PROXY_CACHE_ALL && !CACHEABLE_HOST.test(parsed.hostname)) return null;
  if (req.method === 'GET' || req.method === 'HEAD') return `G ${targetUrl}`;
  // Batch lookups answer with short-lived signed URLs; the user lookup is a pure function of
  // the requested id list, and the engine re-requests it on every join (which earns a 429).
  if (req.method === 'POST' && (/\/v1\/assets\/batch$/.test(parsed.pathname) || /\/v1\/users$/.test(parsed.pathname))) {
    return `P ${targetUrl} ${crypto.createHash('sha1').update(body || Buffer.alloc(0)).digest('hex')}`;
  }
  return null;
}

function headerValue(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return headers.get(name) || '';
  return headers[name] || '';
}

function proxyCacheTtl(method, headers) {
  const cc = String(headerValue(headers, 'cache-control'));
  const m = cc.match(/max-age=(\d+)/i);
  if (m) return Math.min(Number(m[1]), 30 * 24 * 3600) * 1000;
  if (/no-store/i.test(cc)) return 0;
  // Batch asset lookups answer with short-lived signed URLs; a few minutes is safe.
  if (method === 'POST') return 10 * 60 * 1000;
  if (/no-cache/i.test(cc)) return 60 * 1000;
  return 60 * 60 * 1000;
}

// Browser-facing compression for proxied payloads. Upstream hands us decompressed bodies,
// so the compressed copy is cached alongside the raw one.
const gzipAsync = (data, opts) => new Promise((resolve, reject) => {
  zlib.gzip(data, opts, (err, out) => (err ? reject(err) : resolve(out)));
});

// Everything here crosses loopback, so compression only pays while it is cheap. A 2 MB body
// costs about a millisecond to move and roughly fifteen to gzip, so it is served as-is;
// small JSON and JS still benefit and are compressed once per cache entry.
const ENCODE_MAX = 512 * 1024;

// Runs off the event loop (the old gzipSync made every other in-flight request wait for the
// compression it was doing) and shares one job per entry.
async function encodeForClient(req, headers, data, entry) {
  if (data.length <= 64 * 1024 || data.length > ENCODE_MAX) return data;
  if (headers['content-encoding']) return data;
  if (!/\bgzip\b/.test(req.headers['accept-encoding'] || '')) return data;
  const contentType = String(headers['Content-Type'] || headers['content-type'] || '');
  if (!/json|javascript|text|xml|svg/i.test(contentType)) return data;
  let gz = entry && entry.gz;
  if (!gz) {
    if (entry && entry.gzPending) {
      gz = await entry.gzPending.catch(() => null);
    } else {
      const pending = gzipAsync(data, { level: 6 });
      if (entry) entry.gzPending = pending;
      gz = await pending.catch(err => {
        console.error('[proxy] gzip failed:', err.message);
        return null;
      });
      if (entry) {
        // A rejected promise left on the entry would fail every later request for it.
        entry.gzPending = null;
        if (gz) entry.gz = gz;
      }
    }
  }
  if (!gz) return data;
  headers['Content-Encoding'] = 'gzip';
  headers['Vary'] = 'Accept-Encoding';
  return gz;
}

function proxyCacheGet(key) {
  const hit = proxyCache.get(key);
  if (!hit) { proxyStats.misses++; return null; }
  if (hit.expires <= Date.now()) {
    proxyCache.delete(key);
    proxyCacheBytes -= hit.body.length;
    proxyStats.misses++;
    return null;
  }
  proxyCache.delete(key);
  proxyCache.set(key, hit); // refresh LRU position
  proxyStats.hits++;
  proxyStats.bytesServed += hit.body.length;
  return hit;
}

// Immutable CDN payloads (rbxcdn paths are content-addressed by hash) can be cached by the
// browser itself, so a reload stops asking this server at all.
// Diagnostics: PROXY_BROWSER_CACHE=0 keeps proxied assets out of the browser cache, so a
// repeated join measures a first visit instead of a reload.
const PROXY_BROWSER_CACHE = process.env.PROXY_BROWSER_CACHE !== '0';
function browserCacheControl(hostname) {
  if (!PROXY_BROWSER_CACHE) return 'no-store';
  if (/(^|\.)rbxcdn\.com$/i.test(hostname)) return 'public, max-age=604800, immutable';
  return 'public, max-age=86400';
}

async function serveProxyHit(req, res, hit, label) {
  const headers = { ...hit.headers, ...ISOLATION_HEADERS, 'X-Local-Cache': label };
  const out = await encodeForClient(req, headers, hit.body, hit);
  headers['Content-Length'] = out.length;
  res.writeHead(hit.status, headers);
  res.end(out);
}

function proxyCacheSet(key, status, headers, body, ttlMs) {
  if (!ttlMs || status !== 200 || !body || body.length > PROXY_ENTRY_LIMIT) return;
  if (proxyCache.has(key)) {
    proxyCacheBytes -= proxyCache.get(key).body.length;
    proxyCache.delete(key);
  }
  // Copy the headers: callers add per-response headers (Content-Encoding) afterwards and
  // must not leak them into the stored entry.
  proxyCache.set(key, { status, headers: { ...headers }, body, expires: Date.now() + ttlMs });
  proxyCacheBytes += body.length;
  while (proxyCacheBytes > PROXY_CACHE_LIMIT && proxyCache.size > 1) {
    const [oldKey, oldEntry] = proxyCache.entries().next().value;
    proxyCache.delete(oldKey);
    proxyCacheBytes -= oldEntry.body.length;
  }
}

function clearProxyCache() {
  proxyCache.clear();
  proxyCacheBytes = 0;
}

const residentMB = () => +(proxyCacheBytes / 1048576).toFixed(1);

module.exports = {
  proxyCache,
  proxyStats,
  inflight,
  CACHEABLE_HOST,
  proxyCacheKey,
  proxyCacheTtl,
  encodeForClient,
  proxyCacheGet,
  browserCacheControl,
  serveProxyHit,
  proxyCacheSet,
  clearProxyCache,
  residentMB,
};
