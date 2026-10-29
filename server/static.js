const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { PORT, BASE, PUBLIC_DIR, BUILD_ID, PLAY_DIR, ENGINE_DIR, WEBCLIENT_PREFIX, INDEX_FILE } = require('./config');
const { ISOLATION_HEADERS } = require('./shared');

// Dropped in as a preload so the 30 MB compressed engine download starts during HTML parse
// instead of after settings, locale and the join script have all been fetched.
const WASM_URL = `${WEBCLIENT_PREFIX}WebClient.wasm`;

// The page ships two transports and must know which one is live before it loads anything.
// Only the thing serving the HTML can answer that at parse time, so the Node path marks
// itself; a static host serves the file untouched and the page falls back to wisp.
const SERVER_MARKER = '<script>window.WEBLOX_SERVER=!0<\/script>';
function injectServerMarker(buf) {
  const html = buf.toString('utf8');
  const at = html.indexOf('<head>');
  if (at < 0) return buf;
  const cut = at + '<head>'.length;
  return Buffer.from(html.slice(0, cut) + SERVER_MARKER + html.slice(cut));
}

// The engine's transport block hardcodes its relay at ws://localhost:3000/local-relay. That URL
// can only work for the process that served the join: the UDMUX token map is per-process memory,
// and /local-relay is pinned to this server's own origin by ALLOWED_HOSTS. A page served from any
// other port dialled 3000, had the upgrade refused, and the join died with error 279 ("no response
// from server"). Rewrite the literal so the relay always follows the page's own origin.
const RELAY_URL_LITERAL = '"ws://localhost:3000/local-relay"';
const RELAY_URL_EXPR = '((location.protocol==="https:"?"wss://":"ws://")+location.host+"/local-relay")';
// The WHIP endpoint is hardcoded as well, and whip.js forwards every channel to a relay in
// this server. That relay must be *this* process, because the UDMUX token map is per-process. Tag the
// URL with this server's port so whip pins each session to the process that served its join.
const WHIP_URL_LITERAL = '"http://localhost:4308/whip"';

function rewriteEngineUrls(buf) {
  let text = buf.toString('utf8');
  if (!text.includes(RELAY_URL_LITERAL) && !text.includes(WHIP_URL_LITERAL)) return buf;
  text = text.split(RELAY_URL_LITERAL).join(RELAY_URL_EXPR);
  text = text.split(WHIP_URL_LITERAL).join(`"http://localhost:4308/whip?relay=${PORT}"`);
  return Buffer.from(text);
}

// Bodies this server rewrites get their own validator, so a cached copy of the file as it
// sits on disk can never be served in place of the rewritten one.
function bodyVariant(filePath) {
  if (filePath.endsWith('WebClient.js')) return '-x';
  if (filePath.endsWith('WasmPlayer.js')) return '-r';
  if (filePath === INDEX_FILE) return '-s';
  return '';
}

const MIME = {
  '.html': 'text/html',
  '.js':   'application/javascript',
  '.mjs':  'application/javascript',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.css':  'text/css',
  '.svg':  'image/svg+xml',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif':  'image/gif',
  '.webp': 'image/webp',
  '.otf':  'font/otf',
  '.ttf':  'font/ttf',
  '.woff': 'font/woff',
  '.woff2':'font/woff2',
  '.mp3':  'audio/mpeg',
  '.ogg':  'audio/ogg',
  '.wav':  'audio/wav',
  '.mp4':  'video/mp4',
  '.webm': 'video/webm',
  '.rbxm': 'application/octet-stream',
  '.rbxl': 'application/octet-stream',
  '.mesh': 'application/octet-stream',
  '.tex':  'application/octet-stream',
};

function getMime(filePath) {
  return MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

// XHR/fetch interceptor injected into WebClient.js so worker threads (pthreads)
// route cross-origin HTTP requests through the local proxy.
const XHR_INTERCEPTOR = `
(function(){
  var origin = self.location ? self.location.origin : '';
  if (!origin) try { origin = new URL(self.location.href).origin; } catch {}
  var proxyPrefix = origin + '/__proxy__/';
  function isCrossOrigin(url) {
    if (!url) return false;
    try {
      if (!/^https?:\\/\\//i.test(url)) return false;
      return new URL(url).origin !== origin;
    } catch { return false; }
  }
  if (typeof XMLHttpRequest !== 'undefined') {
    var _xhrOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function(method, url) {
      if (typeof url === 'string' && isCrossOrigin(url)) arguments[1] = proxyPrefix + url;
      return _xhrOpen.apply(this, arguments);
    };
  }
  if (typeof fetch === 'function') {
    var _fetch = self.fetch;
    self.fetch = function(input, init) {
      var url = typeof input === 'string' ? input : (input && input.url);
      if (typeof url === 'string' && isCrossOrigin(url)) {
        var newUrl = proxyPrefix + url;
        if (typeof input === 'string') arguments[0] = newUrl;
        else if (input && typeof input === 'object') arguments[0] = new Request(newUrl, input);
      }
      return _fetch.apply(self, arguments);
    };
  }
})();
`;

// ---------------------------------------------------------------------------
// Static asset serving: validators, immutable caching, gzip, in-memory LRU.
// The bundle is 162 MB (WebClient.wasm alone is 96 MB), so re-sending it on every
// page load is by far the most expensive thing this server can do.
// ---------------------------------------------------------------------------
const ENC_DIR = path.join(BASE, '.cache', 'enc');
try { fs.mkdirSync(ENC_DIR, { recursive: true }); } catch {}

// The compression cache is keyed by path + size + mtime and never evicts on its own, so an
// engine update leaves every old variant behind. Keep the newest entries under a budget.
const ENC_BUDGET = 192 * 1024 * 1024;
function pruneEncodedCache() {
  let names;
  try { names = fs.readdirSync(ENC_DIR); } catch { return; }
  const files = [];
  let total = 0;
  for (const name of names) {
    const full = path.join(ENC_DIR, name);
    try {
      const st = fs.statSync(full);
      files.push({ full, size: st.size, mtime: st.mtimeMs });
      total += st.size;
    } catch {}
  }
  if (total <= ENC_BUDGET) return;
  files.sort((a, b) => a.mtime - b.mtime);
  let removed = 0;
  let freed = 0;
  for (const f of files) {
    if (total <= ENC_BUDGET) break;
    try { fs.unlinkSync(f.full); total -= f.size; freed += f.size; removed++; } catch {}
  }
  if (removed) console.log(`[encode] pruned ${removed} stale entries (${(freed / 1048576).toFixed(1)}MB)`);
}

const COMPRESSIBLE = /\.(js|mjs|json|svg|html|css|txt|xml|map)$/i;
// Files that never change for a given build hash can be cached forever.
const VOLATILE_ASSETS = /(WasmPlayer\.js|WebFlags\.json|logo_white_1x\.png|img_set_1x_1\.png|img_set_2x_3\.png|img_set_3x_3\.png|UniversalApp\.rbxm|InExperience\.rbxm|favicon\.svg|webblox-wordmark\.png)$/i;

const fileCache = new Map(); // filePath -> { buf, etag, mtimeMs, gzip }
const FILE_CACHE_LIMIT = 64 * 1024 * 1024;
let fileCacheBytes = 0;
const assetStats = { served: 0, bytes: 0, notModified: 0, gzipHits: 0 };

function etagFor(stat) {
  return `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
}

function cacheableAsset(filePath) {
  return filePath.startsWith(ENGINE_DIR) || filePath.startsWith(PLAY_DIR);
}

let engineServeLogged = false;

function readPayload(filePath) {
  const stat = fs.statSync(filePath);
  const etag = etagFor(stat) + bodyVariant(filePath);
  const cached = fileCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.etag === etag) return cached;

  let buf = fs.readFileSync(filePath);
  if (filePath.endsWith('WebClient.js')) buf = Buffer.concat([Buffer.from(XHR_INTERCEPTOR), buf]);
  else if (filePath.endsWith('WasmPlayer.js')) {
    buf = rewriteEngineUrls(buf);
    if (!engineServeLogged) {
      engineServeLogged = true;
      console.log(`[engine] WasmPlayer.js rewritten: whip pinned to ?relay=${PORT}, relay follows page origin`);
    }
  }
  else if (filePath === INDEX_FILE) buf = injectServerMarker(buf);
  const entry = { buf, etag, mtimeMs: stat.mtimeMs, gzip: null };

  if (buf.length <= FILE_CACHE_LIMIT) {
    if (cached) fileCacheBytes -= cached.buf.length;
    fileCache.set(filePath, entry);
    fileCacheBytes += buf.length;
    while (fileCacheBytes > FILE_CACHE_LIMIT && fileCache.size > 1) {
      const [oldPath, oldEntry] = fileCache.entries().next().value;
      fileCache.delete(oldPath);
      fileCacheBytes -= oldEntry.buf.length;
    }
  }
  return entry;
}

function gzipFor(filePath, buf) {
  const cached = fileCache.get(filePath);
  if (cached && cached.buf === buf && cached.gzip) return cached.gzip;
  const key = crypto.createHash('sha1').update(filePath).digest('hex');
  const diskPath = path.join(ENC_DIR, `${key}-${buf.length}.gz`);
  let out;
  try {
    out = fs.readFileSync(diskPath);
  } catch {
    out = zlib.gzipSync(buf, { level: 6 });
    try { fs.writeFileSync(diskPath, out); } catch {}
  }
  if (cached && cached.buf === buf) cached.gzip = out;
  return out;
}

// The engine wasm is 96.6 MB, which is past Chrome's per-cache-entry limit (measured at
// ~40 MB on a stock profile), so the browser re-downloads all of it on every page load.
// Serving it pre-compressed keeps the cache entry around 31 MB: the browser can then keep
// the module, reuse its compiled code, and skip the transfer entirely on later loads.
const BIG_COMPRESSIBLE = /\.wasm$/i;
const bigEncoded = new Map(); // filePath -> { key, zstd, gzip }
const bigPending = new Set();
// The wasm is 96 MB. zstd and gzip both need the bytes, and reading the file twice put a
// ~200 MB spike on the heap for no reason; share one async read between them instead.
const bigSource = new Map(); // filePath -> { key, promise }

function loadBigSource(filePath, key) {
  const current = bigSource.get(filePath);
  if (current && current.key === key) return current.promise;
  const promise = fs.promises.readFile(filePath).then(buf => {
    const entry = bigSource.get(filePath);
    if (entry && entry.key === key) entry.promise = Promise.resolve(buf);
    return buf;
  });
  bigSource.set(filePath, { key, promise });
  return promise;
}

function statKey(stat) {
  return `${stat.size}:${Math.floor(stat.mtimeMs)}`;
}

function encodedPath(filePath, enc, key) {
  const hash = crypto.createHash('sha1').update(`${filePath}:${key}`).digest('hex');
  return path.join(ENC_DIR, `${hash}.${enc}`);
}

function bigEntry(filePath, stat) {
  const key = statKey(stat);
  let entry = bigEncoded.get(filePath);
  if (!entry || entry.key !== key) {
    entry = { key, zstd: null, gzip: null };
    bigEncoded.set(filePath, entry);
  }
  return entry;
}

// Returns the encoded buffer if it is already on disk or in memory; otherwise starts the
// compression in the background (never blocks a request) and returns null.
function ensureEncoded(filePath, enc, stat) {
  const entry = bigEntry(filePath, stat);
  if (entry[enc]) return entry[enc];
  const diskPath = encodedPath(filePath, enc, entry.key);
  try {
    const out = fs.readFileSync(diskPath);
    entry[enc] = out;
    return out;
  } catch {}
  const marker = `${diskPath}`;
  if (bigPending.has(marker)) return null;
  bigPending.add(marker);
  const started = Date.now();
  loadBigSource(filePath, entry.key)
    .then(src => new Promise((resolve, reject) => {
      const done = (err, out) => (err ? reject(err) : resolve(out));
      if (enc === 'zstd' && typeof zlib.zstdCompress === 'function') {
        zlib.zstdCompress(src, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } }, done);
      } else {
        zlib.gzip(src, { level: 6 }, done);
      }
    }))
    .then(out => {
      bigPending.delete(marker);
      const current = bigEncoded.get(filePath);
      if (current && current.key === entry.key) current[enc] = out;
      try { fs.writeFileSync(diskPath, out); } catch {}
      console.log(`[encode] ${path.basename(filePath)} ${enc} ${(out.length / 1048576).toFixed(1)}MB in ${Date.now() - started}ms`);
      // Both variants are on disk now; the 96 MB source is pure overhead from here on.
      const built = bigEncoded.get(filePath);
      if (built && built.zstd && built.gzip) bigSource.delete(filePath);
    })
    .catch(err => {
      bigPending.delete(marker);
      console.error(`[encode] ${enc} failed:`, err.message);
    });
  return null;
}

// Build the compressed wasm in the background at startup so the first join already gets
// the cacheable 31 MB copy instead of paying the 96 MB transfer.
function warmEncodedAssets() {
  const wasm = path.join(ENGINE_DIR, 'WebClient.wasm');
  let stat;
  try { stat = fs.statSync(wasm); } catch { return; }
  if (stat.size <= FILE_CACHE_LIMIT) return;
  setTimeout(() => {
    for (const enc of ['zstd', 'gzip']) {
      const body = ensureEncoded(wasm, enc, stat);
      if (body) console.log(`[encode] wasm ${enc} already built (${(body.length / 1048576).toFixed(1)}MB)`);
    }
  }, 250);
}

// Diagnostics: SERVE_LOG=1 prints every bundle file served, to see what a start actually pulls.
const SERVE_LOG = process.env.SERVE_LOG === '1';

function sendFile(req, res, filePath) {
  const stat = fs.statSync(filePath);
  if (SERVE_LOG) console.log(`[serve] ${(stat.size / 1048576).toFixed(2)}MB ${path.relative(BASE, filePath)}`);
  const mime = getMime(filePath);
  const cacheable = cacheableAsset(filePath);
  const immutable = cacheable && !VOLATILE_ASSETS.test(filePath);
  const acceptsEncoding = req.headers['accept-encoding'] || '';
  let encoding = null;
  if (BIG_COMPRESSIBLE.test(filePath) && stat.size > FILE_CACHE_LIMIT) {
    if (/\bzstd\b/.test(acceptsEncoding)) encoding = 'zstd';
    else if (/\bgzip\b/.test(acceptsEncoding)) encoding = 'gzip';
  }
  // The encoded and identity variants are different bodies, so they need different ETags.
  const variant = bodyVariant(filePath) + (encoding ? `-${encoding}` : '');
  const headers = {
    'Content-Type': mime,
    // The engine script is rewritten per process, so it must never be reused from a cache.
    'Cache-Control': filePath.endsWith('WasmPlayer.js')
      ? 'no-store'
      : immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    'ETag': `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}${variant}"`,
    'Last-Modified': stat.mtime.toUTCString(),
    ...ISOLATION_HEADERS,
  };
  let staleBundle = false;
  if (filePath === INDEX_FILE) {
    headers.Link = `<${WASM_URL}>; rel=preload; as=fetch; crossorigin`;
    const epoch = currentBundleEpoch();
    const cookie = (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${EPOCH_COOKIE}=([^;]+)`));
    if (!cookie || cookie[1] !== epoch) {
      staleBundle = true;
      headers['Clear-Site-Data'] = '"cache"';
      headers['Set-Cookie'] = `${EPOCH_COOKIE}=${epoch}; Path=/; Max-Age=31536000; SameSite=Strict`;
      console.log(`[assets] bundle changed (${epoch}); telling the browser to drop its cache`);
    }
  }

  if (!staleBundle && req.headers['if-none-match'] === headers.ETag) {
    assetStats.notModified++;
    delete headers['Content-Type'];
    if (encoding) headers.Vary = 'Accept-Encoding';
    res.writeHead(304, headers);
    res.end();
    return;
  }

  if (encoding) {
    const body = ensureEncoded(filePath, encoding, stat);
    if (body) {
      headers['Content-Encoding'] = encoding;
      headers.Vary = 'Accept-Encoding';
      headers['Accept-Ranges'] = 'none';
      headers['Content-Length'] = body.length;
      headers['X-Decoded-Length'] = stat.size;
      assetStats.served++;
      assetStats.bytes += body.length;
      assetStats.gzipHits++;
      res.writeHead(200, headers);
      res.end(body);
      return;
    }
    // First request after a cold cache: send it uncompressed while the encoded copy is built.
  }

  // Small text assets are cheap to keep in RAM and compress once.
  if (COMPRESSIBLE.test(filePath) && stat.size <= FILE_CACHE_LIMIT) {
    const entry = readPayload(filePath);
    const acceptsGzip = /\bgzip\b/.test(acceptsEncoding);
    const body = acceptsGzip ? gzipFor(filePath, entry.buf) : entry.buf;
    if (acceptsGzip) {
      headers['Content-Encoding'] = 'gzip';
      headers.Vary = 'Accept-Encoding';
      assetStats.gzipHits++;
    }
    headers['Content-Length'] = body.length;
    assetStats.served++;
    assetStats.bytes += body.length;
    res.writeHead(200, headers);
    res.end(body);
    return;
  }

  headers['Content-Length'] = stat.size;
  headers['Accept-Ranges'] = 'bytes';
  assetStats.served++;
  assetStats.bytes += stat.size;
  res.writeHead(200, headers);
  if (filePath.endsWith('WebClient.js')) res.write(XHR_INTERCEPTOR);
  fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 }).pipe(res);
}

// Some files ship under a flattened path (content/textures/ArrowCursor.png instead of
// content/textures/Cursors/KeyboardMouse/ArrowCursor.png). Index what actually exists so
// those requests can still be served.
const basenameIndex = new Map();
function indexBundle(dir, prefix = '') {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      indexBundle(full, rel);
    } else if (entry.isFile()) {
      const key = entry.name.toLowerCase();
      const list = basenameIndex.get(key);
      const record = { full, rel };
      if (list) list.push(record); else basenameIndex.set(key, [record]);
    }
  }
}

// The bundle keeps some files at a flattened or renamed path (content/textures/ArrowCursor.png
// instead of content/textures/Cursors/KeyboardMouse/ArrowCursor.png). Pick the candidate that
// shares the most trailing path segments with the requested path.
function findBySuffix(urlPath) {
  const wanted = urlPath.split('/').filter(Boolean).map(s => s.toLowerCase());
  if (!wanted.length) return null;
  const candidates = basenameIndex.get(wanted[wanted.length - 1]);
  if (!candidates || !candidates.length) return null;
  let best = null;
  let bestScore = -1;
  for (const record of candidates) {
    const have = record.rel.split('/').map(s => s.toLowerCase());
    let score = 0;
    while (score < have.length && score < wanted.length &&
           have[have.length - 1 - score] === wanted[wanted.length - 1 - score]) score++;
    if (score > bestScore) { bestScore = score; best = record; }
  }
  // One shared segment is just the filename; require the parent directory to agree too
  // unless the filename is unique in the bundle.
  if (bestScore >= 2 || (bestScore >= 1 && candidates.length === 1)) {
    if (basenameFallbacks.size < 200) basenameFallbacks.add(urlPath);
    return best.full;
  }
  return null;
}
indexBundle(ENGINE_DIR);
indexBundle(path.join(PLAY_DIR, BUILD_ID, 'assets', 'webclient'));

const missingAssetLog = new Set();

// The bundle's metadata table was generated for a different file set: a few files on disk
// differ in size, and the engine refuses to use any asset whose size disagrees. Patch the
// table on the way out so those assets load.
let patchedMetadata = null; // { body, gzip, tag }

// Bundle files are served immutable, so a browser keeps an edited asset's old bytes for a
// year and the engine rejects it on the size check. The page carries a fingerprint of every
// bundle file; when the browser's cookie disagrees, the page response tells it to drop its
// HTTP cache for this origin before any asset is requested.
let bundleEpoch = null;
function currentBundleEpoch() {
  if (bundleEpoch) return bundleEpoch;
  const hash = crypto.createHash('sha1');
  for (const records of basenameIndex.values()) {
    for (const record of records) {
      try {
        const st = fs.statSync(record.full);
        hash.update(`${record.rel}:${st.size}:${Math.floor(st.mtimeMs)}\n`);
      } catch {}
    }
  }
  bundleEpoch = hash.digest('base64url').slice(0, 16);
  return bundleEpoch;
}
const EPOCH_COOKIE = 'webblox_bundle';

// The table is derived from the files on disk, so editing an asset has to invalidate it.
// Without this the server keeps advertising the size the file had at boot, the engine treats
// the differently sized asset as invalid, and the texture silently renders as nothing.
let metadataStaleTimer = null;
function invalidateMetadata() {
  if (metadataStaleTimer) return;
  metadataStaleTimer = setTimeout(() => {
    metadataStaleTimer = null;
    patchedMetadata = null;
    bundleEpoch = null;
  }, 250);
  metadataStaleTimer.unref?.();
}
for (const dir of [ENGINE_DIR, path.join(PLAY_DIR, BUILD_ID, 'assets', 'webclient')]) {
  try { fs.watch(dir, { recursive: true }, invalidateMetadata).unref?.(); } catch {}
}

function buildPatchedMetadata(filePath) {
  const sizes = new Map();
  for (const records of basenameIndex.values()) {
    for (const record of records) {
      try { sizes.set(record.rel, fs.statSync(record.full).size); } catch {}
    }
  }
  const list = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  let corrected = 0;
  for (const entry of list) {
    const actual = sizes.get(String(entry.path || '').replace(/^\//, ''));
    if (actual !== undefined && actual !== entry.size) {
      entry.size = actual;
      corrected++;
    }
  }

  // Files present on disk but absent from the table are invisible to the engine's
  // rbxasset:// lookup (it reports "stream == nullptr" and never fetches them), so
  // register anything the bundle has that the table does not.
  const known = new Set(list.map(e => String(e.path || '').replace(/^\//, '').toLowerCase()));
  let added = 0;
  for (const records of basenameIndex.values()) {
    for (const record of records) {
      if (!/^(content|ExtraContent|PlatformContent|shaders)\//i.test(record.rel)) continue;
      if (known.has(record.rel.toLowerCase())) continue;
      let size = 0;
      try { size = fs.statSync(record.full).size; } catch { continue; }
      list.push({ path: `/${record.rel}`, size });
      known.add(record.rel.toLowerCase());
      added++;
    }
  }

  const body = Buffer.from(JSON.stringify(list));
  // The validator has to follow the content. JSON length barely moves when a size changes
  // (2458 -> 7052 is the same number of characters), so length + mtime kept browsers on a
  // table that disagreed with the files, and the engine refused the texture.
  const tag = crypto.createHash('sha1').update(body).digest('base64url').slice(0, 22);
  console.log(`[assets] metadata reconciled: ${corrected} size(s) corrected, ${added} file(s) added, ${list.length} entries`);
  // Compressed once per rebuild instead of through a disk cache keyed by path + body length:
  // that key did not change when an asset size did, so gzip clients got the pre-edit table.
  return { body, gzip: zlib.gzipSync(body, { level: 6 }), tag };
}

function serveMetadata(req, res, filePath) {
  patchedMetadata ??= buildPatchedMetadata(filePath);
  const { body: metaBody, gzip: metaGzip, tag } = patchedMetadata;
  const etag = `"meta-${tag}"`;
  const headers = {
    'Content-Type': 'application/json',
    // Derived from the files on disk, so it must revalidate: the bundle can gain or lose
    // content files between runs. A 304 costs one conditional request and no body.
    'Cache-Control': 'no-cache',
    ETag: etag,
    ...ISOLATION_HEADERS,
  };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  const acceptsGzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  const payload = acceptsGzip ? metaGzip : metaBody;
  if (acceptsGzip) {
    headers['Content-Encoding'] = 'gzip';
    headers.Vary = 'Accept-Encoding';
  }
  headers['Content-Length'] = payload.length;
  res.writeHead(200, headers);
  res.end(payload);
}

function tryFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile();
  } catch { return false; }
}

function resolveFile(urlPath) {
  if (urlPath === '/') {
    return INDEX_FILE;
  }

  if (urlPath.startsWith(WEBCLIENT_PREFIX)) {
    const rel = urlPath.slice(WEBCLIENT_PREFIX.length);
    const playFile = path.join(PLAY_DIR, BUILD_ID, 'assets', 'webclient', rel);
    if (tryFile(playFile)) return playFile;
    const engineFile = path.join(ENGINE_DIR, rel);
    if (tryFile(engineFile)) return engineFile;
    // Legacy/flattened layouts: content/x.png may live under ExtraContent/ or a different
    // subfolder, so fall back to the best matching filename in the bundle.
    const bySuffix = findBySuffix(rel);
    if (bySuffix) return bySuffix;
    return null;
  }

  if (urlPath.startsWith(`/${BUILD_ID}/`)) {
    const rel = urlPath.slice(1);
    const playFile = path.join(PLAY_DIR, rel);
    if (tryFile(playFile)) return playFile;
    const enginePrefix = `/${BUILD_ID}/assets/webclient/`;
    if (urlPath.startsWith(enginePrefix)) return findBySuffix(urlPath.slice(enginePrefix.length));
    return null;
  }

  if (urlPath.split('/').some(seg => seg.startsWith('.'))) return null;
  const localFile = path.join(PUBLIC_DIR, urlPath.slice(1));
  if (tryFile(localFile)) return localFile;

  // Fall back to the same filename elsewhere in the bundle (flattened legacy layout).
  return findBySuffix(urlPath);
}

const basenameFallbacks = new Set();

const fileCacheMB = () => +(fileCacheBytes / 1048576).toFixed(1);

module.exports = {
  sendFile,
  serveMetadata,
  resolveFile,
  missingAssetLog,
  pruneEncodedCache,
  warmEncodedAssets,
  assetStats,
  fileCacheMB,
};
