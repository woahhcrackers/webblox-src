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

module.exports = {
  handleShaderPost,
};
