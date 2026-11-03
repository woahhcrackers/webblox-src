const path = require('path');

// A second instance (benchmarks, side-by-side comparison) must not need a code edit.
const PORT = Number(process.env.PORT) || 3000;
const BASE = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(BASE, 'public');
const ENGINE_VERSION = process.env.WEBBLOX_ENGINE_VERSION || 'version-75f1039cb4964863';

const ASSETS_DIR = path.join(PUBLIC_DIR, 'assets');
const ENGINE_DIR = process.env.WEBBLOX_ENGINE_DIR || path.join(PUBLIC_DIR, 'engine');
const GEN_DIR = process.env.WEBBLOX_GEN_DIR || path.join(PUBLIC_DIR, 'gen');
const ENGINE_URL = '/engine/';
const INDEX_FILE = process.env.WEBBLOX_INDEX_FILE || path.join(PUBLIC_DIR, 'index.html');

// A join issues ~850 proxied requests; logging every one of them costs a write per
// request and floods the terminal. Opt in with PROXY_LOG=1.
const PROXY_LOG = process.env.PROXY_LOG === '1';

module.exports = {
  PORT,
  BASE,
  PUBLIC_DIR,
  ENGINE_VERSION,
  ASSETS_DIR,
  ENGINE_DIR,
  GEN_DIR,
  ENGINE_URL,
  INDEX_FILE,
  PROXY_LOG,
};
