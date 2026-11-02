const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const { decodePng, encodePng } = require('./png');
const { blake2b } = require('./blake2b');
const { encodeForRoblox, COMPILE_FLAGS } = require('./luau-bytecode');

const ROOT = path.join(__dirname, '..');
const { ENGINE_VERSION } = require('../server/config');

const PATCHED_VERSION = 'version-75f1039cb4964863';

const args = process.argv.slice(2);
const CHECK = args.includes('--check');
const argValue = name => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const LOGO = path.resolve(argValue('--logo') || path.join(ROOT, 'art', 'new logo.png'));

function findBundle() {
  const given = argValue('--bundle');
  if (given) return path.resolve(given);
  return path.join(ROOT, 'public', 'engine');
}

const BUNDLE = findBundle();
const BUNDLE_VERSION = argValue('--bundle') ? path.basename(BUNDLE) : ENGINE_VERSION;
const results = [];
const report = (name, status, detail = '') => results.push({ name, status, detail });

function writeFile(file, data) {
  if (CHECK) return;
  fs.writeFileSync(file, data);
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

function ddsExpectedSize(buf) {
  if (buf.length < 128 || buf.toString('ascii', 0, 4) !== 'DDS ') return null;
  const height = buf.readUInt32LE(12);
  const width = buf.readUInt32LE(16);
  const mips = Math.max(1, buf.readUInt32LE(28));
  const fourcc = buf.toString('ascii', 84, 88);
  const caps2 = buf.readUInt32LE(112);
  const blockBytes = { DXT1: 8, ATI1: 8, BC4U: 8, DXT3: 16, DXT5: 16, ATI2: 16, BC5U: 16 }[fourcc];
  if (!blockBytes) return null;
  const faces = caps2 & 0x200 ? 6 : 1;
  let total = 0;
  for (let f = 0; f < faces; f++) {
    let w = width, h = height;
    for (let level = 0; level < mips; level++) {
      total += Math.max(1, Math.ceil(w / 4)) * Math.max(1, Math.ceil(h / 4)) * blockBytes;
      w = Math.max(1, w >> 1);
      h = Math.max(1, h >> 1);
    }
  }
  return 128 + total;
}

function patchTextEncodedTextures() {
  const name = 'Sky textures (undo UTF-8 mangling)';
  let repaired = 0, healthy = 0;
  const unrepairable = [];
  for (const file of walk(BUNDLE)) {
    if (!/\.(tex|dds)$/i.test(file)) continue;
    const buf = fs.readFileSync(file);
    const expected = ddsExpectedSize(buf);
    if (expected === null) continue;
    if (expected === buf.length) { healthy++; continue; }
    const text = buf.toString('utf8');
    const fixed = Buffer.from(text, 'latin1');
    const roundTrips = Buffer.from(text, 'utf8').equals(buf) && fixed.toString('latin1') === text;
    if (roundTrips && fixed.length === expected) {
      writeFile(file, fixed);
      repaired++;
    } else {
      unrepairable.push(path.relative(BUNDLE, file));
    }
  }
  if (unrepairable.length) report(name, 'FAILED', `${unrepairable.length} texture(s) have the wrong size and are not UTF-8 damage: ${unrepairable.slice(0, 3).join(', ')}`);
  else if (repaired) report(name, CHECK ? 'needed' : 'applied', `${repaired} repaired, ${healthy} already correct`);
  else report(name, 'already applied', `${healthy} textures checked`);
}

function patchAuthLogo() {
  const name = 'Login screen logo';
  const target = path.join(BUNDLE, 'ExtraContent', 'textures', 'ui', 'LuaApp', 'graphic', 'Auth', 'logo_white_1x.png');
  if (!fs.existsSync(LOGO)) return report(name, 'FAILED', `logo source not found: ${LOGO}`);
  if (!fs.existsSync(target)) return report(name, 'FAILED', `asset not found: ${path.relative(BUNDLE, target)}`);
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'webblox-logo-')), 'logo.png');
  try {
    execFileSync(process.execPath, [path.join(__dirname, 'make-logo.js'), LOGO, tmp], { stdio: 'pipe' });
    const built = fs.readFileSync(tmp);
    const current = decodePng(fs.readFileSync(target));
    if (Buffer.from(decodePng(built).rgba).equals(Buffer.from(current.rgba))) return report(name, 'already applied');
    writeFile(target, built);
    report(name, CHECK ? 'needed' : 'applied');
  } finally {
    fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
  }
}

function logoCoverage() {
  const { width, height, rgba } = decodePng(fs.readFileSync(LOGO));
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (rgba[(y * width + x) * 4 + 3]) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) throw new Error('logo source is fully transparent');
  const w = x1 - x0 + 1, h = y1 - y0 + 1;
  const alpha = new Float64Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) alpha[y * w + x] = rgba[((y + y0) * width + x + x0) * 4 + 3];
  }
  return { width: w, height: h, alpha };
}

function areaResample(src, sw, sh, dw, dh) {
  const resampleAxis = (input, inLen, outLen, lines, stride, step) => {
    const out = new Float64Array(outLen * lines);
    const scale = inLen / outLen;
    for (let line = 0; line < lines; line++) {
      for (let o = 0; o < outLen; o++) {
        const start = o * scale, end = start + scale;
        let sum = 0;
        for (let i = Math.floor(start); i < Math.min(inLen, Math.ceil(end)); i++) {
          const cover = Math.min(end, i + 1) - Math.max(start, i);
          if (cover > 0) sum += input[line * stride + i * step] * cover;
        }
        out[line * outLen + o] = sum / scale;
      }
    }
    return out;
  };
  const horizontal = resampleAxis(src, sw, dw, sh, sw, 1);
  const transposed = new Float64Array(dw * sh);
  for (let y = 0; y < sh; y++) for (let x = 0; x < dw; x++) transposed[x * sh + y] = horizontal[y * dw + x];
  const vertical = resampleAxis(transposed, sh, dh, dw, sh, 1);
  const out = new Uint8Array(dw * dh);
  for (let x = 0; x < dw; x++) {
    for (let y = 0; y < dh; y++) out[y * dw + x] = Math.max(0, Math.min(255, Math.round(vertical[x * dh + y])));
  }
  return out;
}

const SHEET_DIR = ['ExtraContent', 'LuaPackages', 'Packages', '_Index', 'FoundationImages', 'FoundationImages', 'SpriteSheets'];
const SPRITE_TOLERANCE = 40;
const WORDMARK_BOXES = [
  { sheet: 'img_set_1x_1.png', x: 0, y: 456, w: 188, h: 36, visibleY: 461, visible: 26 },
  { sheet: 'img_set_2x_3.png', x: 0, y: 403, w: 376, h: 70, visibleY: 412, visible: 52 },
  { sheet: 'img_set_3x_3.png', x: 0, y: 883, w: 564, h: 105, visibleY: 897, visible: 78 },
];

function patchWordmarkSprites() {
  const name = 'Home header wordmark sprites';
  if (BUNDLE_VERSION !== PATCHED_VERSION) return report(name, 'FAILED', `sprite positions were measured on ${PATCHED_VERSION}; re-derive them for this engine`);
  if (!fs.existsSync(LOGO)) return report(name, 'FAILED', `logo source not found: ${LOGO}`);
  const logo = logoCoverage();
  let changed = 0;
  for (const box of WORDMARK_BOXES) {
    const file = path.join(BUNDLE, ...SHEET_DIR, box.sheet);
    const { width, height, rgba } = decodePng(fs.readFileSync(file));
    const next = new Uint8Array(rgba);
    const scale = Math.min(box.w / logo.width, box.visible / logo.height);
    const lw = Math.round(logo.width * scale), lh = Math.round(logo.height * scale);
    const alpha = areaResample(logo.alpha, logo.width, logo.height, lw, lh);
    const ox = box.x, oy = box.visibleY + ((box.visible - lh) >> 1);
    for (let y = box.y; y < box.y + box.h; y++) next.fill(0, (y * width + box.x) * 4, (y * width + box.x + box.w) * 4);
    for (let y = 0; y < lh; y++) {
      for (let x = 0; x < lw; x++) {
        const i = ((oy + y) * width + ox + x) * 4;
        next[i] = next[i + 1] = next[i + 2] = 255;
        next[i + 3] = alpha[y * lw + x];
      }
    }
    let maxDiff = 0;
    for (let y = box.y; y < box.y + box.h; y++) {
      for (let i = (y * width + box.x) * 4; i < (y * width + box.x + box.w) * 4; i++) {
        const d = Math.abs(next[i] - rgba[i]);
        if (d > maxDiff) maxDiff = d;
      }
    }
    if (maxDiff <= SPRITE_TOLERANCE) continue;
    writeFile(file, encodePng(width, height, next));
    changed++;
  }
  report(name, changed ? (CHECK ? 'needed' : 'applied') : 'already applied', changed ? `${changed} sheet(s) redrawn` : '');
}

const OP_LOADN = (4 * 227) & 0xff;
const loadnPair = (x, y) => {
  const b = Buffer.alloc(8);
  b[0] = OP_LOADN; b[1] = 3; b.writeInt16LE(x, 2);
  b[4] = OP_LOADN; b[5] = 4; b.writeInt16LE(y, 6);
  return b;
};
const double = n => { const b = Buffer.alloc(8); b.writeDoubleLE(n); return b; };
const RECT_EDITS = [
  { offset: [[0, 456], [0, 461]], size: [[188, 36], [188, 26]] },
  { offset: [[0, 402], [0, 412]], size: [[376, 72], [376, 52]] },
  { offset: [[0, 882], [0, 897]], size: [[564, 108], [564, 78]] },
];
const ASPECT = [double(188 / 36), double(188 / 26)];

function replaceAll(buf, from, to) {
  let count = 0;
  for (let i = buf.indexOf(from); i >= 0; i = buf.indexOf(from, i + to.length)) {
    to.copy(buf, i);
    count++;
  }
  return count;
}

const BYTECODE_EDITS = [
  {
    from: Buffer.from('020000004d01030e0300000065006800fb0302009f0301020e030700fb0300004d03034904000000520402009f0302025201030065005e00', 'hex'),
    to: Buffer.from('020000004d01030e0300000065006800fb0302009f03010200000000fb0300004d03034904000000520402009f0302025201030065005e00', 'hex'),
  },
  {
    from: Buffer.from('fb0100004d010107000000004d0101de01000000fb0200004d020207000000004d0202ba020000000e020600520201000e020400f001020003000080a9020001', 'hex'),
    to: Buffer.from('6f010c0065003400000000004d0101de01000000fb0200004d020207000000004d0202ba020000000e020600520201000e020400f001020003000080a9020001', 'hex'),
  },
];

function patchScriptSource(src) {
  const out = Buffer.from(src);
  let edits = 0, applied = 0;
  for (const edit of RECT_EDITS) {
    const oldOffset = loadnPair(...edit.offset[0]);
    const oldSize = loadnPair(...edit.size[0]);
    for (let i = out.indexOf(oldOffset); i >= 0; i = out.indexOf(oldOffset, i + 8)) {
      const s = out.indexOf(oldSize, i + 8);
      if (s < 0 || s - i > 48) continue;
      loadnPair(...edit.offset[1]).copy(out, i);
      loadnPair(...edit.size[1]).copy(out, s);
      edits++;
    }
    const newOffset = loadnPair(...edit.offset[1]);
    for (let i = out.indexOf(newOffset); i >= 0; i = out.indexOf(newOffset, i + 8)) {
      const s = out.indexOf(loadnPair(...edit.size[1]), i + 8);
      if (s >= 0 && s - i <= 48) applied++;
    }
  }
  edits += replaceAll(out, ASPECT[0], ASPECT[1]);
  if (out.includes(ASPECT[1])) applied++;
  for (const edit of BYTECODE_EDITS) {
    edits += replaceAll(out, edit.from, edit.to);
    if (out.includes(edit.to)) applied++;
  }
  return { out, edits, applied };
}

function readChunks(data) {
  const chunks = [];
  let i = 32;
  while (i < data.length) {
    const name = data.toString('latin1', i, i + 4);
    const compressed = data.readUInt32LE(i + 4);
    const uncompressed = data.readUInt32LE(i + 8);
    const reserved = data.readUInt32LE(i + 12);
    const raw = data.subarray(i, i + 16 + (compressed || uncompressed));
    const payload = raw.subarray(16);
    chunks.push({ name, compressed: compressed !== 0, reserved, raw, payload, body: null });
    i += 16 + (compressed || uncompressed);
    if (name === 'END\0') break;
  }
  return chunks;
}

function chunkBody(chunk) {
  if (!chunk.decoded) chunk.decoded = chunk.compressed ? zlib.zstdDecompressSync(chunk.payload) : chunk.payload;
  return chunk.decoded;
}

function encodeChunk(chunk) {
  if (!chunk.body) return chunk.raw;
  const header = Buffer.alloc(16);
  header.write(chunk.name, 0, 'latin1');
  if (chunk.compressed) {
    const packed = zlib.zstdCompressSync(chunk.body, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 19 } });
    header.writeUInt32LE(packed.length, 4);
    header.writeUInt32LE(chunk.body.length, 8);
    header.writeUInt32LE(chunk.reserved, 12);
    return Buffer.concat([header, packed]);
  }
  header.writeUInt32LE(0, 4);
  header.writeUInt32LE(chunk.body.length, 8);
  header.writeUInt32LE(chunk.reserved, 12);
  return Buffer.concat([header, chunk.body]);
}

function splitStrings(blob, count) {
  const list = [];
  let j = 0;
  for (let k = 0; k < count; k++) {
    const len = blob.readUInt32LE(j);
    list.push(blob.subarray(j + 4, j + 4 + len));
    j += 4 + len;
  }
  return { list, tail: blob.subarray(j) };
}

const LUA_DIR = path.join(__dirname, 'lua');

function luauModule(name) {
  const source = path.join(LUA_DIR, `${name}.luau`);
  const built = path.join(LUA_DIR, `${name}.bytecode`);
  try {
    const compiled = execFileSync('luau-compile', ['--binary', '-O2', '-g1', `--fflags=${COMPILE_FLAGS.join(',')}`, source], { stdio: ['ignore', 'pipe', 'pipe'] });
    const encoded = encodeForRoblox(compiled);
    if (!fs.existsSync(built) || !fs.readFileSync(built).equals(encoded)) writeFile(built, encoded);
    return encoded;
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error(`luau-compile failed on ${name}.luau: ${String(err.stderr || err.message).trim()}`);
    return fs.readFileSync(built);
  }
}

const SCRIPT_REPLACEMENTS = {
  PlayerChoiceTranslationSettingInitializer: 'GraphicsSettings',
};

function patchModelFile(rel, replacements = {}) {
  const name = `Lua header patch: ${path.basename(rel)}`;
  const file = path.join(BUNDLE, rel);
  if (!fs.existsSync(file)) return report(name, 'FAILED', 'file not found');
  if (typeof zlib.zstdDecompressSync !== 'function') return report(name, 'FAILED', 'needs Node 22.15 or newer (zstd)');
  const data = fs.readFileSync(file);
  if (data.toString('latin1', 0, 8) !== '<roblox!') return report(name, 'FAILED', 'not a binary Roblox model');
  const chunks = readChunks(data);
  let moduleClass = null, moduleCount = 0;
  for (const chunk of chunks.filter(c => c.name === 'INST')) {
    const body = chunkBody(chunk);
    const classId = body.readUInt32LE(0);
    const nameLen = body.readUInt32LE(4);
    if (body.toString('latin1', 8, 8 + nameLen) === 'ModuleScript') {
      moduleClass = classId;
      moduleCount = body.readUInt32LE(9 + nameLen);
    }
  }
  if (moduleClass === null) return report(name, 'FAILED', 'no ModuleScript class');
  const sourceChunk = chunks.find(c => {
    if (c.name !== 'PROP') return false;
    const body = chunkBody(c);
    const nameLen = body.readUInt32LE(4);
    return body.readUInt32LE(0) === moduleClass && body.toString('latin1', 8, 8 + nameLen) === 'Source';
  });
  if (!sourceChunk) return report(name, 'FAILED', 'no Source property');
  const body = chunkBody(sourceChunk);
  const prefixLen = 9 + body.readUInt32LE(4);
  const { list, tail } = splitStrings(body.subarray(prefixLen), moduleCount);
  const nameChunk = chunks.find(c => {
    if (c.name !== 'PROP') return false;
    const nb = chunkBody(c);
    const nameLen = nb.readUInt32LE(4);
    return nb.readUInt32LE(0) === moduleClass && nb.toString('latin1', 8, 8 + nameLen) === 'Name';
  });
  const names = nameChunk
    ? splitStrings(chunkBody(nameChunk).subarray(9 + chunkBody(nameChunk).readUInt32LE(4)), moduleCount).list.map(n => n.toString('utf8'))
    : [];
  const builds = new Map(Object.entries(replacements).map(([script, module]) => [script, luauModule(module)]));
  const replaced = new Set();
  const changedIndexes = [];
  let edits = 0, applied = 0;
  const sources = list.map((src, k) => {
    const build = builds.get(names[k]);
    if (build) {
      replaced.add(names[k]);
      if (src.equals(build)) {
        applied++;
        return src;
      }
      edits++;
      changedIndexes.push(k);
      return build;
    }
    const result = patchScriptSource(src);
    applied += result.applied;
    if (!result.edits) return src;
    edits += result.edits;
    changedIndexes.push(k);
    return result.out;
  });
  const missing = Object.keys(replacements).filter(script => !replaced.has(script));
  if (missing.length) return report(name, 'FAILED', `script(s) not found: ${missing.join(', ')}`);
  if (!edits) {
    return applied ? report(name, 'already applied') : report(name, 'FAILED', 'neither the original nor the patched bytecode was found; re-derive the rect and aspect constants');
  }
  const parts = [body.subarray(0, prefixLen)];
  for (const src of sources) {
    const len = Buffer.alloc(4);
    len.writeUInt32LE(src.length);
    parts.push(len, src);
  }
  parts.push(tail);
  sourceChunk.body = Buffer.concat(parts);
  const hashChunk = chunks.find(c => c.name === 'HASH');
  if (hashChunk) {
    const hashes = Buffer.from(chunkBody(hashChunk));
    const count = hashes.readUInt32LE(0);
    const size = hashes.readUInt16LE(4);
    if (count !== moduleCount || size !== 16) return report(name, 'FAILED', `unexpected HASH layout (${count} x ${size})`);
    for (const k of changedIndexes) blake2b(sources[k], 16).copy(hashes, 6 + 16 * k);
    hashChunk.body = hashes;
  }
  writeFile(file, Buffer.concat([data.subarray(0, 32), ...chunks.map(encodeChunk)]));
  report(name, CHECK ? 'needed' : 'applied', `${edits} edit(s) in ${changedIndexes.length} script(s)`);
}

const REQUIRED_FLAGS = {
  FFlagEnableCoreContentBadge2: 'False',
  FFlagDebugSkipPostTtiSignatureVerification: 'True',
  DFFlagDebugSkipPostTtiSignatureVerification: 'True',
  FFlagDebugSkipOtaPatchVerification: 'True',
  DFFlagDebugSkipOtaPatchVerification: 'True',
  DFIntNumConcurrentBatchWorkflowsPerAssetProviderInstance: '16',
  FFlagUIGpuGradient12: 'False',
  FFlagNetworkPerfTestClientAnalysis5: 'False',
  FIntTM2NotSupportedUserMask: '3186654',
  FIntTM2SupportedUserMask: '16',
  FIntMaxCloudAssetDimension: '4096',
  FFlagSmoothClusterUseTextureArrays: 'True',
  FFlagRenderLightIndexTexture2D: 'False',
  DFFlagRenderShadowMapInvertChartProcessingOrder: 'True',
  FFlagRenderFixCullHandleTransfer: 'True',
  FFlagShadowFValuesEnabled: 'True',
  FFlagTerrainShadowSkirtMainCamera: 'True',
  FIntGLESUboBufferPaddingBytes: '16384',
};

function patchFlags() {
  const name = 'WebFlags.json overrides';
  const file = path.join(BUNDLE, 'WebFlags.json');
  const data = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { applicationSettings: {} };
  data.applicationSettings = data.applicationSettings || {};
  const missing = Object.entries(REQUIRED_FLAGS).filter(([k, v]) => data.applicationSettings[k] !== v);
  if (!missing.length) return report(name, 'already applied');
  for (const [k, v] of missing) data.applicationSettings[k] = v;
  writeFile(file, JSON.stringify(data, null, 4) + '\n');
  report(name, CHECK ? 'needed' : 'applied', `${missing.length} flag(s) set`);
}

const WORDING = [
  ['"aria-label","Loading Roblox"', '"aria-label","Loading WebBlox"', 1],
  ['t?"Joining experience":"Roblox"', 't?"Joining experience":""', 1],
  ['`Downloading Roblox\\u2026', '`Downloading WebBlox\\u2026', 2],
  ['"aria-label","Unable to join Roblox"', '"aria-label","Unable to join WebBlox"', 1],
  ['"Roblox is already running in another tab.', '"WebBlox is already running in another tab.', 1],
  ['async function Qe(){let e=await Ye();return e==="contended"?{kind:"contended"}:e!==null?{kind:"acquired",lease:e,mechanism:"navigator-locks"}:Ze()}', 'async function Qe(){return{kind:"unavailable"}}', 1],
  ['"Preparing Roblox\\u2026"', '"Preparing WebBlox\\u2026"', 1],
  ['"Failed to load Roblox. Please reload the page."', '"Failed to load WebBlox. Please reload the page."', 1],
  ['window.close(),window.location.replace("about:blank")', 'window.__webbloxExit()', 3],
  ['textContent="Close tab"', 'textContent="Leave"', 1],
  ['n=t.headers.get("Content-Encoding")?0:Number(t.headers.get("Content-Length"))||0', 'n=Number(t.headers.get("X-Decoded-Length"))||(t.headers.get("Content-Encoding")?0:Number(t.headers.get("Content-Length"))||0)', 1],
  ['${o(t)} / ${o(n)} MB (${Math.round(t/n*100)}%)', '${Math.round(t/n*100)}%', 1],
  ['t.src=o)}async reportPresentationFailure', 't.src=window.__webbloxImageUrl?window.__webbloxImageUrl(o):o)}async reportPresentationFailure', 1],
  ['parseFloat(new URLSearchParams(window.location.search).get("renderScale")||"")', 'parseFloat(new URLSearchParams(window.location.search).get("renderScale")||window.__webbloxRenderScale||"")', 1],
];

function patchStrings(name, fileName, list) {
  const file = path.join(BUNDLE, fileName);
  if (!fs.existsSync(file)) return report(name, 'FAILED', `${fileName} not found`);
  let text = fs.readFileSync(file, 'utf8');
  const count = (s, needle) => s.split(needle).length - 1;
  let replaced = 0;
  const unmatched = [];
  for (const [from, to, expected] of list) {
    if (count(text, from) === expected) {
      text = text.split(from).join(to);
      replaced++;
    } else if (count(text, to) !== expected) {
      unmatched.push(from);
    }
  }
  if (unmatched.length) return report(name, 'FAILED', `${unmatched.length} string(s) not found: ${unmatched[0]}`);
  if (!replaced) return report(name, 'already applied');
  writeFile(file, text);
  report(name, CHECK ? 'needed' : 'applied', `${replaced} string(s) replaced`);
}

function patchWording() {
  patchStrings('Loader patches in WasmPlayer.js', 'WasmPlayer.js', WORDING);
}

const WEBCLIENT = [
  ['function In(){if(!l._mainLoopChan){var e=new MessageChannel;l._mainLoopChan=e;var r=1,t=0;e.port1.onmessage=async function(){var n=performance.now()-t;n<r&&await new Promise(function(a){setTimeout(a,r-n)}),t=performance.now();try{await l._main_loop_iteration()}catch(a){console.error("main_loop_iteration threw",a)}e.port2.postMessage(0)},e.port2.postMessage(0)}}', 'function In(){if(!l._mainLoopChan){var e=new MessageChannel;l._mainLoopChan=e;var b=!1,t=0,f=typeof requestAnimationFrame=="function"&&typeof document!="undefined";async function k(){if(b||window.__webbloxFrameHold&&window.__webbloxFrameHold(k))return;b=!0;var s=performance.now();Ze.fresh&&Ze.fresh();var g=window.__webgpuGL;g&&(g.inIteration=!0);try{await l._main_loop_iteration()}catch(a){console.error("main_loop_iteration threw",a)}g&&g.frameEnd();t=performance.now(),b=!1;window.__webbloxFrameLate&&window.__webbloxFrameLate(t-s,k)}function d(){requestAnimationFrame(d),k()}e.port1.onmessage=function(){(!f||document.hidden||performance.now()-t>100)&&k(),setTimeout(function(){e.port2.postMessage(0)},16)},f&&requestAnimationFrame(d),e.port2.postMessage(0)}}', 1],
  ['Ze=()=>performance.timeOrigin+performance.now()', 'Ze=typeof document=="undefined"?()=>performance.timeOrigin+performance.now():((e,n=0,c=0,f=()=>(n++&15)==0?c=e+performance.now():c)=>(f.fresh=()=>{n=0},f))(performance.timeOrigin)', 1],
  ['function jr(){a_(),Ee.__instrumented||(Ee.__instrumented=!0,O.instrumentWasmImports(Ee));var e=', 'function jr(){a_(),Ee.__instrumented||(Ee.__instrumented=!0,O.instrumentWasmImports(Ee));typeof window<"u"&&(window.__webbloxImportPatches||[]).forEach(p=>p(Ee,Ce));typeof window>"u"&&globalThis.__wbThreadGl&&(importScripts(location.origin+"/js/gl-ops.js",location.origin+"/js/gl-thread.js"),globalThis.__wbInstallThreadGl(Ee,Ce));var e=', 1],
  ['e.postMessage({cmd:1,handlers:t,wasmMemory:Ce,wasmModule:fe})', 'e.postMessage({cmd:1,handlers:t,wasmMemory:Ce,wasmModule:fe,wbGl:globalThis.__webbloxThreadGl})', 1],
  ['Ce=t.wasmMemory,Gr(),fe=t.wasmModule,zr(),ri(),Nr()', 'Ce=t.wasmMemory,Gr(),fe=t.wasmModule,globalThis.__wbThreadGl=t.wbGl,zr(),ri(),Nr()', 1],
  ['try{await di(t.start_routine,t.arg)}', 'try{t.arg===2119827488?await globalThis.__wbHelperLoop(ie,Ce):await di(t.start_routine,t.arg)}', 1],
  ['n_(ie),fe=c,ie}function r(s)', 'n_(ie),fe=c,globalThis.__webbloxEngineExports=ie,ie}function r(s)', 1],
  ['console.log("[WebView JS] Setting iframe src to:",s),D.src=s', 'console.log("[WebView JS] Setting iframe src to:",s),D.src=window.__webbloxWebViewUrl?window.__webbloxWebViewUrl(s):s', 1],
];

function patchWebClient() {
  patchStrings('WebClient.js patches (web views, main loop)', 'WebClient.js', WEBCLIENT);
}

const BACKPORT_DIR = path.join(__dirname, 'backport');

function readLeb(buf, i, signed = false) {
  let r = 0n, s = 0n, b;
  do {
    b = buf[i++];
    r |= BigInt(b & 0x7f) << s;
    s += 7n;
  } while (b & 0x80);
  if (signed && (b & 0x40)) r -= 1n << s;
  return [Number(r), i];
}

function writeLeb(v, signed = false) {
  const out = [];
  let x = BigInt(v);
  for (;;) {
    const b = Number(x & 0x7fn);
    x >>= 7n;
    const done = signed ? ((x === 0n && !(b & 0x40)) || (x === -1n && (b & 0x40))) : x === 0n;
    out.push(done ? b : b | 0x80);
    if (done) return Buffer.from(out);
  }
}

function wasmSections(buf) {
  const list = [];
  let i = 8;
  while (i < buf.length) {
    const id = buf[i];
    const [size, j] = readLeb(buf, i + 1);
    list.push({ id, body: buf.subarray(j, j + size) });
    i = j + size;
  }
  return list;
}

function vecEntries(body) {
  const [count, start] = readLeb(body, 0);
  return { count, start };
}

function codeBodies(body) {
  const { count, start } = vecEntries(body);
  const out = [];
  let k = start;
  for (let n = 0; n < count; n++) {
    const [size, j] = readLeb(body, k);
    out.push(body.subarray(k, j + size));
    k = j + size;
  }
  return out;
}

function spliceBackport(src, bodiesWasm, plan) {
  const sections = wasmSections(src);
  const ported = wasmSections(bodiesWasm);
  const portedBodies = codeBodies(ported.find(s => s.id === 10).body);
  const fsec = ported.find(s => s.id === 3).body;
  const portedTypes = [];
  let { count, start } = vecEntries(fsec);
  for (let n = 0, k = start; n < count; n++) {
    const [t, j] = readLeb(fsec, k);
    portedTypes.push(t);
    k = j;
  }
  const code = sections.find(s => s.id === 10).body;
  const original = codeBodies(code);
  const defined = original.length;
  const replace = new Map();
  const appendBodies = [];
  const appendTypes = [];
  plan.order.forEach((idx, n) => {
    if (idx < plan.imports + defined) replace.set(idx - plan.imports, portedBodies[n]);
    else {
      appendBodies.push(portedBodies[n]);
      appendTypes.push(portedTypes[n]);
    }
  });
  const mainPattern = Buffer.from(plan.mainPatternHex, 'hex');
  const mainReplacement = Buffer.from(plan.mainReplacementHex, 'hex');
  const out = [src.subarray(0, 8)];
  for (const { id, body } of sections) {
    let next = body;
    if (id === 3) {
      const v = vecEntries(body);
      next = Buffer.concat([writeLeb(v.count + appendTypes.length), body.subarray(v.start), ...appendTypes.map(t => writeLeb(t))]);
    } else if (id === 4) {
      const v = vecEntries(body);
      const flags = body[v.start + 1];
      const [min, k] = readLeb(body, v.start + 2);
      let rest = body.subarray(k);
      const grown = min + plan.tableAdd.length;
      if (flags & 1) rest = Buffer.concat([writeLeb(grown), rest.subarray(readLeb(rest, 0)[1])]);
      next = Buffer.concat([writeLeb(1), Buffer.from([0x70, flags]), writeLeb(grown), rest]);
    } else if (id === 9) {
      const v = vecEntries(body);
      const [, afterConst] = readLeb(body, v.start + 2, true);
      const expr = body.subarray(v.start, afterConst + 1);
      const [n, k] = readLeb(body, afterConst + 1);
      next = Buffer.concat([writeLeb(1), expr, writeLeb(n + plan.tableAdd.length), body.subarray(k), ...plan.tableAdd.map(f => writeLeb(f))]);
    } else if (id === 10) {
      const parts = [writeLeb(defined + appendBodies.length)];
      original.forEach((b, n) => {
        let entry = replace.get(n) || b;
        if (n === plan.mainIndex - plan.imports) {
          const at = entry.indexOf(mainPattern);
          if (at < 0 || entry.indexOf(mainPattern, at + 1) >= 0) throw new Error('main exit sequence not found exactly once');
          entry = Buffer.concat([entry.subarray(0, at), mainReplacement, entry.subarray(at + mainPattern.length)]);
        }
        parts.push(entry);
      });
      next = Buffer.concat([...parts, ...appendBodies]);
    } else if (id === 11) {
      const v = vecEntries(body);
      const segs = Buffer.from(body.subarray(v.start));
      const sbrk = Buffer.alloc(4);
      sbrk.writeUInt32LE(plan.dataBase);
      const at = segs.indexOf(sbrk);
      if (at < 0 || segs.indexOf(sbrk, at + 1) >= 0) throw new Error('heap start not found exactly once in the data section');
      segs.writeUInt32LE(plan.dataBase + plan.reserve, at);
      const blob = Buffer.from(plan.dataHex, 'hex');
      const seg = Buffer.concat([Buffer.from([0x00, 0x41]), writeLeb(plan.dataBase, true), Buffer.from([0x0b]), writeLeb(blob.length), blob]);
      next = Buffer.concat([writeLeb(v.count + 1), segs, seg]);
    } else if (id === 12) {
      next = writeLeb(vecEntries(body).count + 1);
    }
    out.push(Buffer.from([id]), writeLeb(next.length), next);
  }
  return Buffer.concat(out);
}

const RENDER_THREAD_EXPORT = 'wb_thread_create';

function hasRenderThreads(data) {
  return data.includes(RENDER_THREAD_EXPORT);
}

function spliceRenderThreads(src, plan) {
  const sections = wasmSections(src);
  const original = codeBodies(sections.find(s => s.id === 10).body);
  const bare = entry => entry.subarray(readLeb(entry, 0)[1]);
  const sized = body => Buffer.concat([writeLeb(body.length), body]);
  const edited = new Map(plan.edits.map(edit => {
    const body = bare(original[edit.func - plan.imports]);
    const kept = [body.subarray(0, edit.keepStart), Buffer.from(edit.hex, 'hex'), body.subarray(body.length - edit.keepEnd)];
    return [edit.func - plan.imports, Buffer.concat(kept)];
  }));
  const added = plan.added.map(entry => (entry.moved === undefined ? Buffer.from(entry.hex, 'hex') : bare(original[entry.moved - plan.imports])));
  const out = [src.subarray(0, 8)];
  for (const { id, body } of sections) {
    let next = body;
    if (id === 3) {
      const v = vecEntries(body);
      next = Buffer.concat([writeLeb(v.count + added.length), body.subarray(v.start), ...plan.added.map(entry => writeLeb(entry.type))]);
    } else if (id === 7) {
      const v = vecEntries(body);
      const entries = plan.exports.map(([name, func]) => Buffer.concat([writeLeb(name.length), Buffer.from(name), Buffer.from([0]), writeLeb(func)]));
      next = Buffer.concat([writeLeb(v.count + entries.length), body.subarray(v.start), ...entries]);
    } else if (id === 10) {
      const parts = original.map((entry, index) => (edited.has(index) ? sized(edited.get(index)) : entry));
      next = Buffer.concat([writeLeb(original.length + added.length), ...parts, ...added.map(sized)]);
    }
    out.push(Buffer.from([id]), writeLeb(next.length), next);
  }
  return Buffer.concat(out);
}

function patchRenderThreads() {
  const name = 'Render threads in WebClient.wasm';
  const file = path.join(BUNDLE, 'WebClient.wasm');
  const planFile = path.join(BACKPORT_DIR, 'render-threads-plan.json');
  if (!fs.existsSync(file)) return report(name, 'FAILED', 'WebClient.wasm not found');
  if (!fs.existsSync(planFile)) return report(name, 'FAILED', 'tools/backport/render-threads-plan.json not found');
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  const data = fs.readFileSync(file);
  const sha = buf => require('crypto').createHash('sha256').update(buf).digest('hex');
  const hash = sha(data);
  if (hash === plan.patchedSha256) return report(name, 'already applied');
  if (hash !== plan.sourceSha256) return report(name, 'FAILED', 'WebClient.wasm is not the build the plan was derived from; re-derive it with tools/backport/render-threads.py');
  const out = spliceRenderThreads(data, plan);
  if (sha(out) !== plan.patchedSha256) return report(name, 'FAILED', 'spliced binary does not match the recorded result');
  writeFile(file, out);
  report(name, CHECK ? 'needed' : 'applied', `${plan.edits.length} function edit(s), ${plan.added.length} new function(s)`);
}

function patchHomeScreenBackport() {
  const name = 'Home screen backport in WebClient.wasm';
  const file = path.join(BUNDLE, 'WebClient.wasm');
  const planFile = path.join(BACKPORT_DIR, 'luaapp-plan.json');
  if (!fs.existsSync(file)) return report(name, 'FAILED', 'WebClient.wasm not found');
  if (!fs.existsSync(planFile)) return report(name, 'FAILED', 'tools/backport/luaapp-plan.json not found');
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  const data = fs.readFileSync(file);
  if (hasRenderThreads(data)) return report(name, 'already applied');
  const sha = buf => require('crypto').createHash('sha256').update(buf).digest('hex');
  const hash = sha(withoutLightingGates(data, plan.imports));
  if (hash === plan.patchedSha256 || hash === SYSTEM_THEME.patchedSha256) return report(name, 'already applied');
  if (hash !== plan.sourceSha256) return report(name, 'FAILED', 'WebClient.wasm is not the build the backport was derived from; re-derive it with tools/backport');
  const out = spliceBackport(data, fs.readFileSync(path.join(BACKPORT_DIR, 'luaapp-bodies.wasm')), plan);
  if (sha(out) !== plan.patchedSha256) return report(name, 'FAILED', 'spliced binary does not match the recorded result');
  writeFile(file, out);
  report(name, CHECK ? 'needed' : 'applied', `${plan.order.length} function(s), ${plan.tableAdd.length} table slot(s)`);
}

const SYSTEM_THEME = {
  vtableSlots: [5868, 5869, 5870, 5871],
  typeIndex: 2,
  valueOffset: 3600,
  patchedSha256: 'bedba389f4e922999ff630c4e21ab7bc05c46a29755cb237b9bdf0a11358daa2',
};

function u32s(list) {
  const b = Buffer.alloc(list.length * 4);
  list.forEach((v, i) => b.writeUInt32LE(v, i * 4));
  return b;
}

function patchSystemTheme() {
  const name = 'System theme provider in WebClient.wasm';
  const file = path.join(BUNDLE, 'WebClient.wasm');
  const plan = JSON.parse(fs.readFileSync(path.join(BACKPORT_DIR, 'luaapp-plan.json'), 'utf8'));
  const src = fs.readFileSync(file);
  const sections = wasmSections(src);
  const elem = sections.find(s => s.id === 9).body;
  const ev = vecEntries(elem);
  const [elemBase, afterConst] = readLeb(elem, ev.start + 2, true);
  const [elemCount] = readLeb(elem, afterConst + 1);
  const data = sections.find(s => s.id === 11).body;
  const original = u32s(SYSTEM_THEME.vtableSlots);
  const at = data.indexOf(original);
  if (at < 0) {
    const s = SYSTEM_THEME.vtableSlots;
    const patchedPrefix = u32s([s[0], s[1]]);
    for (let i = data.indexOf(patchedPrefix); i >= 0; i = data.indexOf(patchedPrefix, i + 1)) {
      const slot2 = data.readUInt32LE(i + 8), slot3 = data.readUInt32LE(i + 12);
      if (slot3 === slot2 + 1 && slot2 >= elemBase + elemCount - 2) return report(name, 'already applied');
    }
    return report(name, 'FAILED', 'provider vtable not found; re-derive SYSTEM_THEME for this engine');
  }
  if (data.indexOf(original, at + 1) >= 0) return report(name, 'FAILED', 'provider vtable pattern is not unique');
  const types = sections.find(s => s.id === 1).body;
  const tv = vecEntries(types);
  let k = tv.start;
  for (let n = 0; n < SYSTEM_THEME.typeIndex; n++) {
    const [np, a] = readLeb(types, k + 1);
    const [nr, b] = readLeb(types, a + np);
    k = b + nr;
  }
  if (!types.subarray(k, k + 5).equals(Buffer.from([0x60, 0x01, 0x7f, 0x01, 0x7f]))) return report(name, 'FAILED', 'type index does not match (i32) -> i32');
  const address = plan.dataBase + SYSTEM_THEME.valueOffset;
  const fnBody = code => Buffer.concat([writeLeb(code.length + 1), Buffer.from([0x00]), code]);
  const bodies = [
    fnBody(Buffer.concat([Buffer.from([0x41]), writeLeb(address, true), Buffer.from([0x28, 0x02, 0x00, 0x0b])])),
    fnBody(Buffer.from([0x41, 0x01, 0x0b])),
  ];
  const fsec = sections.find(s => s.id === 3).body;
  const firstNew = plan.imports + vecEntries(fsec).count;
  const newFuncs = bodies.map((_, i) => firstNew + i);
  const newSlots = newFuncs.map((_, i) => elemBase + elemCount + i);
  const out = [src.subarray(0, 8)];
  for (const { id, body } of sections) {
    let next = body;
    if (id === 3) {
      const v = vecEntries(body);
      next = Buffer.concat([writeLeb(v.count + bodies.length), body.subarray(v.start), ...bodies.map(() => writeLeb(SYSTEM_THEME.typeIndex))]);
    } else if (id === 4) {
      const v = vecEntries(body);
      const flags = body[v.start + 1];
      const [min, j] = readLeb(body, v.start + 2);
      let rest = body.subarray(j);
      const grown = min + bodies.length;
      if (flags & 1) rest = Buffer.concat([writeLeb(grown), rest.subarray(readLeb(rest, 0)[1])]);
      next = Buffer.concat([writeLeb(1), Buffer.from([0x70, flags]), writeLeb(grown), rest]);
    } else if (id === 9) {
      const [n, j] = readLeb(body, afterConst + 1);
      next = Buffer.concat([writeLeb(1), body.subarray(ev.start, afterConst + 1), writeLeb(n + bodies.length), body.subarray(j), ...newFuncs.map(f => writeLeb(f))]);
    } else if (id === 10) {
      const v = vecEntries(body);
      next = Buffer.concat([writeLeb(v.count + bodies.length), body.subarray(v.start), ...bodies]);
    } else if (id === 11) {
      next = Buffer.from(body);
      next.writeUInt32LE(newSlots[0], at + 8);
      next.writeUInt32LE(newSlots[1], at + 12);
    }
    out.push(Buffer.from([id]), writeLeb(next.length), next);
  }
  writeFile(file, Buffer.concat(out));
  report(name, CHECK ? 'needed' : 'applied', `theme value at ${address}`);
}

const API_ALLOWLIST_FLAG = 8196232;
const VULKAN_DESKTOP_NAME = 1118337;
const WEB_SHADER_PACK_NAME = 2155619;
const leb32 = v => Buffer.concat([Buffer.from([0x41]), writeLeb(v, true)]);
const LIGHTING_GATES = [19808, 19724].flatMap(func => [
  { func, from: Buffer.concat([leb32(API_ALLOWLIST_FLAG), Buffer.from([0x2d, 0x00, 0x00, 0x41, 0x01, 0x46])]), to: Buffer.concat([leb32(API_ALLOWLIST_FLAG), Buffer.from([0x2d, 0x00, 0x00, 0x41, 0x02, 0x46])]) },
  { func, from: Buffer.concat([leb32(VULKAN_DESKTOP_NAME), Buffer.from([0x10])]), to: Buffer.concat([leb32(WEB_SHADER_PACK_NAME), Buffer.from([0x10])]) },
]).concat([
  { func: 19724, from: Buffer.from([0x2d, 0x00, 0x5e, 0x41, 0x01, 0x47, 0x0d, 0x00]), to: Buffer.from([0x2d, 0x00, 0x5e, 0x41, 0x01, 0x46, 0x0d, 0x00]) },
]);

function functionBodies(buf, imports) {
  const code = wasmSections(buf).find(s => s.id === 10).body;
  const map = new Map();
  codeBodies(code).forEach((body, i) => map.set(imports + i, body));
  return map;
}

function gateState(body, edit) {
  const count = needle => {
    let n = 0;
    for (let i = body.indexOf(needle); i >= 0; i = body.indexOf(needle, i + 1)) n++;
    return n;
  };
  return { from: count(edit.from), to: count(edit.to) };
}

function withoutLightingGates(data, imports) {
  const copy = Buffer.from(data);
  const bodies = functionBodies(copy, imports);
  for (const edit of LIGHTING_GATES) {
    const body = bodies.get(edit.func);
    const at = body ? body.indexOf(edit.to) : -1;
    if (at >= 0) edit.from.copy(body, at);
  }
  return copy;
}

function patchLightingGates() {
  const name = 'Future lighting gates in WebClient.wasm';
  const file = path.join(BUNDLE, 'WebClient.wasm');
  const plan = JSON.parse(fs.readFileSync(path.join(BACKPORT_DIR, 'luaapp-plan.json'), 'utf8'));
  const data = fs.readFileSync(file);
  const bodies = functionBodies(data, plan.imports);
  const states = LIGHTING_GATES.map(edit => ({ edit, body: bodies.get(edit.func), state: bodies.has(edit.func) ? gateState(bodies.get(edit.func), edit) : null }));
  const done = s => s.state && s.state.to === 1 && s.state.from === 0;
  const pending = s => s.state && s.state.from === 1 && s.state.to === 0;
  if (states.every(done)) return report(name, 'already applied');
  const bad = states.find(s => !done(s) && !pending(s));
  if (bad) return report(name, 'FAILED', `function ${bad.edit.func} does not hold the expected API allowlist; re-derive LIGHTING_GATES for this engine`);
  const todo = states.filter(pending);
  for (const { edit, body } of todo) edit.to.copy(body, body.indexOf(edit.from));
  writeFile(file, data);
  report(name, CHECK ? 'needed' : 'applied', `${todo.length} edit(s) in ${new Set(todo.map(s => s.edit.func)).size} function(s)`);
}

const modelSteps = [
  () => patchModelFile(path.join('ExtraContent', 'models', 'UniversalApp', 'UniversalApp.rbxm')),
  () => patchModelFile(path.join('ExtraContent', 'models', 'InExperience', 'InExperience.rbxm'), SCRIPT_REPLACEMENTS),
];

const steps = args.includes('--models-only') ? modelSteps : [
  patchHomeScreenBackport,
  patchSystemTheme,
  patchLightingGates,
  patchRenderThreads,
  patchTextEncodedTextures,
  patchAuthLogo,
  patchWordmarkSprites,
  ...modelSteps,
  patchFlags,
  patchWording,
  patchWebClient,
];

console.log(`${CHECK ? 'Checking' : 'Patching'} ${path.relative(ROOT, BUNDLE) || BUNDLE}`);
for (const step of steps) {
  try {
    step();
  } catch (err) {
    report(step.name || 'patch', 'FAILED', err.message);
  }
}
const width = Math.max(...results.map(r => r.name.length));
for (const r of results) console.log(`  ${r.name.padEnd(width)}  ${r.status}${r.detail ? `  (${r.detail})` : ''}`);
const failed = results.filter(r => r.status === 'FAILED').length;
if (failed) {
  console.log(`\n${failed} patch(es) failed. The engine probably changed; the messages above say what to re-derive.`);
  process.exitCode = 1;
}
