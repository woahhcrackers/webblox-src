#!/usr/bin/env node
'use strict';

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');

const BASE = path.join(__dirname, '..');
const args = process.argv.slice(2);
const has = name => args.includes(`--${name}`);
const HEADED = has('headed');
const TIMEOUT_S = 90;
const valueOf = name => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : null;
};
const STAGE = valueOf('stage') ? path.resolve(valueOf('stage')) : null;
const PLANS = STAGE ? path.join(STAGE, 'plans') : path.join(__dirname, 'backport');
const PROFILE = JSON.parse(fs.readFileSync(path.join(PLANS, 'profile.json'), 'utf8'));
const THEME_ADDRESS = PROFILE.themeAddress;
const OUT = STAGE ? path.join(STAGE, 'smoke.png') : path.join(BASE, '.cache', 'smoke.png');
const STAGE_ENV = STAGE ? {
  WEBBLOX_ENGINE_DIR: path.join(STAGE, 'public', 'engine'),
  WEBBLOX_GEN_DIR: path.join(STAGE, 'public', 'gen'),
  WEBBLOX_INDEX_FILE: path.join(STAGE, 'public', 'index.html'),
  WEBBLOX_ENGINE_VERSION: PROFILE.version,
  WEBBLOX_NO_LAUNCHER_UPDATES: '1',
} : {};
const PATCH_ARGS = STAGE ? ['--bundle', path.join(STAGE, 'public', 'engine'), '--plans', PLANS] : [];

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? 'pass' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const home = os.homedir();
  const candidates = {
    darwin: [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Helium.app/Contents/MacOS/Helium',
    ],
    linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'],
    win32: [
      path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ],
  }[process.platform] || [];
  return candidates.find(p => fs.existsSync(p)) || null;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, res => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => { try { resolve(JSON.parse(data)); } catch (err) { reject(err); } });
    }).on('error', reject);
  });
}

async function waitFor(fn, seconds) {
  const until = Date.now() + seconds * 1000;
  while (Date.now() < until) {
    try {
      const value = await fn();
      if (value) return value;
    } catch {}
    await sleep(250);
  }
  return null;
}

function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', event => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });
  const opened = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  const send = (method, params = {}) => new Promise(resolve => {
    const n = ++id;
    pending.set(n, resolve);
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  const evaluate = async expression => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  return { opened, send, evaluate, close: () => ws.close() };
}

async function main() {
  console.log('WebBlox smoke test\n');

  let patchOutput = '';
  try {
    patchOutput = execFileSync(process.execPath, [path.join(__dirname, 'patch-engine.js'), '--check', ...PATCH_ARGS], { encoding: 'utf8' });
  } catch (err) {
    patchOutput = String(err.stdout || err.message);
  }
  const failed = patchOutput.split('\n').filter(l => /FAILED|needed/.test(l));
  check('engine patches are applied', failed.length === 0, failed.map(l => l.trim()).join('; '));

  const chrome = findChrome();
  if (!chrome) {
    check('a Chromium browser is installed', false, 'set CHROME_PATH');
    return;
  }

  const port = await freePort();
  const server = spawn(process.execPath, [path.join(BASE, 'server')], { cwd: BASE, env: { ...process.env, ...STAGE_ENV, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let serverLog = '';
  server.stdout.on('data', d => { serverLog += d; });
  server.stderr.on('data', d => { serverLog += d; });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'webblox-smoke-'));
  const debugPort = await freePort();
  let browser = null;
  try {
    const up = await waitFor(() => getJson(`http://127.0.0.1:${port}/__stats`), 20);
    check('server starts', Boolean(up));
    if (!up) return;
    const signedIn = /Loaded Roblox session/.test(serverLog);

    browser = spawn(chrome, [
      `--user-data-dir=${profile}`, `--remote-debugging-port=${debugPort}`, '--no-first-run', '--no-default-browser-check',
      '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
      '--window-size=1280,800', ...(HEADED ? [] : ['--headless=new']), 'about:blank',
    ], { stdio: 'ignore' });
    const targets = await waitFor(() => getJson(`http://127.0.0.1:${debugPort}/json`), 20);
    const page = targets && targets.find(t => t.type === 'page');
    check('browser starts', Boolean(page));
    if (!page) return;

    const tab = cdp(page.webSocketDebuggerUrl);
    await tab.opened;
    await tab.send('Page.enable');
    await tab.send('Page.navigate', { url: `http://localhost:${port}/?launcher=roblox` });

    const isolated = await waitFor(() => tab.evaluate('window.crossOriginIsolated === true'), 20);
    check('page is cross-origin isolated', Boolean(isolated));

    const loaded = await waitFor(() => tab.evaluate("(() => { const o = document.getElementById('loading-overlay'); return !o || o.hidden || o.classList.contains('loading-exiting'); })()"), TIMEOUT_S);
    check('loader finishes and the launcher starts', Boolean(loaded));

    const theme = await waitFor(() => tab.evaluate(`(() => { const M = window.Module; const H = M && (M.HEAP32 || (M.wasmMemory && new Int32Array(M.wasmMemory.buffer))); return H ? H[${THEME_ADDRESS} >> 2] : null; })()`), 30);
    check('device theme reaches the engine', theme === 1 || theme === 2, theme === 1 ? 'light' : theme === 2 ? 'dark' : String(theme));

    if (signedIn) {
      const policy = await tab.evaluate("fetch('/__proxy__/https://apis.roblox.com/guac-v2/v1/bundles/app-policy').then(r => r.json()).then(p => p.EnableWebViewSupport === true).catch(() => false)");
      check('app policy enables web views', policy === true);
      const token = fs.readFileSync(path.join(BASE, '.cache', 'proxy-token'), 'utf8').trim();
      const html = await new Promise(resolve => {
        http.get({ host: '127.0.0.1', port, path: '/__proxy__/https://www.roblox.com/my/account', headers: { Host: `localhost:${port}`, 'Sec-Fetch-Dest': 'iframe', Cookie: `webblox_token=${token}`, 'User-Agent': 'Mozilla/5.0 Chrome/141' } }, res => {
          let data = '';
          res.on('data', c => { data += c; });
          res.on('end', () => resolve(data));
        }).on('error', () => resolve(''));
      });
      check('web views render in the in-app layout', /data-is-in-app="true"/.test(html));
    } else {
      console.log('  skip  signed-in checks (no .roblosecurity)');
    }

    await sleep(3000);
    const shot = await tab.send('Page.captureScreenshot', { format: 'png' });
    if (shot.result && shot.result.data) {
      fs.mkdirSync(path.dirname(OUT), { recursive: true });
      fs.writeFileSync(OUT, Buffer.from(shot.result.data, 'base64'));
      console.log(`\n  screenshot: ${path.relative(BASE, OUT)}`);
    }
    tab.close();
  } finally {
    if (browser) browser.kill();
    server.kill();
    await sleep(500);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  }
}

main().catch(err => {
  check('smoke test ran', false, err.message);
}).finally(() => {
  const failures = results.filter(r => !r.ok).length;
  console.log(`\n${failures ? `${failures} check(s) failed` : 'all checks passed'}`);
  process.exitCode = failures ? 1 : 0;
});
