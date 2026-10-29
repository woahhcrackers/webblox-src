// Local replacement for the dead WHIP bridge the WebClient was built against.
//
// The engine's RbxTransport sends one WebRTC data channel per destination and speaks a
// tiny text protocol on each ("hello from browser", "forward host:port" -> "forwarding"),
// then raw binary packets. We terminate that here and hand each channel to the existing
// local relay in the Node server over a WebSocket, so all UDMUX token handling stays in one
// place.
const http = require('http');
const { RTCPeerConnection } = require('werift');
const WebSocket = require('ws');

const PORT = Number(process.env.WHIP_PORT || 4308);
const RELAY_WS = `ws://localhost:${process.env.RELAY_PORT || 3000}/local-relay`;
const KEEPALIVE_DEST = '54.153.22.185:12345';

// Data-channel traffic runs at thousands of packets a second; only log it on request.
const VERBOSE = process.env.WHIP_LOG === '1';

function log(...args) {
  console.log('[whip]', ...args);
}

function trace(...args) {
  if (VERBOSE) console.log('[whip]', ...args);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function asBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

// Bridges one data channel to the local relay's WebSocket protocol. `relayWs` names the
// server process that served this join — its UDMUX token map is the only one holding the
// token for this game server, so the relay target cannot be a fixed port.
function attachChannel(dc, relayWs) {
  const label = dc.label || '';
  const dest = label.replace(/^proxy to\s*/i, '').trim();
  log(`data channel "${label}" (dest=${dest || '?'})`);

  if (!dest || dest === KEEPALIVE_DEST) {
    // The engine's keepalive channel targets an address that no longer exists; it only
    // matters that it opens.
    dc.onopen = () => log(`keepalive channel ${label} open`);
    dc.onMessage.subscribe(() => {});
    return;
  }

  let ws = null;
  let forwarded = false;
  let tx = 0, rx = 0;

  const connect = () => {
    ws = new WebSocket(relayWs);
    ws.on('open', () => {
      log(`relay ws open for ${dest}`);
      ws.send('hello from browser');
      ws.send(`forward ${dest}`);
    });
    ws.on('message', (msg, isBinary) => {
      if (!isBinary) {
        const text = msg.toString();
        if (text === 'forwarding') {
          forwarded = true;
          log(`channel ready for ${dest}`);
          try { dc.send('forwarding'); } catch (e) { log('dc.send forwarding failed:', e.message); }
        }
        return;
      }
      rx++;
      if (VERBOSE && (rx <= 5 || rx % 200 === 0)) trace(`rx #${rx} ${msg.length}B -> browser`);
      try { dc.send(msg); } catch (e) { log('dc.send failed:', e.message); }
    });
    ws.on('error', err => log('relay ws error:', err.message));
    ws.on('close', () => {
      log(`relay ws closed (tx=${tx} rx=${rx})`);
      ws = null;
    });
  };

  dc.onMessage.subscribe(msg => {
    const buf = asBuffer(msg);
    if (buf) {
      tx++;
      if (VERBOSE && (tx <= 5 || tx % 200 === 0)) trace(`tx #${tx} ${buf.length}B from browser`);
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(buf);
      return;
    }
    const text = String(msg);
    if (/^hello from browser$/i.test(text)) return;
    const m = text.match(/^forward\s+(.+):(\d+)$/);
    if (m) {
      log(`channel ${label} requests forward to ${m[1]}:${m[2]}`);
      if (!ws) connect();
    }
  });

  dc.onopen = () => log(`channel ${label} open, awaiting forward command`);
  dc.onclose = () => { if (ws) ws.close(); };
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Expose-Headers', 'Location');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (!req.url.startsWith('/whip')) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
    return;
  }
  if (req.method === 'DELETE') {
    res.writeHead(200);
    res.end();
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405);
    res.end();
    return;
  }

  const raw = await readBody(req);
  let offer;
  try {
    offer = JSON.parse(raw);
  } catch (e) {
    log('bad offer JSON:', e.message);
    res.writeHead(400);
    res.end();
    return;
  }
  if (!offer || !offer.sdp) {
    log('offer missing sdp');
    res.writeHead(400);
    res.end();
    return;
  }

  try {
    // The server rewrites the engine's whipUrl to /whip?relay=<its own port>, so every session
    // is pinned to the process that served its join. A missing or bad value falls back to the
    // fixed port this instance was configured with.
    const requested = Number(new URL(req.url, 'http://localhost').searchParams.get('relay'));
    const pinned = Number.isInteger(requested) && requested > 0 && requested < 65536;
    const relayWs = pinned ? `ws://localhost:${requested}/local-relay` : RELAY_WS;
    if (!pinned) {
      log(`WARNING: no ?relay= hint on ${req.url}; using ${RELAY_WS}. ` +
          'The page is running an engine script from before session pinning — reload it.');
    }
    const pc = new RTCPeerConnection({ iceServers: [] });
    pc.onDataChannel.subscribe(dc => attachChannel(dc, relayWs));
    pc.connectionStateChange?.subscribe?.(s => log('pc connection state', s));

    await pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await waitForGathering(pc);

    const sdp = pc.localDescription.sdp;
    log(`answering offer (${sdp.split('\n').length} lines) relay=${relayWs}`);
    res.writeHead(201, { 'Content-Type': 'application/json', Location: '/whip/session' });
    res.end(JSON.stringify({ type: 'answer', sdp }));
  } catch (err) {
    log('whip error:', err && err.stack ? err.stack : err);
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('whip error');
  }
});

function waitForGathering(pc, timeoutMs = 3000) {
  return new Promise(resolve => {
    if (pc.iceGatheringState === 'complete') return resolve();
    const timer = setTimeout(() => {
      try { pc.iceGatheringStateChange.unsubscribe(onChange); } catch {}
      resolve();
    }, timeoutMs);
    const onChange = state => {
      if (state === 'complete') {
        clearTimeout(timer);
        try { pc.iceGatheringStateChange.unsubscribe(onChange); } catch {}
        resolve();
      }
    };
    pc.iceGatheringStateChange.subscribe(onChange);
  });
}

server.listen(PORT, '127.0.0.1', () => log(`WHIP endpoint on http://localhost:${PORT}/whip`));
