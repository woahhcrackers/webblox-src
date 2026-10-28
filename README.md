# Roblox WASM Desktop

Runs Roblox's **web client** (`WebClient.wasm`) locally, so an experience can be played in
Chrome without installing the player. A small Node server serves the engine bundle, proxies
every Roblox HTTP call with your session, and bridges the engine's packet transport to the
game server over a WebSocket.

This is an unofficial, experimental harness. It is not affiliated with Roblox.

```
browser (index.html, Chrome)
  └─ WebClient.js  ── worker ──►  WebClient.wasm
        │                              │
        │ service worker (sw.js)       │ transport (WebFlags.json)
        ▼                              ▼
  /__proxy__/<absolute url>      ws://localhost:3000/local-relay
        │                              │
        └────────► server.js ◄─────────┘
                      │
                      ├─ gamejoin.roblox.com   (join script + UDMUX token)
                      ├─ assetdelivery / fts.rbxcdn.com / thumbnails
                      └─ UDP  ◄── RakNet/UDMUX datagrams to the game server
```

---

## Requirements

| | |
|---|---|
| OS | Windows 10/11 (developed and measured here; nothing is Windows-specific except the paths) |
| Node | 22.15 or newer for zstd (older versions still work: the wasm falls back to gzip at 32.7 MB, still cacheable) |
| Browser | Chrome/Edge with WebAssembly JSPI (`WebAssembly.Suspending`) and `exnref`. Current stable Chrome works; `chrome://flags` is not required. |
| Account | A Roblox session cookie (`.ROBLOSECURITY`) |
| Disk | ~250 MB (engine bundle + `node_modules`), plus `.cache/` which grows to ~65 MB |

The client will not start in browsers without JSPI. It also cannot run inside an embedded
webview that disables those features — use a real Chrome window.

---

## Quick start

```bash
npm install
```

Create `.roblosecurity` in the project root with one line (this file is **not** committed and
must never be shared):

```
.ROBLOSECURITY=<copy the cookie value from roblox.com>
```

Grab it from DevTools → Application → Cookies → `https://www.roblox.com` →
`.ROBLOSECURITY` (the value only, without the name). Then:

```bash
node server.js
```

Open:

```
http://localhost:3000/games/start?placeId=<place id>
```

`http://localhost:3000/games/start` with no `placeId` opens the default place id configured in
the client. The console prints both URLs on boot along with the engine version.

The server starts the WHIP bridge on port 4308 automatically if it is not already listening.
Set `NO_WHIP=1` to skip it.

**First load is slow** (cold HTTP cache): the 96.6 MB wasm arrives as ~30.8 MB zstd and Chrome
compiles it. Expect roughly half a minute to a minute depending on disk. Reloads reuse the
compiled module and take a few seconds.

### If you deleted `.roblosecurity`

Running the server reads the cookie once at boot and keeps it in memory; deleting the file
does not log out a server that is already running. After a restart, create the file again as
above. If the cookie has expired, Roblox answers `401` and every join fails until it is
replaced.

---

## What each file does

| Path | Role |
|---|---|
| `server.js` | Static server, API/CDN proxy, asset metadata patcher, UDP relay. Everything below is implemented here unless noted. |
| `index.html` | Loading screen, canvas, native text-input bridge, client config, DPI fix. |
| `sw.js` | Service worker. Rewrites every cross-origin request to `/__proxy__/<url>` so the engine's HTTP goes through the local proxy (and therefore through your session, with caching). |
| `whip.js` | WebRTC/WHIP bridge: terminates the engine's data channels and hands them to the relay over a WebSocket. Started by `server.js`; also usable standalone. |
| `play.roblox.com/` | Page assets for `/games/start`: `WasmLoader.js`, `stub.js`, fonts, favicon, Next chunks. |
| `setup.rbxcdn.com/webclient/version-f4a4dba57f874ad0-RobloxWebClient/` | The engine: `WebClient.wasm`, `WebClient.js`, `WasmPlayer.js`, `WebFlags.json`, shaders, fonts, `content/`, `ExtraContent/`, `PlatformContent/`. |
| `.cache/enc/` | Pre-compressed copies (zstd/gzip) of engine assets, keyed by file path plus size/mtime. Regenerated on demand; safe to delete, costs one recompression. |
| `.roblosecurity` | Your session cookie. **Not in this folder by default** — create it yourself. |
| `node_modules/` | `ws` (relay + WHIP sockets) and `werift` (WHIP peer connection). |

---

## How a join works

1. `index.html` registers `sw.js`, waits until it controls the page, and loads
   `WasmPlayer.js` from the engine bundle.
2. `WasmPlayer.js` fetches `WebFlags.json` (transport flags), `WebClient.metadata.json` (the
   VFS asset table) and your account locales, then compiles `WebClient.wasm`.
3. The engine asks for `https://gamejoin.roblox.com/...`. That request is captured by the
   service worker and forwarded to `/__proxy__/https://gamejoin.roblox.com/...`.
4. `server.js` answers the join:
   - tries the **web** UA first,
   - retries with a **native** UA (`Roblox/WinInet`) when the place refuses the web client
     (`status 6/12`, permission errors, HTTP 403),
   - patches `joinScript.gameFqdn` from the returned `UdmuxEndpoints` so the engine does not
     try `https://nil:port`,
   - stores the per-join 16-byte UDMUX routing token (never logged, never written to disk).
5. With `FFlagDebugLocalRccServerConnection=True` in `WebFlags.json`, the engine connects to
   `ws://localhost:3000/local-relay` instead of WebRTC. Each WebSocket is one channel.
6. The relay opens a UDP socket to the game server, rewrites the 32-byte UDMUX routing header
   with the join token, and forwards datagrams both ways. ACK/NAK and retransmits are left to
   the engine.

`FFlagUseRbxTransportClient3` is off, which selects the legacy socket path that this relay
implements.

### Why the UDMUX header matters

The wasm build emits a 32-byte routing header with the token bytes zeroed when it is given a
local relay, so the server patches bytes 7–22 from the join script (`TokenValue`, base64,
16 bytes) and writes `PepperId`/`TokenGenAlgorithm` into the tail. The server replies with a
24-byte header of the same layout; the relay honours the length byte instead of assuming 32.
Diagnostics: `RELAY_LOG=1`, `RELAY_LOG_ALL=1`, `RELAY_PROBE=1`.

---

## Assets

Two different paths, and they fail differently:

- **`rbxasset://`** (engine content: fonts, sounds, sky, cursors, particles) is served from the
  engine bundle. `WebClient.metadata.json` is reconciled on every request: file sizes are
  corrected from disk and files that exist but are absent from the table are registered, then
  the table is served `no-cache`. Without that, the engine silently skips files on disk.
- **`rbxassetid://`** (game content) is resolved by the engine itself: it asks
  `assetdelivery.roblox.com/v1/assets/batch` for hashes, then fetches the bytes from
  `fts.rbxcdn.com`. Those are proxied and cached like any other response.

### Content that ships with the bundle

The engine package alone is stripped (108 content files). The missing sounds (`oof`, jump,
land, footsteps, swim, get-up, falling, water), R6 meshes, all fonts, particle textures, sky
textures and cursors were copied from the installed player:
`%LOCALAPPDATA%\Roblox\Versions\version-5a21b87bbc2641cf` → the bundle's `content/`
(**2,730 files, 34.9 MB**). Native D3D/Vulkan shader packs were skipped; the wasm build uses
`shaders_glsles3_web.pack`.

If you re-download the engine bundle you must repeat that import, or those files will 404 and
the engine logs `stream == nullptr`.

### Assets Roblox refuses

Some ids are refused for every requester, not just this client:

```
GET https://assetdelivery.roblox.com/v1/asset?id=17092950809
  → 403 {"errors":[{"code":19,"message":"Asset is not approved for the requester"}]}
```

Confirmed for `17092950809` (lobby HologramEvent vfx background), `13975429306` and
`12853786678` (avatar `noiseFront` textures) and `28777659` (which is a `.rbxmx` model
referenced as a `Texture` — the game's own bug). The native client can still show the first
three because it keeps converted KTX2 copies in `%LOCALAPPDATA%\Roblox\rbx-storage.db`
(88,983 entries, keyed by content hash, not by asset id). That cache cannot be mapped back to
ids, so this client cannot fetch or reconstruct them.

These are the only asset failures the engine logs during a normal join.

---

## Performance

Measured on this machine, Chrome, warm OS file cache:

| | Before caching work | First load | Reload |
|---|---|---|---|
| Total transfer | 97.87 MB | 32.06 MB | **0.39 MB** |
| wasm transfer | 96.6 MB | 30.8 MB (zstd) | **0** (cached, ~200–270 ms incl. compile cache) |
| Engine ready | 2.15 s | 0.83 s | **~0.44–0.49 s** |

What makes that work:

- The wasm is served **zstd** (~30.8 MB) with gzip fallback (~32.7 MB), encoded once into
  `.cache/enc`. Chrome's per-entry HTTP cache limit was measured here at ~40 MB — the raw
  96.6 MB file never cached, which is why every load re-downloaded it.
- Engine assets are `immutable` + `ETag`; text and JSON are gzipped (metadata 3.3 MB → 279 KB).
- Proxied responses are kept in an in-memory LRU (512 MB cap, 64 MB per entry) with TTLs from
  upstream `Cache-Control`; the 1.3 MB settings blob and repeated user lookups come from it.
- Keep-alive + `TCP_NODELAY`, 1 MB read buffers.

The numbers are a snapshot, not a guarantee — first load still depends on disk speed and
Roblox's CDN.

---

## Rendering notes

### Device pixel ratio (`renderScale`)

`WasmPlayer.js` computes `getEffectiveDevicePixelRatio() = devicePixelRatio * renderScale`
and sizes the canvas with it, but rasterises glyphs once. On a scaled display (125 %, 150 %,
200 %) every label is therefore painted twice with its outline about a pixel off — the
"glitchy text" look, worst on name tags and small labels.

[index.html](index.html) fixes this by pinning the effective ratio to **one device pixel per
CSS pixel** using the engine's own `renderScale` parameter:

```js
if (!url.searchParams.has('renderScale') && devicePixelRatio > 1) {
  url.searchParams.set('renderScale', String(1 / devicePixelRatio));
  history.replaceState(null, '', url);
}
```

Verified at emulated 2× — canvas becomes 1280×800 for a 1280×800 viewport and text renders
single-pass. At 100 % scaling nothing changes. Pass your own `?renderScale=` to override.

### Text input

The engine positions `#input-container` over a focused Roblox text box and sets the field's
own background to white, which used to show as a white rectangle with a resize grip floating
over the game. The native fields are now permanently transparent, borderless, non-resizable
and click-through; they remain the real focus/IME target.

### Open rendering issues

Tracked in [TODO.md](TODO.md): map-tile previews and the lobby Play button background are
missing even though no asset request fails, and some VFX render with the wrong colour. These
are **not** HTTP or asset-resolution failures; they are drawn from something the engine
mis-renders and are not yet isolated.

---

## Configuration

Environment variables:

| Variable | Effect |
|---|---|
| `NO_WHIP=1` | Do not start the WHIP bridge on 4308. |
| `PROXY_LOG=1` | Log every proxied request (and every non-2xx response, always). |
| `RELAY_LOG=1` | Per-datagram relay summaries (thousands per second — debug only). |
| `RELAY_LOG_ALL=1` | Trace every datagram with header length and first payload byte. |
| `RELAY_DUP_TX=<n>` | Send each client datagram *n* times (loss experiments). |
| `RELAY_DROP_TX_AFTER=<n>` | Stop sending after *n* datagrams (control experiment). |
| `RELAY_RCVBUF`, `RELAY_SNDBUF` | UDP socket buffer sizes. |
| `NATIVE_JOIN=1` | Try the native UA before the web UA on join. |
| `WHIP_PORT`, `WHIP_LOG`, `RELAY_PORT` | Bridge ports and verbosity (`whip.js`). |

Query parameters: `placeId`, `renderScale`, `baseUrl`.

Ports: `3000` (HTTP + relay WebSocket), `4308` (WHIP bridge, loopback only).

---

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Stuck at "Loading experience…" with no join request | The window is occluded/backgrounded and Chrome throttles `requestAnimationFrame`, which the engine's startup loop needs. Keep the window visible; the audit runs needed `--disable-backgrounding-occluded-windows`. |
| "Roblox is already running in another tab" | The client takes a cross-tab lock (`navigator.locks`, plus a localStorage lease). Close the other tab and reload. |
| Blank page, console mentions `WebAssembly.Suspending` | Browser lacks JSPI/exnref. Use current stable Chrome or Edge. |
| Every join fails with 401/403 | `.roblosecurity` missing or expired. Replace it and restart the server. |
| `Cannot join place without universe` | The id is a place without a universe (a bare asset, or a place that cannot be joined directly). Use the experience's start place. |
| `[proxy] ... /whip - fetch failed` | The WHIP bridge is not running. It starts with the server; check port 4308 and `WHIP_LOG=1`. |
| White box over a text field | Should be fixed by the transparent native inputs; if it reappears, check that the CSS for `#input-textarea`/`#input-input` loaded. |
| `rbxasset://...: stream == nullptr` | File missing from the bundle **and** from the metadata table. Re-run the content import (see Assets). |
| Missing map tiles / Play art | Open issue, see [TODO.md](TODO.md). |

---

## Security and privacy

- **Do not commit or share `.roblosecurity`.** It is a full account session. It is deleted from
  this folder; recreate it locally. `.gitignore` already excludes it.
- The server binds loopback only (`127.0.0.1`) and rejects requests whose Host/Origin is not
  local.
- Cookies are kept in memory and attached server-side; the browser never sees them, and the
  service worker forwards requests with `credentials: 'omit'`.
- Join responses are summarized before logging — `ClientTicket`, `TokenValue`, signatures and
  appearance URLs are filtered out — and routing headers are redacted.
- Nothing is uploaded anywhere. All traffic goes to Roblox endpoints with your session, so
  Roblox sees the same requests a web session would.
- Using this may conflict with Roblox's terms of service. Your account, your call.

---

## Changing the engine build

1. Download the new bundle and put it under
   `setup.rbxcdn.com/webclient/version-<hash>-RobloxWebClient/`.
2. Update `BUILD_ID` and `ENGINE_VERSION` at the top of `server.js`.
3. Re-apply the two client patches the bundle needs:
   - `WasmPlayer.js`: the `whipUrl` passed to the transport,
   - `WebFlags.json`: `FFlagDebugLocalRccServerConnection: "True"`,
     `FFlagUseRbxTransportClient3: "False"`.
4. Re-import the native content files (see Assets).

---

## Provenance

- Engine files: Roblox's public `setup.rbxcdn.com` web-client distribution.
- Content files: the Roblox player installed on this machine.
- Everything else in this repository was written for this harness.

No license is granted for Roblox's files. This project is for local experimentation.
