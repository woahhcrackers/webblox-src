const { PROXY_LOG } = require('./config');
const { ISOLATION_HEADERS, SKIP_RESPONSE_HEADERS } = require('./shared');
const { proxyCache, proxyStats, inflight, CACHEABLE_HOST, proxyCacheTtl, browserCacheControl, proxyCacheSet } = require('./proxy-cache');

// The browser opens at most six connections to this origin, so the engine's asset downloads
// ran six at a time at ~200 ms each upstream: about thirty assets a second, whatever the line
// speed. Every asset URL is known as soon as its batch lookup answers, so the server starts
// those downloads itself, many at once, and the engine's six connections get cache hits.
const PREFETCH = process.env.PREFETCH !== '0';
const PREFETCH_CONCURRENCY = 32;
const prefetchQueue = [];
const prefetchJobs = new Map();
let prefetchActive = 0;

function prefetchHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!/^(content-type|content-length|content-encoding)$/i.test(k)) out[k] = v;
  }
  return out;
}

function prefetchLocations(data, headers) {
  if (!PREFETCH) return;
  let list;
  try { list = JSON.parse(data.toString('utf8')); } catch { return; }
  if (!Array.isArray(list)) return;
  const base = prefetchHeaders(headers);
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const urls = [];
    if (typeof item.location === 'string') urls.push(item.location);
    if (Array.isArray(item.locations)) {
      for (const loc of item.locations) if (loc && typeof loc.location === 'string') urls.push(loc.location);
    }
    for (const url of urls) {
      let host;
      try { host = new URL(url).hostname; } catch { continue; }
      if (!CACHEABLE_HOST.test(host)) continue;
      const key = `G ${url}`;
      if (proxyCache.has(key) || inflight.has(key)) continue;
      let done;
      inflight.set(key, new Promise(resolve => { done = resolve; }));
      const job = { url, host, key, headers: base, done, started: false };
      prefetchJobs.set(key, job);
      prefetchQueue.push(job);
    }
  }
  pumpPrefetch();
}

function runPrefetch(job) {
  job.started = true;
  prefetchActive++;
  (async () => {
    try {
      const resp = await fetch(job.url, { headers: job.headers, redirect: 'follow' });
      const resHeaders = {};
      for (const [k, v] of resp.headers) if (!SKIP_RESPONSE_HEADERS.has(k)) resHeaders[k] = v;
      Object.assign(resHeaders, ISOLATION_HEADERS);
      if (resp.status === 200) resHeaders['Cache-Control'] = browserCacheControl(job.host);
      const data = Buffer.from(await resp.arrayBuffer());
      proxyCacheSet(job.key, resp.status, resHeaders, data, proxyCacheTtl('GET', resp.headers));
      proxyStats.prefetched++;
      if (PROXY_LOG) console.log(`[prefetch] ${resp.status} ${job.host} ${data.length}B @${(performance.now() / 1000).toFixed(2)}s`);
    } catch {}
  })().finally(() => {
    prefetchActive--;
    prefetchJobs.delete(job.key);
    inflight.delete(job.key);
    job.done();
    pumpPrefetch();
  });
}

function pumpPrefetch() {
  while (prefetchActive < PREFETCH_CONCURRENCY && prefetchQueue.length) {
    const job = prefetchQueue.shift();
    if (!job.started) runPrefetch(job);
  }
}

// The engine asked for something still waiting in the queue: it is needed now, so it skips
// the line instead of waiting behind assets nobody has asked for yet.
function promotePrefetch(key) {
  const job = prefetchJobs.get(key);
  if (job && !job.started) runPrefetch(job);
}

module.exports = {
  prefetchLocations,
  promotePrefetch,
};
