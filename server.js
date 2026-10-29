const http = require('http');
const fs = require('fs');
const path = require('path');
const dgram = require('dgram');
const zlib = require('zlib');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

// A second instance (benchmarks, side-by-side comparison) must not need a code edit.
const PORT = Number(process.env.PORT) || 3000;
const BASE = __dirname;
const BUILD_ID = '038e4bd621bee962e64ed84fac16608407267adc';
const ENGINE_VERSION = 'version-f4a4dba57f874ad0';

const PLAY_DIR = path.join(BASE, 'play.roblox.com');
const ENGINE_DIR = path.join(BASE, 'setup.rbxcdn.com', 'webclient', `${ENGINE_VERSION}-RobloxWebClient`);
const WEBCLIENT_PREFIX = `/${BUILD_ID}/assets/webclient/`;
const INDEX_FILE = path.join(BASE, 'index.html');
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
// The WHIP endpoint is hardcoded as well, and whip.js forwards every channel to a server.js
// relay. That relay must be *this* process, because the UDMUX token map is per-process. Tag the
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
const VOLATILE_ASSETS = /(WasmPlayer\.js|WebFlags\.json|logo_white_1x\.png|img_set_1x_1\.png|img_set_2x_3\.png|img_set_3x_3\.png|UniversalApp\.rbxm|InExperience\.rbxm)$/i;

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
  if (urlPath === '/' || urlPath === '/games/start') {
    return path.join(BASE, 'index.html');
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
  const localFile = path.join(BASE, urlPath.slice(1));
  if (tryFile(localFile)) return localFile;

  // Fall back to the same filename elsewhere in the bundle (flattened legacy layout).
  return findBySuffix(urlPath);
}

const basenameFallbacks = new Set();

const ISOLATION_HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

// Only the page served from this server may use it; blocks other websites and DNS rebinding.
const ALLOWED_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);
function isTrustedRequest(req) {
  if (!ALLOWED_HOSTS.has(req.headers.host)) return false;
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = req.headers.origin;
  if (origin && !ALLOWED_HOSTS.has(origin.replace(/^https?:\/\//, ''))) return false;
  return true;
}

const PROXY_PREFIX = '/__proxy__/';
// A join issues ~850 proxied requests; logging every one of them costs a write per
// request and floods the terminal. Opt in with PROXY_LOG=1.
const PROXY_LOG = process.env.PROXY_LOG === '1';

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

// Shared shader warm-up list. Pages report the programs the engine links; the list is served
// as a static file, so every browser (and every fresh clone, once it is committed) pre-links
// them on its first join instead of only after it has played once.
const SHADER_FILE = path.join(BASE, 'gen', 'shader-warmup.json');
const SHADER_LIMIT = 4000;
const SHADER_SOURCE_MAX = 256 * 1024;
let shaderWrite = Promise.resolve();

function readShaderList() {
  try {
    const data = JSON.parse(fs.readFileSync(SHADER_FILE, 'utf8'));
    if (data && data.programs && typeof data.programs === 'object') return data;
  } catch {}
  return { version: 1, programs: {} };
}

async function handleShaderPost(req, res) {
  const body = await readBody(req);
  if (body.length > 32 * 1024 * 1024) {
    res.writeHead(413, ISOLATION_HEADERS);
    res.end();
    return;
  }
  const incoming = JSON.parse(body.toString('utf8'));
  const result = await (shaderWrite = shaderWrite.catch(() => {}).then(() => {
    const list = readShaderList();
    let added = 0;
    for (const rec of Array.isArray(incoming) ? incoming : []) {
      if (!rec || typeof rec.key !== 'string' || !/^[0-9a-f]{16}$/.test(rec.key)) continue;
      if (list.programs[rec.key] || Object.keys(list.programs).length >= SHADER_LIMIT) continue;
      if (typeof rec.vs !== 'string' || typeof rec.fs !== 'string') continue;
      if (rec.vs.length > SHADER_SOURCE_MAX || rec.fs.length > SHADER_SOURCE_MAX) continue;
      const attribs = Array.isArray(rec.attribs) ? rec.attribs.filter(a => typeof a === 'string' && a.length < 256) : [];
      list.programs[rec.key] = { vs: rec.vs, fs: rec.fs, attribs };
      added++;
    }
    if (added) {
      const sorted = {};
      for (const key of Object.keys(list.programs).sort()) sorted[key] = list.programs[key];
      const tmp = SHADER_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, programs: sorted }));
      fs.renameSync(tmp, SHADER_FILE);
      console.log(`[shaders] added ${added} program(s) to the warm-up list (${Object.keys(sorted).length} total)`);
    }
    return { added, total: Object.keys(list.programs).length };
  }));
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...ISOLATION_HEADERS });
  res.end(JSON.stringify(result));
}

// In-memory cookie jar so the auth cookie set by roblox.com survives across proxied requests.
const cookieJar = new Map();

const SESSION_FILE = path.join(BASE, '.roblosecurity');
let loadedSession = null;
function loadSession() {
  let saved = '';
  try { saved = fs.readFileSync(SESSION_FILE, 'utf8').trim().replace(/^\.ROBLOSECURITY=/, ''); } catch {}
  if (!saved) {
    if (loadedSession === null) return false;
    loadedSession = null;
    cookieJar.clear();
    return 'cleared';
  }
  if (saved === loadedSession) return false;
  loadedSession = saved;
  cookieJar.clear();
  cookieJar.set('.ROBLOSECURITY', saved);
  return 'loaded';
}
if (loadSession()) console.log('Loaded Roblox session from .roblosecurity');

// A sign-in inside the engine (Roblox's own login page) ends with roblox.com setting a new
// .ROBLOSECURITY on a proxied response. Saving it keeps that sign-in across restarts, and
// picks up the rotated values Roblox issues during a long session.
function persistSession(cookie) {
  if (!cookie || cookie === loadedSession) return;
  loadedSession = cookie;
  try {
    fs.writeFileSync(SESSION_FILE, `.ROBLOSECURITY=${cookie}\n`, { mode: 0o600 });
    try { fs.chmodSync(SESSION_FILE, 0o600); } catch {}
    console.log('[session] saved the session Roblox issued to .roblosecurity');
  } catch (err) {
    console.error('[session] could not save the session:', err.message);
  }
}

// Roblox expires the cookie when the engine logs out; the saved copy goes too, so a restart
// does not come back with a dead session.
function forgetSession() {
  if (loadedSession === null) return;
  loadedSession = null;
  try { fs.unlinkSync(SESSION_FILE); } catch {}
  console.log('[session] signed out; removed .roblosecurity');
}

// The file is the source of truth for the account. Polling (rather than fs.watch) survives
// editors that save by replacing the file. Everything tied to the old account goes with it:
// its other cookies, and cached responses such as users.roblox.com/v1/users/authenticated.
// Deleting the file signs out.
fs.watchFile(SESSION_FILE, { interval: 1000 }, (cur, prev) => {
  if (cur.mtimeMs === prev.mtimeMs && cur.size === prev.size) return;
  const change = loadSession();
  if (!change) return;
  proxyCache.clear();
  proxyCacheBytes = 0;
  console.log(change === 'cleared'
    ? 'Signed out: .roblosecurity was removed; reload the page'
    : 'Reloaded Roblox session from .roblosecurity; reload the page to use it');
}).unref?.();

function storeCookies(setCookies) {
  for (const sc of setCookies) {
    const [pair, ...attrs] = sc.split(';');
    const eq = pair.indexOf('=');
    if (eq < 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    const expired = attrs.some(a => {
      const [k, v] = a.split('=').map(s => s && s.trim().toLowerCase());
      return (k === 'max-age' && Number(v) <= 0) ||
             (k === 'expires' && Date.parse(v) < Date.now());
    });
    if (expired || value === '') {
      cookieJar.delete(name);
      if (name === '.ROBLOSECURITY') forgetSession();
    } else {
      cookieJar.set(name, value);
      if (name === '.ROBLOSECURITY') persistSession(value);
    }
  }
}

function cookieHeader() {
  return [...cookieJar].map(([k, v]) => `${k}=${v}`).join('; ');
}

// The launcher screen signs in here instead of asking for a hand-made .roblosecurity file.
// A cookie is only saved once Roblox confirms whose it is, and it is never logged.
async function whoIs(cookie) {
  try {
    const resp = await fetch('https://users.roblox.com/v1/users/authenticated', {
      headers: {
        Cookie: `.ROBLOSECURITY=${cookie}`,
        Origin: 'https://www.roblox.com',
        Referer: 'https://www.roblox.com/',
      },
    });
    if (resp.status === 401 || resp.status === 403) return { ok: false, reason: 'invalid' };
    if (!resp.ok) return { ok: false, reason: 'unreachable' };
    const user = await resp.json();
    return { ok: true, name: user.name, displayName: user.displayName || user.name };
  } catch {
    return { ok: false, reason: 'unreachable' };
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...ISOLATION_HEADERS });
  res.end(JSON.stringify(body));
}

async function handleSessionGet(req, res) {
  const cookie = cookieJar.get('.ROBLOSECURITY');
  if (!cookie) return sendJson(res, 200, { signedIn: false });
  const who = await whoIs(cookie);
  if (who.ok) return sendJson(res, 200, { signedIn: true, name: who.name, displayName: who.displayName });
  if (who.reason === 'invalid') return sendJson(res, 200, { signedIn: false, expired: true });
  return sendJson(res, 200, { signedIn: true, name: null, displayName: null, unverified: true });
}

async function handleSessionDelete(req, res) {
  cookieJar.clear();
  forgetSession();
  proxyCache.clear();
  proxyCacheBytes = 0;
  sendJson(res, 200, { signedIn: false });
}

async function handleSessionPost(req, res) {
  const body = await readBody(req);
  if (body.length > 16 * 1024) return sendJson(res, 413, { error: 'too-long' });
  let cookie = '';
  try { cookie = String(JSON.parse(body.toString('utf8')).cookie || ''); } catch {}
  cookie = cookie.trim().replace(/^\.ROBLOSECURITY=/i, '').replace(/^["']|["']$/g, '').trim();
  if (!cookie || cookie.length > 8192 || !/^[\x21-\x7e]+$/.test(cookie) || /[;,]/.test(cookie)) {
    return sendJson(res, 400, { error: 'malformed' });
  }
  const who = await whoIs(cookie);
  if (!who.ok) return sendJson(res, who.reason === 'invalid' ? 401 : 502, { error: who.reason });
  fs.writeFileSync(SESSION_FILE, `.ROBLOSECURITY=${cookie}\n`, { mode: 0o600 });
  try { fs.chmodSync(SESSION_FILE, 0o600); } catch {}
  loadSession();
  cookieJar.clear();
  cookieJar.set('.ROBLOSECURITY', cookie);
  proxyCache.clear();
  proxyCacheBytes = 0;
  console.log(`[session] signed in as ${who.name} from the launcher`);
  sendJson(res, 200, { signedIn: true, name: who.name, displayName: who.displayName });
}

const SKIP_RESPONSE_HEADERS = new Set([
  'content-encoding', 'content-length', 'transfer-encoding', 'connection',
  'keep-alive', 'set-cookie', 'access-control-allow-origin',
  'access-control-allow-credentials', 'access-control-allow-headers',
  'access-control-allow-methods', 'access-control-expose-headers',
  'cross-origin-opener-policy', 'cross-origin-embedder-policy',
  'cross-origin-resource-policy', 'strict-transport-security',
]);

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

function spoofNativeUa(headers) {
  const copy = { ...headers };
  const rbxUa = copy['rbx-user-agent'];
  if (rbxUa) {
    copy['rbx-user-agent'] = rbxUa
      .replace(/Roblox\/Web\s+\w+\s+Desktop/, 'Roblox/WinInet')
      .replace(/\s*Browser\/\S+/, '');
  }
  return copy;
}

// UDMUX requires the per-join token in the 32-byte routing header the engine emits.
// The local-relay path leaves those 16 bytes zeroed, so the relay patches them in.
const udmuxTokens = new Map(); // "host:port" -> { token, pepperId, tokenGenAlgorithm, at }

// The token is produced by the join, which can be handled by any local server process, while the
// relay that needs it may live in another one (whip.js dials a fixed port, and a page can be
// served from any port). Mirror tokens into .cache so every local relay can patch the routing
// header for the game server it is dialling, whichever process saw the join.
const TOKEN_FILE = path.join(BASE, '.cache', 'udmux-tokens.json');
const TOKEN_TTL_MS = 10 * 60 * 1000;

function persistUdmuxTokens() {
  try {
    const now = Date.now();
    const out = {};
    for (const [key, info] of udmuxTokens) {
      if (now - info.at > TOKEN_TTL_MS) continue;
      out[key] = {
        token: info.token.toString('base64'),
        pepperId: info.pepperId,
        tokenGenAlgorithm: info.tokenGenAlgorithm,
        at: info.at
      };
    }
    fs.writeFileSync(TOKEN_FILE, JSON.stringify(out));
  } catch {
    // A routing token is disposable; never fail a join because the mirror could not be written.
  }
}

function lookupUdmuxToken(key) {
  const local = udmuxTokens.get(key);
  if (local) return local;
  try {
    const row = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'))[key];
    if (!row || Date.now() - row.at > TOKEN_TTL_MS) return null;
    const info = {
      token: Buffer.from(row.token, 'base64'),
      pepperId: row.pepperId || 0,
      tokenGenAlgorithm: row.tokenGenAlgorithm || 0,
      at: row.at
    };
    udmuxTokens.set(key, info);
    console.log('[local-relay] using join token from', path.basename(TOKEN_FILE), 'for', key);
    return info;
  } catch {
    return null;
  }
}

function rememberUdmuxToken(joinScript) {
  const endpoint = joinScript && joinScript.UdmuxEndpoints && joinScript.UdmuxEndpoints[0];
  const tokenValue = joinScript && joinScript.TokenValue;
  if (!endpoint || !tokenValue) return;
  const token = Buffer.from(tokenValue, 'base64');
  if (token.length !== 16) return;
  const key = `${endpoint.Address}:${endpoint.Port}`;
  udmuxTokens.set(key, {
    token,
    pepperId: joinScript.PepperId || 0,
    tokenGenAlgorithm: joinScript.TokenGenAlgorithm || 0,
    at: Date.now()
  });
  persistUdmuxTokens();
  console.log('[local-relay] stored join token for', key, 'pepper:', joinScript.PepperId);
}

// Never log join credentials: responses carry ClientTicket and TokenValue.
function summarizeJoin(text) {
  try {
    const j = JSON.parse(text);
    const js = j.joinScript || null;
    return JSON.stringify({
      status: j.status,
      message: j.message,
      jobId: j.jobId,
      hasJoinScript: !!js,
      keys: js ? Object.keys(js).filter(k => !/ticket|token|signature|appearance/i.test(k)) : undefined,
      udmux: js && js.UdmuxEndpoints && js.UdmuxEndpoints[0],
      serverPort: js && js.ServerPort,
      machineAddress: js && js.MachineAddress,
      hasNetStack: !!(js && js.NetStackConfig),
      platformTypeId: js && js.PlatformTypeId,
      directServerReturn: js && js.DirectServerReturn,
      superSafeChat: js && js.SuperSafeChat,
      pingUrl: js && js.PingUrl,
      pingInterval: js && js.PingInterval,
      clientPort: js && js.ClientPort,
    }).slice(0, 1600);
  } catch {
    return '[non-JSON response]';
  }
}

async function doFetch(url, method, headers, body) {
  const resp = await fetch(url, { method, headers, body, redirect: 'follow' });
  const data = Buffer.from(await resp.arrayBuffer());
  return { resp, data };
}

async function handleGameJoin(req, res, targetUrl, headers, body) {
  console.log('[gamejoin]', req.method, targetUrl);
  if (body) try { console.log('[gamejoin] body:', body.toString('utf8').slice(0, 500)); } catch {}
  console.log('[gamejoin] rbx-user-agent:', headers['rbx-user-agent'] || '(none)');
  console.log('[gamejoin] user-agent:', (headers['user-agent'] || '(none)').slice(0, 200));

  // Prefer the web join: the client is a web client, and once the relay handled the
  // 24-byte UDMUX reply header correctly its token routes fine. Places that refuse the
  // web client fall back to the native UA below. NATIVE_JOIN=1 forces native first.
  const forceNative = process.env.NATIVE_JOIN === '1';
  const firstHeaders = forceNative ? spoofNativeUa(headers) : headers;
  if (forceNative) console.log('[gamejoin] NATIVE_JOIN=1, using native UA');

  // Try with real web UA first (own games work, gets web transport config)
  let { resp, data } = await doFetch(targetUrl, req.method, firstHeaders, body);
  storeCookies(resp.headers.getSetCookie());

  let text = data.toString('utf8');
  console.log('[gamejoin] web-ua response', resp.status, summarizeJoin(text));

  // The web UA is refused by some places (permission error 6/524, "Playtesters Only",
  // "Unable to join Game 211") even though the native client can join them. Retry those
  // with the native UA so we get a join script with a UDMUX endpoint and token.
  let isPermissionError = false;
  if (resp.status === 200) {
    try {
      const json = JSON.parse(text);
      if (json.joinScript) {
        // Web join worked — keep it, WebTransport is faster than the UDP relay.
      } else if (!forceNative && (json.status === 6 || json.status === 12 ||
                 (json.message && /permission|not allowed|playtesters|unable to join/i.test(json.message)))) {
        isPermissionError = true;
      }
    } catch {}
  } else if (resp.status === 403) {
    isPermissionError = true;
  }

  if (isPermissionError) {
    console.log('[gamejoin] retrying with native UA...');
    const nativeHeaders = spoofNativeUa(headers);
    const retry = await doFetch(targetUrl, req.method, nativeHeaders, body);
    storeCookies(retry.resp.headers.getSetCookie());

    resp = retry.resp;
    data = retry.data;
    text = data.toString('utf8');
    console.log('[gamejoin] native-ua response', resp.status, summarizeJoin(text));

    if (resp.status === 200) {
      try {
        const json = JSON.parse(text);
        if (json.joinScript) {
          rememberUdmuxToken(json.joinScript);

          // Patch gameFqdn so the WASM engine can connect via WebTransport/QUIC
          // instead of RakNet/UDP. Non-web joins return gameFqdn=null which makes
          // the engine try "https://nil:port", failing immediately.
          const udmux = json.joinScript.UdmuxEndpoints && json.joinScript.UdmuxEndpoints[0];
          if (udmux && !json.joinScript.gameFqdn) {
            json.joinScript.gameFqdn = udmux.Address;
            console.log(`[gamejoin] patched gameFqdn → ${udmux.Address}`);
          }
          if (json.joinScript.NetStackConfig) {
            try {
              const nsc = JSON.parse(decodeURIComponent(json.joinScript.NetStackConfig));
              console.log(`[gamejoin] NetStack port=${nsc.port} caps=${nsc.caps} certHashes=${nsc.certHashes?.length}`);
            } catch {}
          }
          console.log(`[gamejoin] NetStackPort=${json.joinScript.NetStackPort} gameFqdn=${json.joinScript.gameFqdn}`);
          console.log(`[gamejoin] PingUrl=${json.joinScript.PingUrl} PingInterval=${json.joinScript.PingInterval} DirectServerReturn=${json.joinScript.DirectServerReturn}`);

          // Re-serialize
          data = Buffer.from(JSON.stringify(json));
          text = data.toString('utf8');
        }
      } catch (e) {
        console.error('[gamejoin] parse error:', e.message);
      }
    }
  } else if (resp.status === 200) {
    try {
      const json = JSON.parse(text);
      if (json.joinScript) rememberUdmuxToken(json.joinScript);
    } catch {}
  }

  const resHeaders = {};
  for (const [k, v] of resp.headers) {
    if (!SKIP_RESPONSE_HEADERS.has(k)) resHeaders[k] = v;
  }
  Object.assign(resHeaders, ISOLATION_HEADERS);
  resHeaders['Content-Length'] = data.length;
  res.writeHead(resp.status, resHeaders);
  res.end(data);
}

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

const server = http.createServer((req, res) => {
  if (!isTrustedRequest(req)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('Forbidden');
    return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, { ...ISOLATION_HEADERS, 'Access-Control-Max-Age': '86400' });
    res.end();
    return;
  }

  // Proxy route: /__proxy__/https://...
  if (req.url.startsWith(PROXY_PREFIX)) {
    const targetUrl = req.url.slice(PROXY_PREFIX.length);
    // handleProxy awaits now, so a rejection must not become an unhandled one and take the
    // process down mid-join.
    handleProxy(req, res, targetUrl).catch(err => {
      console.error('[proxy] unhandled:', err.message);
      if (!res.headersSent) res.writeHead(502, ISOLATION_HEADERS);
      try { res.end('Proxy error'); } catch {}
    });
    return;
  }

  const url = new URL(req.url, `http://localhost:${PORT}`);
  let urlPath = decodeURIComponent(url.pathname);

  if (urlPath.includes('..')) {
    res.writeHead(400);
    res.end('Bad request');
    return;
  }

  // Stub endpoints that the engine expects but we don't need
  if (urlPath === '/perf-collect/ingest' || urlPath.startsWith('/perf-collect/')) {
    res.writeHead(200, { 'Content-Type': 'application/json', ...ISOLATION_HEADERS });
    res.end('{}');
    return;
  }

  // Live counters, used by tools/bench.js and handy when a join feels slow.
  if (urlPath === '/__stats') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...ISOLATION_HEADERS });
    res.end(JSON.stringify({
      proxy: { ...proxyStats, inflight: inflight.size, residentMB: +(proxyCacheBytes / 1048576).toFixed(1) },
      assets: { ...assetStats, fileCacheMB: +(fileCacheBytes / 1048576).toFixed(1) },
      rssMB: +(process.memoryUsage().rss / 1048576).toFixed(1),
      uptimeS: Math.round(process.uptime()),
    }));
    return;
  }

  const sessionHandlers = { GET: handleSessionGet, POST: handleSessionPost, DELETE: handleSessionDelete };
  if (urlPath === '/__session' && sessionHandlers[req.method]) {
    sessionHandlers[req.method](req, res).catch(err => {
      console.error('[session] failed:', err.message);
      if (!res.headersSent) sendJson(res, 500, { error: 'server' });
      else res.end();
    });
    return;
  }

  if (urlPath === '/__shaders' && req.method === 'POST') {
    handleShaderPost(req, res).catch(err => {
      console.error('[shaders] merge failed:', err.message);
      if (!res.headersSent) res.writeHead(500, ISOLATION_HEADERS);
      res.end();
    });
    return;
  }

  const filePath = resolveFile(urlPath);
  if (!filePath) {
    // These are requested speculatively by the client; log each path only once.
    if (!missingAssetLog.has(urlPath)) {
      missingAssetLog.add(urlPath);
      console.log(`[404] ${req.method} ${urlPath}`);
    }
    res.writeHead(404, {
      'Content-Type': 'text/plain',
      // The engine asks for the same absent content files again on every join.
      'Cache-Control': 'public, max-age=60',
      ...ISOLATION_HEADERS,
    });
    res.end(`Not found: ${urlPath}`);
    return;
  }

  try {
    if (filePath === path.join(ENGINE_DIR, 'WebClient.metadata.json')) {
      serveMetadata(req, res, filePath);
      return;
    }
    sendFile(req, res, filePath);
  } catch (err) {
    res.writeHead(500);
    res.end('Internal error');
    console.error('Error serving', urlPath, err);
  }
});

// A join makes ~850 small requests; keep the connections warm and disable Nagle so the
// tiny JSON responses are not delayed by the 40ms coalescing window.
server.keepAliveTimeout = 65 * 1000;
server.headersTimeout = 70 * 1000;
server.on('connection', (socket) => { try { socket.setNoDelay(true); } catch {} });

// WebSocket-to-UDP relay for local-relay mode
const RAKNET_MAGIC = Buffer.from('00ffff00fefefefefdfdfdfd12345678', 'hex');

function buildUdmuxHeader(token, pepperId, tokenGenAlgo, isSession) {
  const header = Buffer.alloc(32);
  header[0] = 0x01;
  header[3] = 0x1f; // header_len - 1 = 31 → 32 bytes total
  header[4] = 0x01;
  header[5] = 0x11;
  header[6] = isSession ? 0x02 : 0x01;
  token.copy(header, 7); // bytes 7-22: 16-byte token
  header.writeUInt32LE(pepperId, 23); // bytes 23-26: PepperId
  header[27] = tokenGenAlgo; // byte 27: TokenGenAlgorithm
  return header;
}

// UDMUX routing header: 01 00 00 <len-1> 01 11 <type> <16-byte token> ...
// The client emits a 32-byte header; the server answers with a 24-byte one, so the
// length byte must be honoured instead of assuming a fixed size.
function parseUdmuxHeader(buf) {
  if (!buf || buf.length < 24) return null;
  if (buf[0] !== 0x01 || buf[1] !== 0x00 || buf[2] !== 0x00) return null;
  if (buf[4] !== 0x01 || buf[5] !== 0x11) return null;
  const headerLen = buf[3] + 1;
  if (headerLen !== 24 && headerLen !== 32) return null;
  if (buf.length < headerLen) return null;
  return { headerLen, type: buf[6], token: buf.subarray(7, 23) };
}

// Routing headers carry a join/session token at bytes 7..22; never write it to logs.
function redactHeader(buf) {
  const head = Buffer.from(buf.subarray(0, 96));
  if (head.length >= 23 && head[0] === 0x01 && head[1] === 0x00 && head[2] === 0x00) {
    head.fill(0x2a, 7, 23);
  }
  return head.toString('hex');
}
// RELAY_LOG_ALL=1 traces every datagram with its routing header length and the first
// payload byte (0xc0 = ACK, 0xa0 = NAK, other = data/keepalive).
const RELAY_LOG_ALL = process.env.RELAY_LOG_ALL === '1';
// Per-datagram summaries are useful when debugging but cost a console write thousands of
// times a second during play; opt in with RELAY_LOG=1.
const RELAY_LOG = process.env.RELAY_LOG === '1';
// The server answers with a 24-byte session header. Test whether it also expects the
// client to shrink its 32-byte header to that layout once the session token is known.
const RELAY_SESSION_HEADER_24 = process.env.RELAY_SESSION_HEADER_24 === '1';
// Diagnostics: send every client datagram N times to test whether lost ACKs are what
// stalls the server's replication stream.
const RELAY_DUP_TX = Number(process.env.RELAY_DUP_TX || 1);
// Control experiment: stop sending client datagrams after N of them. A server that is
// still listening must retransmit everything it has not had acknowledged.
const RELAY_DROP_TX_AFTER = Number(process.env.RELAY_DROP_TX_AFTER || 0);
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const origin = req.headers.origin;
  if (url.pathname !== '/local-relay' ||
      (origin && !ALLOWED_HOSTS.has(origin.replace(/^https?:\/\//, '')))) {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    handleRelay(ws);
  });
});

// Bridges the engine's WebSocket "local relay" channels to a UDP socket.
// Each WebSocket carries one channel; the first messages name the UDP target.
function handleRelay(ws) {
  let state = 'greeting';
  let udp = null;
  let targetHost = null;
  let targetPort = null;
  let tx = 0, rx = 0, txBytes = 0, rxBytes = 0;
  let tokZero = 0, tokSession = 0, tokOther = 0;
  let rotations = 0;
  let statsTimer = null;
  let lastRxAt = 0;
  let pingProbeAt = 0;
  let lastTxHeader = null;
  let sessionToken = null;
  let sessionHeader = null;
  let loggedTokenMismatch = false;

  ws.on('message', (msg, isBinary) => {
    if (!isBinary && typeof msg !== 'string') msg = msg.toString();

    if (state === 'greeting') {
      if (msg === 'hello from browser' || msg.toString() === 'hello from browser') {
        console.log('[local-relay] ws connected, hello received');
        state = 'forward';
        return;
      }
    }

    if (state === 'forward') {
      const str = typeof msg === 'string' ? msg : msg.toString();
      const match = str.match(/^forward\s+(.+):(\d+)$/);
      if (!match) {
        console.error('[local-relay] bad forward command:', JSON.stringify(str.slice(0, 100)));
        ws.close();
        return;
      }
      targetHost = match[1];
      targetPort = parseInt(match[2]);
      console.log(`[local-relay] forwarding to ${targetHost}:${targetPort}`);

      // The game server blasts multi-megabyte bursts; the default 64 KB receive buffer
      // drops most of them, and a client can only ACK what it actually received.
      udp = dgram.createSocket({
        type: 'udp4',
        recvBufferSize: Number(process.env.RELAY_RCVBUF || 16 * 1024 * 1024),
        sendBufferSize: Number(process.env.RELAY_SNDBUF || 4 * 1024 * 1024),
      });
      udp.on('message', (data, rinfo) => {
        rx++;
        rxBytes += data.length;
        lastRxAt = Date.now();
        if (pingProbeAt && Date.now() - pingProbeAt < 4000) {
          console.log(`[probe] reply ${Date.now() - pingProbeAt}ms after ping (${data.length}B)`);
          pingProbeAt = 0;
        }

        const hdr = parseUdmuxHeader(data);
        const hasHeader = !!hdr;
        const magicAt = data.indexOf(RAKNET_MAGIC);

        // The server answers with a 24-byte routing header whose token replaces the
        // join token for the rest of the session.
        // The server rotates its routing token about once a second; the client follows.
        if (hdr && hdr.type === 0x02 && sessionToken && !hdr.token.equals(sessionToken)) {
          sessionToken = Buffer.from(hdr.token);
          if (hdr.headerLen === 24) sessionHeader = Buffer.from(data.subarray(0, 24));
          rotations++;
          if (rotations <= 3) console.log(`[local-relay] server rotated session token (#${rotations})`);
        }
        if (hdr && hdr.type === 0x02 && !sessionToken) {
          sessionToken = Buffer.from(hdr.token);
          if (hdr.headerLen === 24) sessionHeader = Buffer.from(data.subarray(0, 24));
          console.log(`[local-relay] server issued session token (headerLen=${hdr.headerLen})`);
          console.log(`[local-relay] server session header: ${redactHeader(data.subarray(0, 32))}`);
        }

        const payload = hdr ? data.subarray(hdr.headerLen) : data;
        const raknetId = payload.length ? payload[0] : -1;
        if (RELAY_LOG_ALL) {
          console.log(`[pkt] rx ${data.length} hdr=${hdr ? hdr.headerLen : 0} t=${hdr ? hdr.type : '-'} id=0x${raknetId.toString(16)}`);
        } else if (RELAY_LOG && (rx <= 10 || rx % 200 === 0)) {
          console.log(`[local-relay] rx #${rx} ${data.length}B from ${rinfo.address}:${rinfo.port} hasHeader=${hasHeader} hdrLen=${hdr ? hdr.headerLen : 0} type=${hdr ? hdr.type : '-'} id=0x${raknetId.toString(16)} magic@${magicAt}`);
        }

        // Forward verbatim: the engine parses and maintains the UDMUX routing header
        // itself, and breaks if the server's header is stripped.
        if (ws.readyState === 1) ws.send(data);
      });
      udp.on('error', (err) => {
        console.error('[local-relay] udp error:', err.message);
      });
      udp.bind(0, () => {
        state = 'relay';
        const rcv = udp.getRecvBufferSize ? udp.getRecvBufferSize() : 'n/a';
        const snd = udp.getSendBufferSize ? udp.getSendBufferSize() : 'n/a';
        console.log(`[local-relay] udp socket ${udp.address().address}:${udp.address().port} rcvbuf=${rcv} sndbuf=${snd}`);
        ws.send('forwarding');          statsTimer = setInterval(() => {
            console.log(`[local-relay] stats ${targetHost}:${targetPort} tx=${tx} (${txBytes}B) rx=${rx} (${rxBytes}B) tokZero=${tokZero} tokSession=${tokSession} tokOther=${tokOther}`);

            // After the stream goes quiet, ask the server directly whether it still
            // answers this 5-tuple: an unconnected ping (0x01) needs no session.
            if (process.env.RELAY_PROBE === '1' && rx > 0 && !pingProbeAt && Date.now() - lastRxAt > 5000) {
              pingProbeAt = Date.now();
              // ID_CONNECTED_PING (0x00) is plaintext and allowed post-handshake, but it
              // must ride the same routing header the engine used so UDMUX can route it.
              const body = Buffer.alloc(25);
              body[0] = 0x00;
              body.writeBigUInt64BE(BigInt(Date.now()), 1);
              RAKNET_MAGIC.copy(body, 9);
              const ping = lastTxHeader ? Buffer.concat([lastTxHeader, body]) : body;
              udp.send(ping, targetPort, targetHost, (err) => {
                console.log(`[probe] quiet ${Date.now() - lastRxAt}ms; sent connected ping hdr=${lastTxHeader ? lastTxHeader.length : 0} -> ${err ? err.message : 'ok'}`);
              });
            }
          }, 3000);
      });
      return;
    }

    if (state === 'relay' && udp && isBinary) {
      let buf = Buffer.isBuffer(msg) ? msg : Buffer.from(msg);

      // The engine builds its own UDMUX routing header (join token, then the server's
      // session token), so it must be forwarded untouched. Only a header whose token is
      // still all zeroes needs the join token filled in.
      const hdr = parseUdmuxHeader(buf);
      if (hdr) {
        const isZero = hdr.token.every(b => b === 0);
        if (isZero) {
          tokZero++;
        } else if (sessionToken && hdr.token.equals(sessionToken)) {
          tokSession++;
        } else {
          tokOther++;
        }
        if (isZero) {
          const info = lookupUdmuxToken(`${targetHost}:${targetPort}`);
          const token = sessionToken || (info && info.token);
          if (token) {
            buf = Buffer.from(buf);
            token.copy(buf, 7);
            if (sessionToken) buf[6] = 0x02;
            if (tx === 0) console.log(`[local-relay] filled empty routing header token`);
          }
        } else if (RELAY_SESSION_HEADER_24 && sessionHeader && hdr.headerLen === 32 &&
                   sessionToken && hdr.token.equals(sessionToken)) {
          // Reuse the server's own 24-byte session header byte-for-byte, then the payload.
          buf = Buffer.concat([sessionHeader, buf.subarray(32)]);
        } else if (sessionToken && !loggedTokenMismatch && !hdr.token.equals(sessionToken)) {
          loggedTokenMismatch = true;
          console.log(`[local-relay] note: engine token differs from server session token`);
        }
        if (tx === 0) console.log(`[local-relay] engine sent UDMUX header (len=${hdr.headerLen}, type=${hdr.type}), passing through`);
        // Bytes 23..31 carry the token-generation signature; native rotates it per packet.
        if (RELAY_LOG_ALL && hdr.headerLen === 32 && (tx <= 8 || tx % 100 === 0)) {
          console.log(`[sig] tx#${tx} type=${hdr.type} extra=${hdr.token ? buf.subarray(23, 32).toString('hex') : '-'} tokFirst=${hdr.token.subarray(0, 4).toString('hex')}`);
        }
      } else {
        // Engine sent raw RakNet — prepend UDMUX routing header
        const info = lookupUdmuxToken(`${targetHost}:${targetPort}`);
        const token = sessionToken || (info && info.token);
        if (token) {
          const header = buildUdmuxHeader(token, info ? info.pepperId : 0, info ? info.tokenGenAlgorithm : 0, !!sessionToken);
          buf = Buffer.concat([header, buf]);
          if (tx === 0) console.log(`[local-relay] prepended ${header.length}B UDMUX routing header`);
        }
      }

      tx++;
      txBytes += buf.length;
      if (hdr) lastTxHeader = Buffer.from(buf.subarray(0, hdr.headerLen));
      if (RELAY_LOG_ALL) {
        const outHdr = parseUdmuxHeader(buf);
        const outPayload = outHdr ? buf.subarray(outHdr.headerLen) : buf;
        const outId = outPayload.length ? outPayload[0] : -1;
        console.log(`[pkt] tx ${buf.length} hdr=${outHdr ? outHdr.headerLen : 0} t=${outHdr ? outHdr.type : '-'} id=0x${outId.toString(16)}`);
      } else if (RELAY_LOG && (tx <= 12 || tx % 200 === 0)) {
        console.log(`[local-relay] tx #${tx} ${buf.length}B head=${redactHeader(buf).slice(0, 16)}`);
      }
      if (RELAY_DROP_TX_AFTER && tx > RELAY_DROP_TX_AFTER) {
        if (tx === RELAY_DROP_TX_AFTER + 1) console.log(`[drop] suppressing client packets after #${RELAY_DROP_TX_AFTER}`);
      } else {
        for (let copy = 0; copy < RELAY_DUP_TX; copy++) {
          udp.send(buf, targetPort, targetHost, (err) => {
            if (err) console.error('[local-relay] udp send error:', err.message);
          });
        }
      }
    }
  });

  ws.on('close', () => {
    if (statsTimer) { clearInterval(statsTimer); statsTimer = null; }
    console.log(`[local-relay] closed ${targetHost || '?'}:${targetPort || '?'} tx=${tx} rx=${rx}`);
    if (udp) { udp.close(); udp = null; }
  });

  ws.on('error', (err) => {
    console.error('[local-relay] ws error:', err.message);
    if (statsTimer) { clearInterval(statsTimer); statsTimer = null; }
    if (udp) { udp.close(); udp = null; }
  });
}

// The engine's RbxTransport needs a WHIP endpoint; start our local one unless a bridge is
// already listening. Set NO_WHIP=1 to run only the UDP relay.
function startWhipBridge() {
  if (process.env.NO_WHIP === '1') return;
  const net = require('net');
  const probe = net.createConnection({ port: 4308, host: '127.0.0.1' });
  probe.on('connect', () => {
    probe.destroy();
    console.log('[whip] existing bridge already listening on 4308');
  });
  probe.on('error', () => {
    const { spawn } = require('child_process');
    const child = spawn(process.execPath, [path.join(BASE, 'whip.js')], {
      cwd: BASE,
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    child.on('exit', (code) => console.log(`[whip] bridge exited (${code})`));
    console.log('[whip] started local WHIP bridge');
  });
}

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\nRoblox WASM local server running at:\n`);
  console.log(`  http://localhost:${PORT}/games/start`);
  console.log(`  http://localhost:${PORT}/games/start?placeId=YOUR_PLACE_ID\n`);
  console.log(`Engine: ${ENGINE_VERSION}`);
  console.log(`Build:  ${BUILD_ID}\n`);
  startWhipBridge();
  pruneEncodedCache();
  warmEncodedAssets();

  setInterval(() => {
    if (proxyStats.hits || proxyStats.misses) {
      console.log(`[cache] proxy ${proxyStats.hits} hit / ${proxyStats.misses} miss / ${proxyStats.coalesced} coalesced, ${(proxyCacheBytes / 1048576).toFixed(1)}MB resident, ${(proxyStats.bytesServed / 1048576).toFixed(1)}MB served locally`);
    }
    if (assetStats.served) {
      console.log(`[cache] assets ${assetStats.served} sent (${(assetStats.bytes / 1048576).toFixed(1)}MB), ${assetStats.notModified} not-modified`);
    }
  }, 60000);
});
