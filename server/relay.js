const path = require('path');
const dgram = require('dgram');
const { WebSocketServer } = require('ws');
const { PORT, BASE } = require('./config');
const { ALLOWED_HOSTS } = require('./shared');
const { lookupUdmuxToken } = require('./join');

// WebSocket-to-UDP relay for local-relay mode
const RAKNET_MAGIC = Buffer.from('00ffff00fefefefefdfdfdfd12345678', 'hex');

function buildUdmuxHeader(token, pepperId, tokenGenAlgo, isSession) {
  const header = Buffer.alloc(32);
  header[0] = 0x01;
  header[3] = 0x1f; // header_len - 1 = 31 → 32 bytes total
  header[4] = 0x01;
  header[5] = 0x11;
  header[6] = isSession ? 0x02 : 0x01;
  token.copy(header, 7); // bytes 7-22: 16-byte token
  header.writeUInt32LE(pepperId, 23); // bytes 23-26: PepperId
  header[27] = tokenGenAlgo; // byte 27: TokenGenAlgorithm
  return header;
}

// UDMUX routing header: 01 00 00 <len-1> 01 11 <type> <16-byte token> ...
// The client emits a 32-byte header; the server answers with a 24-byte one, so the
// length byte must be honoured instead of assuming a fixed size.
function parseUdmuxHeader(buf) {
  if (!buf || buf.length < 24) return null;
  if (buf[0] !== 0x01 || buf[1] !== 0x00 || buf[2] !== 0x00) return null;
  if (buf[4] !== 0x01 || buf[5] !== 0x11) return null;
  const headerLen = buf[3] + 1;
  if (headerLen !== 24 && headerLen !== 32) return null;
  if (buf.length < headerLen) return null;
  return { headerLen, type: buf[6], token: buf.subarray(7, 23) };
}

// Routing headers carry a join/session token at bytes 7..22; never write it to logs.
function redactHeader(buf) {
  const head = Buffer.from(buf.subarray(0, 96));
  if (head.length >= 23 && head[0] === 0x01 && head[1] === 0x00 && head[2] === 0x00) {
    head.fill(0x2a, 7, 23);
  }
  return head.toString('hex');
}
// RELAY_LOG_ALL=1 traces every datagram with its routing header length and the first
// payload byte (0xc0 = ACK, 0xa0 = NAK, other = data/keepalive).
const RELAY_LOG_ALL = process.env.RELAY_LOG_ALL === '1';
// Per-datagram summaries are useful when debugging but cost a console write thousands of
// times a second during play; opt in with RELAY_LOG=1.
const RELAY_LOG = process.env.RELAY_LOG === '1';
// The server answers with a 24-byte session header. Test whether it also expects the
// client to shrink its 32-byte header to that layout once the session token is known.
const RELAY_SESSION_HEADER_24 = process.env.RELAY_SESSION_HEADER_24 === '1';
// Diagnostics: send every client datagram N times to test whether lost ACKs are what
// stalls the server's replication stream.
const RELAY_DUP_TX = Number(process.env.RELAY_DUP_TX || 1);
// Control experiment: stop sending client datagrams after N of them. A server that is
// still listening must retransmit everything it has not had acknowledged.
const RELAY_DROP_TX_AFTER = Number(process.env.RELAY_DROP_TX_AFTER || 0);
const wss = new WebSocketServer({ noServer: true });

function attachRelay(server) {
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    const origin = req.headers.origin;
    if (url.pathname !== '/local-relay' ||
        (origin && !ALLOWED_HOSTS.has(origin.replace(/^https?:\/\//, '')))) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      handleRelay(ws);
    });
  });
}

// Bridges the engine's WebSocket "local relay" channels to a UDP socket.
// Each WebSocket carries one channel; the first messages name the UDP target.
function handleRelay(ws) {
  let state = 'greeting';
  let udp = null;
  let targetHost = null;
  let targetPort = null;
  let tx = 0, rx = 0, txBytes = 0, rxBytes = 0;
  let tokZero = 0, tokSession = 0, tokOther = 0;
  let rotations = 0;
  let statsTimer = null;
  let lastRxAt = 0;
  let pingProbeAt = 0;
  let lastTxHeader = null;
  let sessionToken = null;
  let sessionHeader = null;
  let loggedTokenMismatch = false;

  ws.on('message', (msg, isBinary) => {
    if (!isBinary && typeof msg !== 'string') msg = msg.toString();

    if (state === 'greeting') {
      if (msg === 'hello from browser' || msg.toString() === 'hello from browser') {
        console.log('[local-relay] ws connected, hello received');
        state = 'forward';
        return;
      }
    }

    if (state === 'forward') {
      const str = typeof msg === 'string' ? msg : msg.toString();
      const match = str.match(/^forward\s+(.+):(\d+)$/);
      if (!match) {
        console.error('[local-relay] bad forward command:', JSON.stringify(str.slice(0, 100)));
        ws.close();
        return;
      }
      targetHost = match[1];
      targetPort = parseInt(match[2]);
      console.log(`[local-relay] forwarding to ${targetHost}:${targetPort}`);

      // The game server blasts multi-megabyte bursts; the default 64 KB receive buffer
      // drops most of them, and a client can only ACK what it actually received.
      udp = dgram.createSocket({
        type: 'udp4',
        recvBufferSize: Number(process.env.RELAY_RCVBUF || 16 * 1024 * 1024),
        sendBufferSize: Number(process.env.RELAY_SNDBUF || 4 * 1024 * 1024),
      });
      udp.on('message', (data, rinfo) => {
        rx++;
        rxBytes += data.length;
        lastRxAt = Date.now();
        if (pingProbeAt && Date.now() - pingProbeAt < 4000) {
          console.log(`[probe] reply ${Date.now() - pingProbeAt}ms after ping (${data.length}B)`);
          pingProbeAt = 0;
        }

        const hdr = parseUdmuxHeader(data);
        const hasHeader = !!hdr;
        const magicAt = data.indexOf(RAKNET_MAGIC);

        // The server answers with a 24-byte routing header whose token replaces the
        // join token for the rest of the session.
        // The server rotates its routing token about once a second; the client follows.
        if (hdr && hdr.type === 0x02 && sessionToken && !hdr.token.equals(sessionToken)) {
          sessionToken = Buffer.from(hdr.token);
          if (hdr.headerLen === 24) sessionHeader = Buffer.from(data.subarray(0, 24));
          rotations++;
          if (rotations <= 3) console.log(`[local-relay] server rotated session token (#${rotations})`);
        }
        if (hdr && hdr.type === 0x02 && !sessionToken) {
          sessionToken = Buffer.from(hdr.token);
          if (hdr.headerLen === 24) sessionHeader = Buffer.from(data.subarray(0, 24));
          console.log(`[local-relay] server issued session token (headerLen=${hdr.headerLen})`);
          console.log(`[local-relay] server session header: ${redactHeader(data.subarray(0, 32))}`);
        }

        const payload = hdr ? data.subarray(hdr.headerLen) : data;
        const raknetId = payload.length ? payload[0] : -1;
        if (RELAY_LOG_ALL) {
          console.log(`[pkt] rx ${data.length} hdr=${hdr ? hdr.headerLen : 0} t=${hdr ? hdr.type : '-'} id=0x${raknetId.toString(16)}`);
        } else if (RELAY_LOG && (rx <= 10 || rx % 200 === 0)) {
          console.log(`[local-relay] rx #${rx} ${data.length}B from ${rinfo.address}:${rinfo.port} hasHeader=${hasHeader} hdrLen=${hdr ? hdr.headerLen : 0} type=${hdr ? hdr.type : '-'} id=0x${raknetId.toString(16)} magic@${magicAt}`);
        }

        // Forward verbatim: the engine parses and maintains the UDMUX routing header
        // itself, and breaks if the server's header is stripped.
        if (ws.readyState === 1) ws.send(data);
      });
      udp.on('error', (err) => {
        console.error('[local-relay] udp error:', err.message);
      });
      udp.bind(0, () => {
        state = 'relay';
        const rcv = udp.getRecvBufferSize ? udp.getRecvBufferSize() : 'n/a';
        const snd = udp.getSendBufferSize ? udp.getSendBufferSize() : 'n/a';
        console.log(`[local-relay] udp socket ${udp.address().address}:${udp.address().port} rcvbuf=${rcv} sndbuf=${snd}`);
        ws.send('forwarding');          statsTimer = setInterval(() => {
            console.log(`[local-relay] stats ${targetHost}:${targetPort} tx=${tx} (${txBytes}B) rx=${rx} (${rxBytes}B) tokZero=${tokZero} tokSession=${tokSession} tokOther=${tokOther}`);

            // After the stream goes quiet, ask the server directly whether it still
            // answers this 5-tuple: an unconnected ping (0x01) needs no session.
            if (process.env.RELAY_PROBE === '1' && rx > 0 && !pingProbeAt && Date.now() - lastRxAt > 5000) {
              pingProbeAt = Date.now();
              // ID_CONNECTED_PING (0x00) is plaintext and allowed post-handshake, but it
              // must ride the same routing header the engine used so UDMUX can route it.
              const body = Buffer.alloc(25);
              body[0] = 0x00;
              body.writeBigUInt64BE(BigInt(Date.now()), 1);
              RAKNET_MAGIC.copy(body, 9);
              const ping = lastTxHeader ? Buffer.concat([lastTxHeader, body]) : body;
              udp.send(ping, targetPort, targetHost, (err) => {
                console.log(`[probe] quiet ${Date.now() - lastRxAt}ms; sent connected ping hdr=${lastTxHeader ? lastTxHeader.length : 0} -> ${err ? err.message : 'ok'}`);
              });
            }
          }, 3000);
      });
      return;
    }

    if (state === 'relay' && udp && isBinary) {
      let buf = Buffer.isBuffer(msg) ? msg : Buffer.from(msg);

      // The engine builds its own UDMUX routing header (join token, then the server's
      // session token), so it must be forwarded untouched. Only a header whose token is
      // still all zeroes needs the join token filled in.
      const hdr = parseUdmuxHeader(buf);
      if (hdr) {
        const isZero = hdr.token.every(b => b === 0);
        if (isZero) {
          tokZero++;
        } else if (sessionToken && hdr.token.equals(sessionToken)) {
          tokSession++;
        } else {
          tokOther++;
        }
        if (isZero) {
          const info = lookupUdmuxToken(`${targetHost}:${targetPort}`);
          const token = sessionToken || (info && info.token);
          if (token) {
            buf = Buffer.from(buf);
            token.copy(buf, 7);
            if (sessionToken) buf[6] = 0x02;
            if (tx === 0) console.log(`[local-relay] filled empty routing header token`);
          }
        } else if (RELAY_SESSION_HEADER_24 && sessionHeader && hdr.headerLen === 32 &&
                   sessionToken && hdr.token.equals(sessionToken)) {
          // Reuse the server's own 24-byte session header byte-for-byte, then the payload.
          buf = Buffer.concat([sessionHeader, buf.subarray(32)]);
        } else if (sessionToken && !loggedTokenMismatch && !hdr.token.equals(sessionToken)) {
          loggedTokenMismatch = true;
          console.log(`[local-relay] note: engine token differs from server session token`);
        }
        if (tx === 0) console.log(`[local-relay] engine sent UDMUX header (len=${hdr.headerLen}, type=${hdr.type}), passing through`);
        // Bytes 23..31 carry the token-generation signature; native rotates it per packet.
        if (RELAY_LOG_ALL && hdr.headerLen === 32 && (tx <= 8 || tx % 100 === 0)) {
          console.log(`[sig] tx#${tx} type=${hdr.type} extra=${hdr.token ? buf.subarray(23, 32).toString('hex') : '-'} tokFirst=${hdr.token.subarray(0, 4).toString('hex')}`);
        }
      } else {
        // Engine sent raw RakNet — prepend UDMUX routing header
        const info = lookupUdmuxToken(`${targetHost}:${targetPort}`);
        const token = sessionToken || (info && info.token);
        if (token) {
          const header = buildUdmuxHeader(token, info ? info.pepperId : 0, info ? info.tokenGenAlgorithm : 0, !!sessionToken);
          buf = Buffer.concat([header, buf]);
          if (tx === 0) console.log(`[local-relay] prepended ${header.length}B UDMUX routing header`);
        }
      }

      tx++;
      txBytes += buf.length;
      if (hdr) lastTxHeader = Buffer.from(buf.subarray(0, hdr.headerLen));
      if (RELAY_LOG_ALL) {
        const outHdr = parseUdmuxHeader(buf);
        const outPayload = outHdr ? buf.subarray(outHdr.headerLen) : buf;
        const outId = outPayload.length ? outPayload[0] : -1;
        console.log(`[pkt] tx ${buf.length} hdr=${outHdr ? outHdr.headerLen : 0} t=${outHdr ? outHdr.type : '-'} id=0x${outId.toString(16)}`);
      } else if (RELAY_LOG && (tx <= 12 || tx % 200 === 0)) {
        console.log(`[local-relay] tx #${tx} ${buf.length}B head=${redactHeader(buf).slice(0, 16)}`);
      }
      if (RELAY_DROP_TX_AFTER && tx > RELAY_DROP_TX_AFTER) {
        if (tx === RELAY_DROP_TX_AFTER + 1) console.log(`[drop] suppressing client packets after #${RELAY_DROP_TX_AFTER}`);
      } else {
        for (let copy = 0; copy < RELAY_DUP_TX; copy++) {
          udp.send(buf, targetPort, targetHost, (err) => {
            if (err) console.error('[local-relay] udp send error:', err.message);
          });
        }
      }
    }
  });

  ws.on('close', () => {
    if (statsTimer) { clearInterval(statsTimer); statsTimer = null; }
    console.log(`[local-relay] closed ${targetHost || '?'}:${targetPort || '?'} tx=${tx} rx=${rx}`);
    if (udp) { udp.close(); udp = null; }
  });

  ws.on('error', (err) => {
    console.error('[local-relay] ws error:', err.message);
    if (statsTimer) { clearInterval(statsTimer); statsTimer = null; }
    if (udp) { udp.close(); udp = null; }
  });
}

// The engine's RbxTransport needs a WHIP endpoint; start our local one unless a bridge is
// already listening. Set NO_WHIP=1 to run only the UDP relay.
function startWhipBridge() {
  if (process.env.NO_WHIP === '1') return;
  const net = require('net');
  const probe = net.createConnection({ port: 4308, host: '127.0.0.1' });
  probe.on('connect', () => {
    probe.destroy();
    console.log('[whip] existing bridge already listening on 4308');
  });
  probe.on('error', () => {
    const { spawn } = require('child_process');
    const child = spawn(process.execPath, [path.join(__dirname, 'whip.js')], {
      cwd: BASE,
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    child.on('exit', (code) => console.log(`[whip] bridge exited (${code})`));
    console.log('[whip] started local WHIP bridge');
  });
}

module.exports = {
  attachRelay,
  startWhipBridge,
};
