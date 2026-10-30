const fs = require('fs');
const path = require('path');
const { PUBLIC_DIR } = require('./config');
const { ISOLATION_HEADERS, readBody } = require('./shared');

// Shared shader warm-up list. Pages report the programs the engine links; the list is served
// as a static file, so every browser (and every fresh clone, once it is committed) pre-links
// them on its first join instead of only after it has played once.
const SHADER_FILE = path.join(PUBLIC_DIR, 'gen', 'shader-warmup.json');
const SHADER_LIMIT = 4000;
const SHADER_SOURCE_MAX = 256 * 1024;
const BODY_LIMIT = 32 * 1024 * 1024;

let programs = null;
let count = 0;
let saving = false;
let dirty = false;

function load() {
  if (programs) return;
  programs = new Map();
  try {
    const data = JSON.parse(fs.readFileSync(SHADER_FILE, 'utf8'));
    if (data && data.programs && typeof data.programs === 'object') {
      for (const [key, rec] of Object.entries(data.programs)) programs.set(key, rec);
    }
  } catch {}
  count = programs.size;
}

async function save() {
  if (saving) {
    dirty = true;
    return;
  }
  saving = true;
  try {
    do {
      dirty = false;
      const sorted = {};
      for (const key of [...programs.keys()].sort()) sorted[key] = programs.get(key);
      const tmp = SHADER_FILE + '.tmp';
      await fs.promises.writeFile(tmp, JSON.stringify({ version: 1, programs: sorted }));
      await fs.promises.rename(tmp, SHADER_FILE);
    } while (dirty);
  } catch (err) {
    console.error('[shaders] could not save the warm-up list:', err.message);
  } finally {
    saving = false;
  }
}

async function handleShaderPost(req, res) {
  const body = await readBody(req, BODY_LIMIT);
  if (!body) {
    if (!res.headersSent) res.writeHead(413, ISOLATION_HEADERS);
    res.end();
    return;
  }
  const incoming = JSON.parse(body.toString('utf8'));
  load();
  let added = 0;
  for (const rec of Array.isArray(incoming) ? incoming : []) {
    if (count >= SHADER_LIMIT) break;
    if (!rec || typeof rec.key !== 'string' || !/^[0-9a-f]{16}$/.test(rec.key) || programs.has(rec.key)) continue;
    if (typeof rec.vs !== 'string' || typeof rec.fs !== 'string') continue;
    if (rec.vs.length > SHADER_SOURCE_MAX || rec.fs.length > SHADER_SOURCE_MAX) continue;
    const attribs = Array.isArray(rec.attribs) ? rec.attribs.filter(a => typeof a === 'string' && a.length < 256) : [];
    programs.set(rec.key, { vs: rec.vs, fs: rec.fs, attribs });
    count++;
    added++;
  }
  if (added) {
    console.log(`[shaders] added ${added} program(s) to the warm-up list (${count} total)`);
    save();
  }
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...ISOLATION_HEADERS });
  res.end(JSON.stringify({ added, total: count }));
}

module.exports = {
  handleShaderPost,
};
