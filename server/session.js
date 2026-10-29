const fs = require('fs');
const path = require('path');
const { BASE } = require('./config');
const { readBody, sendJson } = require('./shared');
const { clearProxyCache } = require('./proxy-cache');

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
  clearProxyCache();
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
  clearProxyCache();
  console.log(`[session] signed in as ${who.name} from the launcher`);
  sendJson(res, 200, { signedIn: true, name: who.name, displayName: who.displayName });
}

module.exports = {
  storeCookies,
  cookieHeader,
  handleSessionGet,
  handleSessionPost,
  handleSessionDelete,
};
