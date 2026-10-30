const { ISOLATION_HEADERS, readBody } = require('./shared');

const { noteScene } = require('./place-cache');
const { clientId } = require('./delivered');
const { SAVE_ASSETS } = require('./asset-files');

const SCENE_URL = /^https:\/\/apis\.roblox\.com\/webblox\/scene(?:\?|$)/;
const ENGINE_URL = /^https:\/\/apis\.roblox\.com\/webblox\/settings(?:\?|$)/;
const WAIT_MS = 25000;

let settings = {};
let version = 0;
let waiters = [];

function send(res, body) {
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...ISOLATION_HEADERS });
  res.end(JSON.stringify(body));
}

function publish() {
  version++;
  const ready = waiters;
  waiters = [];
  for (const waiter of ready) waiter();
}

function isEngineSettingsUrl(targetUrl) {
  return ENGINE_URL.test(targetUrl);
}

function isSceneUrl(targetUrl) {
  return SCENE_URL.test(targetUrl);
}

function handleScene(req, res, targetUrl) {
  if (SAVE_ASSETS) {
    const query = new URL(targetUrl).searchParams;
    let items = null;
    try { items = JSON.parse(query.get('items')); } catch {}
    if (Array.isArray(items)) noteScene(query.get('place'), items, clientId(req));
  }
  send(res, { enabled: SAVE_ASSETS });
}

function handleEngineSettings(res, targetUrl) {
  let update = null;
  try { update = JSON.parse(new URL(targetUrl).searchParams.get('set')); } catch {}
  if (update && typeof update === 'object' && !Array.isArray(update)) {
    let changed = false;
    for (const [key, value] of Object.entries(update)) {
      if (!['string', 'number', 'boolean'].includes(typeof value) || settings[key] === value) continue;
      settings[key] = value;
      changed = true;
    }
    if (changed) publish();
  }
  send(res, settings);
}

async function handlePageSettings(req, res, url) {
  if (req.method === 'POST') {
    const body = await readBody(req);
    try {
      const posted = JSON.parse(body.toString('utf8'));
      if (posted && typeof posted === 'object' && !Array.isArray(posted)) settings = posted;
    } catch {}
    return send(res, { version, settings });
  }
  const after = Number(url.searchParams.get('after'));
  if (!Number.isFinite(after) || after < version) return send(res, { version, settings });
  const timer = setTimeout(() => {
    waiters = waiters.filter(w => w !== wake);
    send(res, { version, settings });
  }, WAIT_MS);
  const wake = () => {
    clearTimeout(timer);
    send(res, { version, settings });
  };
  waiters.push(wake);
  req.on('close', () => {
    clearTimeout(timer);
    waiters = waiters.filter(w => w !== wake);
  });
}

module.exports = { isEngineSettingsUrl, handleEngineSettings, isSceneUrl, handleScene, handlePageSettings };
