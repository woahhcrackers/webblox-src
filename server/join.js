const fs = require('fs');
const path = require('path');
const { BASE } = require('./config');
const { ISOLATION_HEADERS, SKIP_RESPONSE_HEADERS } = require('./shared');
const { storeCookies } = require('./session');

function spoofNativeUa(headers) {
  const copy = { ...headers };
  const rbxUa = copy['rbx-user-agent'];
  if (rbxUa) {
    copy['rbx-user-agent'] = rbxUa
      .replace(/Roblox\/Web\s+\w+\s+Desktop/, 'Roblox/WinInet')
      .replace(/\s*Browser\/\S+/, '');
  }
  return copy;
}

// UDMUX requires the per-join token in the 32-byte routing header the engine emits.
// The local-relay path leaves those 16 bytes zeroed, so the relay patches them in.
const udmuxTokens = new Map(); // "host:port" -> { token, pepperId, tokenGenAlgorithm, at }

// The token is produced by the join, which can be handled by any local server process, while the
// relay that needs it may live in another one (whip.js dials a fixed port, and a page can be
// served from any port). Mirror tokens into .cache so every local relay can patch the routing
// header for the game server it is dialling, whichever process saw the join.
const TOKEN_FILE = path.join(BASE, '.cache', 'udmux-tokens.json');
const TOKEN_TTL_MS = 10 * 60 * 1000;

function persistUdmuxTokens() {
  try {
    const now = Date.now();
    const out = {};
    for (const [key, info] of udmuxTokens) {
      if (now - info.at > TOKEN_TTL_MS) continue;
      out[key] = {
        token: info.token.toString('base64'),
        pepperId: info.pepperId,
        tokenGenAlgorithm: info.tokenGenAlgorithm,
        at: info.at
      };
    }
    fs.writeFileSync(TOKEN_FILE, JSON.stringify(out));
  } catch {
    // A routing token is disposable; never fail a join because the mirror could not be written.
  }
}

function lookupUdmuxToken(key) {
  const local = udmuxTokens.get(key);
  if (local) return local;
  try {
    const row = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'))[key];
    if (!row || Date.now() - row.at > TOKEN_TTL_MS) return null;
    const info = {
      token: Buffer.from(row.token, 'base64'),
      pepperId: row.pepperId || 0,
      tokenGenAlgorithm: row.tokenGenAlgorithm || 0,
      at: row.at
    };
    udmuxTokens.set(key, info);
    console.log('[local-relay] using join token from', path.basename(TOKEN_FILE), 'for', key);
    return info;
  } catch {
    return null;
  }
}

function rememberUdmuxToken(joinScript) {
  const endpoint = joinScript && joinScript.UdmuxEndpoints && joinScript.UdmuxEndpoints[0];
  const tokenValue = joinScript && joinScript.TokenValue;
  if (!endpoint || !tokenValue) return;
  const token = Buffer.from(tokenValue, 'base64');
  if (token.length !== 16) return;
  const key = `${endpoint.Address}:${endpoint.Port}`;
  udmuxTokens.set(key, {
    token,
    pepperId: joinScript.PepperId || 0,
    tokenGenAlgorithm: joinScript.TokenGenAlgorithm || 0,
    at: Date.now()
  });
  persistUdmuxTokens();
  console.log('[local-relay] stored join token for', key, 'pepper:', joinScript.PepperId);
}

// Never log join credentials: responses carry ClientTicket and TokenValue.
function summarizeJoin(text) {
  try {
    const j = JSON.parse(text);
    const js = j.joinScript || null;
    return JSON.stringify({
      status: j.status,
      message: j.message,
      jobId: j.jobId,
      hasJoinScript: !!js,
      keys: js ? Object.keys(js).filter(k => !/ticket|token|signature|appearance/i.test(k)) : undefined,
      udmux: js && js.UdmuxEndpoints && js.UdmuxEndpoints[0],
      serverPort: js && js.ServerPort,
      machineAddress: js && js.MachineAddress,
      hasNetStack: !!(js && js.NetStackConfig),
      platformTypeId: js && js.PlatformTypeId,
      directServerReturn: js && js.DirectServerReturn,
      superSafeChat: js && js.SuperSafeChat,
      pingUrl: js && js.PingUrl,
      pingInterval: js && js.PingInterval,
      clientPort: js && js.ClientPort,
    }).slice(0, 1600);
  } catch {
    return '[non-JSON response]';
  }
}

async function doFetch(url, method, headers, body) {
  const resp = await fetch(url, { method, headers, body, redirect: 'follow' });
  const data = Buffer.from(await resp.arrayBuffer());
  return { resp, data };
}

async function handleGameJoin(req, res, targetUrl, headers, body) {
  console.log('[gamejoin]', req.method, targetUrl);
  if (body) try { console.log('[gamejoin] body:', body.toString('utf8').slice(0, 500)); } catch {}
  console.log('[gamejoin] rbx-user-agent:', headers['rbx-user-agent'] || '(none)');
  console.log('[gamejoin] user-agent:', (headers['user-agent'] || '(none)').slice(0, 200));

  // Prefer the web join: the client is a web client, and once the relay handled the
  // 24-byte UDMUX reply header correctly its token routes fine. Places that refuse the
  // web client fall back to the native UA below. NATIVE_JOIN=1 forces native first.
  const forceNative = process.env.NATIVE_JOIN === '1';
  const firstHeaders = forceNative ? spoofNativeUa(headers) : headers;
  if (forceNative) console.log('[gamejoin] NATIVE_JOIN=1, using native UA');

  // Try with real web UA first (own games work, gets web transport config)
  let { resp, data } = await doFetch(targetUrl, req.method, firstHeaders, body);
  storeCookies(resp.headers.getSetCookie());

  let text = data.toString('utf8');
  console.log('[gamejoin] web-ua response', resp.status, summarizeJoin(text));

  // The web UA is refused by some places (permission error 6/524, "Playtesters Only",
  // "Unable to join Game 211") even though the native client can join them. Retry those
  // with the native UA so we get a join script with a UDMUX endpoint and token.
  let isPermissionError = false;
  if (resp.status === 200) {
    try {
      const json = JSON.parse(text);
      if (json.joinScript) {
        // Web join worked — keep it, WebTransport is faster than the UDP relay.
      } else if (!forceNative && (json.status === 6 || json.status === 12 ||
                 (json.message && /permission|not allowed|playtesters|unable to join/i.test(json.message)))) {
        isPermissionError = true;
      }
    } catch {}
  } else if (resp.status === 403) {
    isPermissionError = true;
  }

  if (isPermissionError) {
    console.log('[gamejoin] retrying with native UA...');
    const nativeHeaders = spoofNativeUa(headers);
    const retry = await doFetch(targetUrl, req.method, nativeHeaders, body);
    storeCookies(retry.resp.headers.getSetCookie());

    resp = retry.resp;
    data = retry.data;
    text = data.toString('utf8');
    console.log('[gamejoin] native-ua response', resp.status, summarizeJoin(text));

    if (resp.status === 200) {
      try {
        const json = JSON.parse(text);
        if (json.joinScript) {
          rememberUdmuxToken(json.joinScript);

          // Patch gameFqdn so the WASM engine can connect via WebTransport/QUIC
          // instead of RakNet/UDP. Non-web joins return gameFqdn=null which makes
          // the engine try "https://nil:port", failing immediately.
          const udmux = json.joinScript.UdmuxEndpoints && json.joinScript.UdmuxEndpoints[0];
          if (udmux && !json.joinScript.gameFqdn) {
            json.joinScript.gameFqdn = udmux.Address;
            console.log(`[gamejoin] patched gameFqdn → ${udmux.Address}`);
          }
          if (json.joinScript.NetStackConfig) {
            try {
              const nsc = JSON.parse(decodeURIComponent(json.joinScript.NetStackConfig));
              console.log(`[gamejoin] NetStack port=${nsc.port} caps=${nsc.caps} certHashes=${nsc.certHashes?.length}`);
            } catch {}
          }
          console.log(`[gamejoin] NetStackPort=${json.joinScript.NetStackPort} gameFqdn=${json.joinScript.gameFqdn}`);
          console.log(`[gamejoin] PingUrl=${json.joinScript.PingUrl} PingInterval=${json.joinScript.PingInterval} DirectServerReturn=${json.joinScript.DirectServerReturn}`);

          // Re-serialize
          data = Buffer.from(JSON.stringify(json));
          text = data.toString('utf8');
        }
      } catch (e) {
        console.error('[gamejoin] parse error:', e.message);
      }
    }
  } else if (resp.status === 200) {
    try {
      const json = JSON.parse(text);
      if (json.joinScript) rememberUdmuxToken(json.joinScript);
    } catch {}
  }

  const resHeaders = {};
  for (const [k, v] of resp.headers) {
    if (!SKIP_RESPONSE_HEADERS.has(k)) resHeaders[k] = v;
  }
  Object.assign(resHeaders, ISOLATION_HEADERS);
  resHeaders['Content-Length'] = data.length;
  res.writeHead(resp.status, resHeaders);
  res.end(data);
}

module.exports = {
  handleGameJoin,
  lookupUdmuxToken,
};
