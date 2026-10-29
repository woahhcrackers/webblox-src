const path = require('path');

// A second instance (benchmarks, side-by-side comparison) must not need a code edit.
const PORT = Number(process.env.PORT) || 3000;
const BASE = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(BASE, 'public');
const BUILD_ID = '038e4bd621bee962e64ed84fac16608407267adc';
const ENGINE_VERSION = 'version-f4a4dba57f874ad0';

const PLAY_DIR = path.join(PUBLIC_DIR, 'play.roblox.com');
const ENGINE_DIR = path.join(PUBLIC_DIR, 'setup.rbxcdn.com', 'webclient', `${ENGINE_VERSION}-RobloxWebClient`);
const WEBCLIENT_PREFIX = `/${BUILD_ID}/assets/webclient/`;
const INDEX_FILE = path.join(PUBLIC_DIR, 'index.html');

// A join issues ~850 proxied requests; logging every one of them costs a write per
// request and floods the terminal. Opt in with PROXY_LOG=1.
const PROXY_LOG = process.env.PROXY_LOG === '1';

module.exports = {
  PORT,
  BASE,
  PUBLIC_DIR,
  BUILD_ID,
  ENGINE_VERSION,
  PLAY_DIR,
  ENGINE_DIR,
  WEBCLIENT_PREFIX,
  INDEX_FILE,
  PROXY_LOG,
};
