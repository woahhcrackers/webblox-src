const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { ROBLOX_HOST } = require('./shared');

const agentOptions = { keepAlive: true, maxSockets: 64, maxFreeSockets: 32, scheduling: 'lifo' };
const agents = { 'http:': new http.Agent(agentOptions), 'https:': new https.Agent(agentOptions) };
const REDIRECT = new Set([301, 302, 303, 307, 308]);
const TIMEOUT_MS = 60 * 1000;
const MAX_HOPS = 5;

function once(url, method, headers, body) {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(url, { method, headers, agent: agents[url.protocol] }, res => {
      const chunks = [];
      let size = 0;
      res.on('data', chunk => { chunks.push(chunk); size += chunk.length; });
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size),
      }));
      res.on('error', reject);
    });
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error(`upstream timeout after ${TIMEOUT_MS} ms`)));
    req.on('error', reject);
    req.end(body);
  });
}

async function request(target, { method = 'GET', headers = {}, body } = {}) {
  let url = typeof target === 'string' ? new URL(target) : target;
  const out = { ...headers, 'accept-encoding': 'gzip, br' };
  const cookies = [];
  for (let hop = 0; ; hop++) {
    if (body && body.length) out['content-length'] = String(body.length);
    else delete out['content-length'];
    const res = await once(url, method, out, body && body.length ? body : undefined);
    const set = res.headers['set-cookie'];
    if (set && ROBLOX_HOST.test(url.hostname)) cookies.push(...set);
    if (!REDIRECT.has(res.status) || !res.headers.location || hop >= MAX_HOPS) return { ...res, url, cookies };
    url = new URL(res.headers.location, url);
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
      method = 'GET';
      body = undefined;
      delete out['content-type'];
    }
    if (!ROBLOX_HOST.test(url.hostname)) {
      delete out.cookie;
      delete out.Cookie;
    }
  }
}

const DECODERS = {
  gzip: zlib.gunzip,
  'x-gzip': zlib.gunzip,
  deflate: zlib.inflate,
  br: zlib.brotliDecompress,
};

function contentEncoding(headers) {
  const value = String(headers['content-encoding'] || '').trim().toLowerCase();
  return value && value !== 'identity' ? value : '';
}

function decode(body, encoding) {
  const decoder = DECODERS[encoding];
  if (!encoding || !decoder) return Promise.resolve(body);
  return new Promise((resolve, reject) => decoder(body, (err, out) => (err ? reject(err) : resolve(out))));
}

function accepts(req, encoding) {
  if (!encoding) return true;
  for (const part of String(req.headers['accept-encoding'] || '').toLowerCase().split(',')) {
    const [name, ...params] = part.split(';').map(s => s.trim());
    if (name !== encoding && name !== '*') continue;
    const q = params.find(p => p.startsWith('q='));
    return !q || Number(q.slice(2)) > 0;
  }
  return false;
}

module.exports = { request, decode, contentEncoding, accepts };
