const fs = require('fs');
const path = require('path');
const { BASE } = require('./config');
const { clearProxyCache } = require('./proxy-cache');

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

function forgetSession() {
  if (loadedSession === null) return;
  loadedSession = null;
  try { fs.unlinkSync(SESSION_FILE); } catch {}
  console.log('[session] signed out; removed .roblosecurity');
}

fs.watchFile(SESSION_FILE, { interval: 1000 }, (cur, prev) => {
  if (cur.mtimeMs === prev.mtimeMs && cur.size === prev.size) return;
  const change = loadSession();
  if (!change) return;
  clearProxyCache();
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

module.exports = {
  storeCookies,
  cookieHeader,
};
