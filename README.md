# Roblox WASM Desktop

Runs Roblox's **web client** (`WebClient.wasm`) locally, so an experience can be played in
Chrome without installing the player. A small Node server serves the engine bundle, proxies
every Roblox HTTP call with your session, and bridges the engine's packet transport to the
game server over a WebSocket.

This is an unofficial, experimental harness. It is not affiliated with Roblox.

```
browser (public/index.html, Chrome)
  └─ WebClient.js  ── worker ──►  WebClient.wasm
        │                              │
        │ service worker (sw.js)       │ transport (WebFlags.json)
        ▼                              ▼
  /__proxy__/<absolute url>      ws://localhost:3000/local-relay
        │                              │
        └────────► server/   ◄─────────┘
                      │
                      ├─ gamejoin.roblox.com   (join script + UDMUX token)
                      ├─ assetdelivery / fts.rbxcdn.com / thumbnails
                      └─ UDP  ◄── RakNet/UDMUX datagrams to the game server
```

---

## Two transports

The same page reaches Roblox two ways, and exactly one may own the network at a time.

| | `node` | `wisp` |
|---|---|---|
| Serves the files | `server/` on localhost | any static host serving `public/` — no build step |
| Roblox HTTP | server-side proxy, session held in the server's memory | Cobalt's wisp client in the page, session in `localStorage` |
| Game UDP | `ws://localhost:3000/local-relay` → a real UDP socket | `cb_udp` over the wisp relay |
| Needs Node | yes | no |
| Who sees the traffic | you | a public wisp relay (`public/cobalt/wisps.js`) |

The Node server injects `window.WEBLOX_SERVER` into the HTML it serves, so the page selects `node`
by itself when the server is running — **node is the default and stays the default** while the
server is up. A static host serves the file untouched and the page falls back to `wisp`.
Wisp is opt-in per load:

```
?mode=wisp            # node host, but tunnel through a public wisp relay this load
?mode=node            # explicit; falls back to wisp (with a console warning) on a static host
webbloxMode('wisp')   # console helper: writes ?mode= and reloads
```

Nothing is persisted. A saved preference used to outrank the running server, which meant one
old `wisp` click could keep sending a session through a third-party relay long after you went
back to the Node server; the choice now lives only in the URL.

The mode also rides in the service-worker URL (`/sw.js?mode=node`), so switching replaces the
registration rather than leaving two fetch handlers competing over the same requests.

For the static side, serve the `public/` folder and open `/` — the wisp worker maps both `/`
and `/games/start` to `index.html`. Run `node tools/prep.js` only when the engine bundle
changes; it regenerates `public/gen/routes.json` and `public/gen/WebClient.metadata.json`, which is the
worker's replacement for the server's file resolution.

> Wisp mode is not a drop-in equivalent. See the trust note in
> [Security and privacy](#security-and-privacy) before using it with a real account.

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

```bash
npm start
```

The page goes straight to the loader and the engine. With no session, the engine opens on
Roblox's own sign-in page; **Quick Sign In** (approve a code on a phone or browser that is
already signed in) works. When roblox.com issues the session, the server saves it to
`.roblosecurity` in the project root (not committed, owner-only permissions, never share it).
You can also write a `.ROBLOSECURITY` value into that file yourself. Deleting it signs out.

Open:

```
http://localhost:3000/?placeId=<place id>
```

`http://localhost:3000/` with no `placeId` opens the default place id configured in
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

```
WebBlox 2.0/
├── public/                  everything the browser loads; the site root (also the static-host root)
│   ├── index.html           loader, canvas, text-input bridge, client config, graphics settings, transport selection
│   ├── sw.js                service worker for both modes (must sit at the root for its scope)
│   ├── js/
│   │   ├── perf.js          fast WebGL2 context, frame cap, frame-time sampling, ?hud=1, perfReport()
│   │   ├── shaders.js       shader warm-up (records programs, pre-links them on the next start)
│   │   ├── upstream.js      wisp mode: join, header and cache logic through Cobalt's cb_fetch
│   │   └── relay.js         wisp mode: /local-relay shim over cb_udp with UDMUX token handling
│   ├── cobalt/              wisp mode: Cobalt (epoxy/libcurl) and the public wisp relay list
│   ├── gen/                 shader-warmup.json (shared list), routes.json + metadata for static hosting
│   ├── play.roblox.com/     Roblox's page assets: WasmLoader.js, stub.js, fonts, favicon, loader art
│   └── setup.rbxcdn.com/    the engine bundle: WebClient.wasm, WasmPlayer.js, WebFlags.json, content
├── server/                  node mode; start with `npm start` (runs server/index.js)
│   ├── index.js             request routing, debug endpoints (/__stats, /__assets), startup
│   ├── config.js            port, paths, engine BUILD_ID and ENGINE_VERSION
│   ├── static.js            serving public/: caching, pre-compressed wasm, engine rewrites, metadata patcher
│   ├── proxy.js             /__proxy__/<url>: Roblox headers and cookies, coalescing, ASSET_LOG audit
│   ├── proxy-cache.js       the proxy's in-memory LRU, TTLs, browser cache headers, compression
│   ├── prefetch.js          downloads every asset a batch lookup lists before the engine asks
│   ├── join.js              gamejoin: web UA first, native UA fallback, gameFqdn patch, join tokens
│   ├── relay.js             /local-relay WebSocket-to-UDP relay and the WHIP bridge launcher
│   ├── whip.js              WebRTC/WHIP bridge on 4308; started by the server, also usable standalone
│   ├── session.js           .roblosecurity and the cookie jar
│   ├── settings.js          relays the Esc menu's graphics settings between the engine and the page
│   ├── shader-list.js       POST /__shaders, merging reported programs into public/gen/shader-warmup.json
│   └── shared.js            isolation headers, trusted-host check, small HTTP helpers
├── tools/                   patch-engine.js, prep.js, bench.js, make-logo.js and helpers
│   ├── lua/                 Luau sources the patch tool compiles into the engine's CoreScripts
│   └── backport/            the home screen backport for the new engine and the scripts that derive it
├── art/                     source images: logos used by the patch tool, the loader GIF
├── bench/                   benchmark results written by tools/bench.js
├── README.md, TODO.md
└── package.json             npm start / npm run patch / npm run prep / npm run bench
```

Not in the repository: `.roblosecurity` (your session cookie, created on sign-in),
`.cache/` (pre-compressed wasm and join tokens; safe to delete) and `node_modules/` (`ws` and
`werift`).

Only `public/` is reachable over HTTP; the server answers 404 for anything outside it.

---

## Engine build `version-75f1039cb4964863`

Roblox's 29 October build (client 0.745.0.7451145) changed three things this harness depends on.

**Game traffic goes over WebTransport.** The WebRTC transport and the ring buffers that fed
`WasmPlayer.js` are gone. The engine opens `https://<gameFqdn>:<NetStackPort>/wt` itself, with
certificate hashes from the join script, so game packets now go straight from the browser to
Roblox. The local relay and the WHIP bridge are not used by this build.

**Only some places allow the web client.** A join made with the web client's identity is refused
for most places ("You are not allowed to play this game. (Playtesters Only)"). The server still
retries those with a native user agent, and native joins come back with `gameFqdn` empty.
[server/join.js](server/join.js) then builds the hostname the web client would have been given:

```
<NetStackTokenValue as hex>-<MachineAddress as hex>-<NetStackPort as hex>.<edge as hex>.qdmux.roblox.com
```

The edge is the UDMUX address with its last octet plus one (`.33` → `.34`); that held in every
datacenter seen so far. Roblox's DNS resolves these names to the edge IP they encode. The proxy
now sends the web client's own `Origin: https://play.roblox.com` and leaves `rbx-user-agent`
untouched, because places that do allow the web client only hand out `gameFqdn` to it.

**The home screen was compiled out.** `startLuaApp`, `initializeLuaApp`,
`initializeLuaAppWithLoggedInUser`, `returnToLuaApp` and `restartLuaApp` are stubs that log
"ignored, LuaApp unsupported", and `main` exits when there is no `placeId`. The rest of the home
app is still in the binary, so [tools/backport](tools/backport) puts it back: it ports those
functions from the previous build and splices them into the new `WebClient.wasm` (see "Home screen
backport" below).

Flags no longer come from a `WebFlags.json` in the bundle; the player fetches
`clientsettingscdn.roblox.com/v2/settings/application/WebClientApp`. `WebFlags.json` is now
WebBlox's own override file, and `public/index.html` merges it, the graphics settings and any
`?flag=` values into that response.

The rest of this section describes the previous build's relay path, kept for reference.

## How a join works

1. `public/index.html` registers `sw.js`, waits until it controls the page, and loads
   `WasmPlayer.js` from the engine bundle.
2. `WasmPlayer.js` fetches `WebFlags.json` (transport flags), `WebClient.metadata.json` (the
   VFS asset table) and your account locales, then compiles `WebClient.wasm`.
3. The engine asks for `https://gamejoin.roblox.com/...`. In **node** mode the request is
   captured by the service worker and forwarded to
   `/__proxy__/https://gamejoin.roblox.com/...`. In **wisp** mode the worker hands it to
   `upstream.js`, which calls it through Cobalt. Steps 4–6 below describe node mode; wisp
   mode performs the same join work in `upstream.js` and sends datagrams over `cb_udp`
   instead of a local UDP socket.
4. The Node server answers the join:
   - tries the **web** UA first,
   - retries with a **native** UA (`Roblox/WinInet`) when the place refuses the web client
     (`status 6/12`, permission errors, HTTP 403),
   - patches `joinScript.gameFqdn` from the returned `UdmuxEndpoints` so the engine does not
     try `https://nil:port`,
   - stores the per-join 16-byte UDMUX routing token (never logged, never written to disk).
5. **The join token is per-process, and so is the relay it is used by.** The engine's
   transport is WHIP: it POSTs an SDP offer to `http://localhost:4308/whip`, `whip.js`
   terminates it, and each data channel becomes one WebSocket to a Node server
   `/local-relay`, which is the only place UDMUX tokens are handled. Both URLs are
   hardcoded to 3000/4308 in `WasmPlayer.js`, while `udmuxTokens` lives in the process
   that served `/v1/join-game` and `/local-relay` is origin-pinned to the same port.
   A page served from any other port therefore joined on one server but relayed through
   another: the game server received datagrams with a zeroed routing header, ignored them,
   and the client reported **error 279** ("no response from server") although the join had
   succeeded. The server now tags the served `whipUrl` with `?relay=<its port>` and
   `whip.js` pins that session's channels to it, so the port the page runs on stops
   mattering. (Setting `FFlagDebugLocalRccServerConnection` would switch the engine to its
   own WebSocket relay at `ws://localhost:3000/local-relay` instead; that literal is
   rewritten to the page's own origin for the same reason.)
   Two safety nets keep that pin from being a single point of failure: the engine script is
   served with `Cache-Control: no-store` (it is rewritten per process, so a cached copy must
   never win), and join tokens are mirrored to `.cache/udmux-tokens.json` with a 10-minute TTL.
   Any local relay can then patch the routing header for a join another process handled, so the
   port a page happens to run on cannot decide whether a join works.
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
  engine bundle. `WebClient.metadata.json` is reconciled from disk — file sizes corrected and
  files that exist but are absent from the table registered — then cached and served `no-cache`.
  The cached copy is invalidated when a bundle file changes, and its `ETag` is a hash of the
  patched table, not of the file's length and mtime: a size edit changes a few characters, so
  the old validator let browsers keep a table that disagreed with the files, and the engine
  then rejected those assets (a texture that silently renders as nothing).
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

### Join path and startup

Measured with [tools/bench.js](tools/bench.js). Run it before and after touching this code:
`node tools/bench.js --spawn` (add `--env PROXY_CACHE_ALL=1` to exercise coalescing).

| | Before | After |
|---|---|---|
| 40 simultaneous requests for the same asset | 40 upstream calls | **1** |
| Repeat of an identical request | 0/10 served locally | **10/10** |
| wasm transfer starts at | after settings + locale + join | **14 ms** after navigation |

The three changes behind that:

- **Request coalescing.** The engine asks for the same asset batch dozens of times at once
  and has no in-flight dedupe of its own. One request now goes upstream and the rest wait for
  its cache entry, which also removes the `429`s those duplicates used to earn.
- **Compression moved off the event loop, capped at 512 KB.** A large body crosses loopback in
  about a millisecond; gzipping it costs ~15 ms of CPU competing with the join's own file
  reads. Small JSON/JS is still compressed, once per cache entry.
- **The wasm is preloaded** with a `Link: rel=preload` header on the page at `/`, so the 30 MB
  transfer overlaps the settings/locale/join round trips instead of following them. Verified
  in the browser: one request only, so the engine's own fetch reuses it rather than
  downloading it twice.

Also: immutable CDN GETs are now browser-cacheable (`max-age=604800` for `rbxcdn.com`, a day
elsewhere), `.cache/enc` is swept at startup to a 192 MB budget, and `PORT` comes from the
environment.

**Not measured:** the effect on a real join's wall time — that needs a live session. The
duplicate-request count is the measured claim; the time saving follows from it.

### Shader warm-up (join freeze)

The freeze while a game loads its assets was shader linking. The engine links each program
and immediately asks for `LINK_STATUS`, which blocks the main thread until the GPU process
finishes, one program after another. Measured on a join of 150–190 programs:

| | First load | Reload | With warm-up |
|---|---|---|---|
| Main thread blocked in `getProgramParameter` | 3,300 ms | 1,104 ms | **38 ms** |
| Slowest single call | 260 ms | 166 ms | **4 ms** |
| Longest main-thread task | 3,157 ms | 1,046 ms | **none over 100 ms** |

[shaders.js](public/js/shaders.js) records every program the engine links (sources plus attribute
bindings), and on start links them all ahead of time with `KHR_parallel_shader_compile`, 12
at a time, polling the non-blocking completion status. The browser keeps the linked binaries,
so the engine's own blocking links hit the cache. The list is shared: `public/gen/shader-warmup.json`
ships with the repo and is warmed on every start, so a fresh browser profile is fast on its
first join too. In node mode the page reports programs the file lacks to `POST /__shaders`,
which merges them in; a browser's own extras are also kept in IndexedDB. Without the
extension it only records. `?warm=0` turns it off; `shaderWarmReport()` shows the counts.

### Asset prefetch (slow asset loading)

The browser opens at most six connections to `localhost:3000`, and every engine asset request
goes through it. Upstream each download takes ~200 ms, so assets arrived about thirty a second
regardless of line speed — measured as six requests in flight, rarely more, for the whole join.
The engine also resolves locations in tiny `assetdelivery` batches (one or two assets each).

A batch response already lists every asset's signed URL, so the server now downloads them
itself as soon as the batch answers, 32 at a time, into the proxy cache under the key the
engine's own request will use. An engine request for an asset still queued skips the line; one
still downloading waits for that download instead of starting another. The engine's six
connections then get loopback cache hits. `DFIntNumConcurrentBatchWorkflowsPerAssetProviderInstance`
is raised from 2 to 16 in `WebFlags.json` so more batches resolve at once.

Measured on a visible, first-visit join of the same game (engine asset cache and browser cache
empty, fresh server):

| | Without prefetch | With prefetch |
|---|---|---|
| Assets delivered | 1,725 | 1,596 |
| 50% delivered | 44.9 s | **16.7 s** |
| 90% delivered | 59.4 s | **24.1 s** |

Time to the loading screen leaving varied 14–53 s between joins of the same game (different
servers and spawn areas pull very different asset sets), so it is not a stable measure of this
change. `PREFETCH=0` turns prefetching off.

---

## Rendering notes

### Device pixel ratio (`renderScale`)

`WasmPlayer.js` computes `getEffectiveDevicePixelRatio() = devicePixelRatio * renderScale`
and sizes the canvas with it, but rasterises glyphs once. On a scaled display (125 %, 150 %,
200 %) every label is therefore painted twice with its outline about a pixel off — the
"glitchy text" look, worst on name tags and small labels.

**Changed:** the Render Resolution setting now sets `renderScale` directly (100% = 1, every
physical pixel), handed to the engine through `window.__webbloxRenderScale` instead of the URL, because full native resolution looked sharper in use. The one-pixel-per-CSS-pixel
pin described below is what 50% gives on a 2× display, and what the Performance preset uses.
If doubled text comes back on a scaled display, lower the resolution.

Originally, [index.html](public/index.html) fixed this by pinning the effective ratio to **one device pixel per
CSS pixel** using the engine's own `renderScale` parameter:

```js
if (!url.searchParams.has('renderScale') && devicePixelRatio > 1) {
  url.searchParams.set('renderScale', String(1 / devicePixelRatio));
  history.replaceState(null, '', url);
}
```

Verified at emulated 2× — canvas becomes 1280×800 for a 1280×800 viewport and text renders
single-pass. At 100 % scaling nothing changes. Pass your own `?renderScale=` to override.

### Frame time and adaptive resolution

The engine builds its WebGL2 context in `WasmPlayer.js` as
`getContext('webgl2', {powerPreference: 'high-performance'})` — every other attribute left at
its browser default. A canvas keeps the context it was first given, so the attributes the
wasm then requests are silently discarded. Those defaults are expensive for a full-screen
game: **MSAA on** (a multisampled backbuffer resolved every frame) and **alpha on** (the
compositor blends an opaque full-screen canvas with the page every frame).

[perf.js](public/js/perf.js) patches `getContext` for `#canvas` before the engine runs and creates the
surface the engine actually wants:

| Attribute | Default | Now |
|---|---|---|
| `antialias` | `true` | `false` — `?msaa=1` restores it |
| `alpha` | `true` | `false` — `?alpha=1` restores it |
| `premultipliedAlpha` | `true` | `false` |
| `desynchronized` | `false` | `false` — `?desync=1` opts into the low-latency path |
| `stencil` | `true` (WebGL default) | **`true`** — `?stencil=0` opts out, but see below |
| `powerPreference` | `high-performance` | unchanged (keeps the discrete GPU) |

The stencil buffer is not optional. `WebClient.wasm` imports `glStencilFunc`, `glStencilOp` and
`glStencilMask`, and its 2D layer clips with them: without a stencil buffer the clipped content
is tested against nothing and disappears, while the unclipped parent still draws. The symptom
is specific and confusing — a chat box or inventory frame renders but its text and rows do not,
which is easy to mistake for a text-rendering bug. Saving ~2 MB is not worth it.

Verified in a browser with `canvas.getContext('webgl2').getContextAttributes()`.

**The frame cap is the biggest lever.** The engine's main loop is emscripten's in `rAF` timing
mode, so it renders once per display refresh — with no regard for what the native client
would do. On the 180 Hz panel this was measured on, that is **three frames drawn for every one
the native client draws at its 60 fps default**. `perf.js` caps the loop at 60 by default.

The cap prefers an **even divisor** of the measured refresh rate, because that keeps the
cadence regular: 180 → 60, 144 → 72, 120 → 60, 60 → 60. But only when the divisor is close to
the target. On a 90 Hz panel the only divisor below 60 is 45, and 45 fps is worse than the
native client — so the cap falls back to the exact 60 and accepts a repeating 2,2,3-refresh
cadence, which is still vsync-locked. A divisor more than 10 % below the target is never used.

The same mistake hid in the resolution governor: it judged frame time against a budget that
was wrong until the display probe finished, stepped the ratio down every 1.2 s while that was
true, and then climbed back for the next thirty seconds. Every step is an engine re-layout, so
it read as **the picture zooming in and out every few seconds**, and a low persisted step made
every later load look soft. Adaptive resolution is therefore **off by default**; `?adaptive=1`
opts in, `?scale=` pins one value, and nothing about the ratio is stored any more.

Measured in the browser here: display detected as 180 Hz, default cap → **60.0 fps** at
16.68 ms intervals; `?fps=0` → 180 fps at 5.56 ms; `?fps=100` → **89.9 fps** (the 90 Hz
divisor), not 100.

Adaptation is available but **off by default**, because the engine re-lays-out its surface on
every ratio change: a governor that misjudges the budget trades frames for a visibly pulsing
picture, and any step it persists leaves later loads soft. `?adaptive=1` opts in. `WasmPlayer`
exposes the ratio as a plain property, `Module.getEffectiveDevicePixelRatio`, and re-reads it
whenever the canvas' `ResizeObserver` fires — so replacing that property changes render
resolution without touching the engine. When enabled, the governor compares against the
*actual* budget (`1000 / capped fps`), prefers the engine's own `get_render_time_ms` over frame
time, drops the ratio in 15 % steps down to 0.5, and climbs back after three comfortable
seconds. Frame time alone is a poor signal — it is quantised to the display cadence, so
16.7 ms means "60 Hz display" on one machine and "a dropped frame" on another; the engine's
render time is not.

It also counts hitches (frames over 34 ms) and long main-thread tasks, so a stutter can be
attributed to the renderer or to GC/texture decode rather than guessed at.

| Switch | Effect |
|---|---|
| `?fps=60` | Frame cap; default 60, matches the native client. `?fps=0` unlocks, `?fps=120` etc. |
| `?hud=1` | Overlay: fps, p95, refresh rate, engine render ms vs budget, ratio, hitches. |
| `?scale=0.75` | Pin an absolute ratio and disable adaptation. |
| `?adaptive=1` | Let the governor trade resolution for frame rate (opt-in; resizes are visible). |
| `window.perfReport()` | The same numbers as JSON, plus GPU renderer, context attributes and canvas size. |
| `window.perfReset()` | Restart the sample window. |

Verified so far: the attributes take effect; with `?adaptive=1` the hook installs and returns
our value and a 1 px padding nudge fires the engine's `ResizeObserver` while leaving
`clientWidth` unchanged; the frame cap holds 60, releases to 180 with `?fps=0`, and on a
display reporting 90 Hz selects **60 fps rather than 45**. By default the engine's own pixel
ratio is left alone (`renderRatio: null` in `perfReport()`) and nothing is resized at runtime.

**What is still unmeasured is the one number that matters: frame time with the engine
actually rendering.** This environment cannot start it (it needs a browser with
`exnref`/JSPI, plus a session), so everything here is mechanism-verified, not
performance-verified. Open a real session with `?hud=1` and read `perfReport()` before
quoting a gain. The expected shape is large: two thirds of the per-frame GPU work from the
cap alone, plus whatever the governor reclaims.

### Text input

The engine positions `#input-container` over a focused Roblox text box and **renders the text
through the native field** rather than on the canvas. `WebClient.js` drives it directly:

| Glue call | What it does |
|---|---|
| `set_text_input_color` | `field.style.color` from the text box's `TextColor3` + transparency |
| `set_text_input_font` | registers a `FontFace` from the bundle, then sets `fontFamily`, `fontWeight`, `fontSize`, `fontStyle` |
| `set_text_input_alignment` | `container.style.alignItems` — which only works if the container is a flex box |
| `set_text_input_rect` | `container.left/top/width/height`, `field.width/maxHeight` |
| `set_text_input_text` | `value` plus `selectionStart`/`selectionEnd` |
| `set_text_input_background` | `background: none` + `z-index: 100` when the field is shown, `background: white` + `z-index: -100` when parked behind the canvas |

Everything else is copied **verbatim from Roblox's own stylesheet** for this client build:

```css
#input-container { position: absolute; z-index: -100; top: 0; left: -1000px;
                   display: flex; justify-content: flex-start; border: none; outline: none; }
#input-input, #input-textarea { display: none; margin: 0; padding: 0;
                                border: none; outline: none; resize: none; }
#input-textarea { max-height: 100%; overflow: hidden; field-sizing: content; }
```

The engine sets the rect, alignment, font, colour and which of the two fields is visible as
**inline** styles, so nothing else belongs here. Two rules of our own each caused a bug:

| Rule we had invented | What it actually did |
|---|---|
| `display: block; width: 100%` on both fields | Two 100%-wide flex items in one row shrink to 50% each, so the active field sat in the **right half** of the box while an empty two-row textarea took the left half. Measured: left edge at 400 px inside a 600 px box. |
| `overflow: hidden` + forced height on the container | Clipped the field. The container is not a clipping box upstream. |

The only addition kept is `background: transparent !important`, which cannot affect layout and
guarantees the white rectangle with a resize grip never appears. `z-index: -100` is what parks
the idle field: the canvas paints an opaque black background, so the white field is drawn
*behind* the game rather than over it.

### UI gradients (`FFlagUIGpuGradient12`)

Roblox's GPU gradient path draws nothing in this WebGL build: every `Frame` or `ImageLabel`
filled through a `UIGradient` disappeared while its text and icons stayed. In RIVALS that was
the lobby Play button, "To Shooting Range", the Join buttons, the bottom bar's backing and the
map tiles. No shader fails to compile or link and no asset fails, so nothing is logged.
`WebFlags.json` sets `FFlagUIGpuGradient12` to `False`, which sends gradients through the CPU
path the engine used before; they render as on native.

### Joins stuck on "Loading experience…" (`FFlagNetworkPerfTestClientAnalysis5`)

The engine takes most of its flags live from `clientsettingscdn.roblox.com` on every page load,
so Roblox can change its behaviour without a new build. On 2026-10-29 Roblox turned
`FFlagNetworkPerfTestClientAnalysis5` on. With it on, this client connects, receives the
server's stream (about 10 MB for RIVALS, all of it reaching the page), then never finishes
loading and asks for almost no assets. A server already running kept working, because it
served the flags it had cached before the flip. `WebFlags.json` sets the flag back to `False`.

If every join hangs again with no code change, diff the live flags against an older copy and
test the changed ones with `?flag=Name=Value`; one bad flip is the most likely cause.

### Blurry studs and plastic (`FIntTM2NotSupportedUserMask`)

The built-in surface textures (`studs.dds`, `plastic/diffuse.dds`, `plastic/normal.dds`) were
drawn at 1/16 resolution: 8x128 instead of 128x2048, so studs showed as soft blobs. The texture
manager (TM2) streams these local files like downloaded ones: it uploads the mip tail first (the
largest level that fits in 128 px) and should stream the top levels in when they are needed. For
this class of texture it never does, in this build, whatever the quality settings. The texture's
user bit 9 marks it; adding that bit to `FIntTM2NotSupportedUserMask` (Roblox's live value
1048726 plus `0x200` = 1049238) makes TM2 load those textures whole, the way it did before
streaming. Downloaded game textures keep streaming. If Roblox changes the live mask, update the
value in `tools/patch-engine.js` to their new value with bit 9 set.

Found by hooking `texStorage2D` (the allocated size), a JS stack trace into the wasm, and a
flag table rebuilt from the wasm data section: every integer flag is a `{value, name, length}`
record, so its live value can be read from `Module.HEAPU8` and checked against overrides.

### Open rendering issues

Tracked in [TODO.md](TODO.md): some VFX render with the wrong colour, and name-tag badges that
showed as black pills need a re-check now that gradients render.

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
| `PORT` | Listen port, default `3000`. Two instances can run side by side. |
| `PROXY_CACHE_ALL=1` | Diagnostics only: treat every proxied origin as cacheable, so coalescing can be measured against a local upstream. |
| `PREFETCH=0` | Turn off asset prefetching (the server downloading every asset a batch lookup lists before the engine asks). |
| `PROXY_BROWSER_CACHE=0` | Diagnostics only: mark proxied assets `no-store`, so a repeated join measures a first visit rather than a reload. |
| `ASSET_LOG=1` | Log every asset id Roblox refuses inside a `200` batch response, once per id and error code. `GET /__assets` returns the refusals and every asset the engine requested (type, id, content representation). Ids only. |

### Graphics settings

The in-game menu (Esc → Settings) has WebBlox's graphics rows next to Roblox's own Graphics
Mode and Graphics Quality. **Graphics Preset** sets everything at once:

| Preset | Graphics quality | Resolution | Frame cap | Mesh detail | Anti-aliasing | Grass |
|---|---|---|---|---|---|---|
| Performance | Manual, level 1 | 50% | 60 | Lowest | Off | Off |
| Balanced | Automatic | 100% | 60 | Default | Default | On |
| Quality | Manual, level 10 | 100% | 60 | High | 4x | On |

Changing any row afterwards shows **Custom**. The rows are applied as:

| Setting | Applied as | When |
|---|---|---|
| Frame Rate Cap | the `perf.js` cap | immediately |
| Render Resolution | `renderScale` = resolution / 100 (100% renders every physical pixel) | next join |
| Mesh Detail | `DFIntCSGLevelOfDetailSwitchingDistance` and its `L12`/`L23`/`L34` levels | next join |
| Anti-Aliasing | `FIntDebugForceMSAASamples` | next join |
| Grass | `FIntFRMMinGrassDistance` / `FIntFRMMaxGrassDistance` = 0 | next join |

Roblox's Maximum Framerate row is hidden, because the `perf.js` cap is the one that works here.
Resolution waits for a join because the engine keeps its UI scale from startup; changing it
live zooms the menu.

How it works: the patch tool compiles [GraphicsSettings.luau](tools/lua/GraphicsSettings.luau)
and puts it in place of the `PlayerChoiceTranslationSettingInitializer` ModuleScript in
`InExperience.rbxm`. The module still builds that translation row, and it wraps
`Utility.AddNewRow` so it can add its rows once the Settings page has created Graphics Quality.
It reads and saves settings with `HttpRbxApiService` requests to
`https://apis.roblox.com/webblox/settings` (`?set=<json>` to save). Those requests never reach
Roblox: in node mode the server answers them ([server/settings.js](server/settings.js)) and
mirrors the values to the page through a long poll on `/__settings`; in wisp mode the service
worker hands them to the page. The page keeps the values in `localStorage`
(`webblox.settings`), merges the flags into `WebFlags.json` as the engine fetches it, and
"Default" leaves a flag unset. A `?fps=` or hand-written `?renderScale=` in the URL still wins.

Roblox CoreScript bytecode differs from stock Luau in three ways, all handled in
[luau-bytecode.js](tools/luau-bytecode.js): an 8-byte prefix, opcodes stored multiplied by 227,
and a 24-byte trailer the engine requires (without it the script fails with "bytecode
corrupted"). The engine scripts are version 9, so the compiler runs with call feedback and
fastpcall turned off and the output is rewritten to the version 9 layout. With `luau-compile`
on the PATH (`brew install luau`) the patch tool rebuilds
`tools/lua/GraphicsSettings.bytecode`; without it, the committed build is used.

Query parameters: `placeId`, `renderScale`, `baseUrl`, and the performance switches
`msaa`, `alpha`, `desync`, `adaptive`, `scale`, `hud` (see "Frame time and adaptive
resolution"), `warm=0` to disable the shader warm-up, and `flag=Name=Value` (repeatable) to
override any engine flag for that page load, e.g. `?flag=FFlagUIGpuGradient12=True` to compare
against the broken gradient path.

Ports: `3000` (HTTP + relay WebSocket), `4308` (WHIP bridge, loopback only).

---

### Loader

While a game loads, the loader shows its icon in place of the spinning mark and its thumbnail,
blurred, behind a dark centre that keeps the text readable. WasmPlayer fetches both; the
artwork is loaded through `/__proxy__/` because the page's cross-origin isolation blocks the
CDN images otherwise. The bar under the title fills with the engine download and sweeps for
the steps that report no percentage. The server sends `X-Decoded-Length` with the compressed
wasm so WasmPlayer can compute that percentage. Leave on the error panel goes to `/`, the
Roblox home screen; leaving a game from the in-game menu returns to the home screen inside the engine.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Stuck at "Loading experience…" with no join request | The window is occluded/backgrounded and Chrome throttles `requestAnimationFrame`, which the engine's startup loop needs. Keep the window visible; the audit runs needed `--disable-backgrounding-occluded-windows`. |
| "Roblox is already running in another tab" | The client takes a cross-tab lock (`navigator.locks`, plus a localStorage lease). Close the other tab and reload. |
| Blank page, console mentions `WebAssembly.Suspending` | Browser lacks JSPI/exnref. Use current stable Chrome or Edge. |
| Every join fails with 401/403 | `.roblosecurity` missing or expired. Replace it; the server picks up the new session within a second, then reload the page. |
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
- **Wisp mode moves the trust boundary.** The session lives in this browser's `localStorage`
  and every Roblox request — cookie attached — transits whichever public relay
  `public/cobalt/wisps.js` picks. A wisp relay terminates TLS upstream, so that host sees the
  requests and the cookie in the clear. Node mode keeps the cookie in this machine's memory
  and sends it from your own IP. Choose deliberately; the relays are community-run.
- Nothing is uploaded anywhere. All traffic goes to Roblox endpoints with your session, so
  Roblox sees the same requests a web session would.
- Using this may conflict with Roblox's terms of service. Your account, your call.

---

## Changing the engine build

1. Download the new bundle: every path in its `WebClient.metadata.json`, plus `WasmPlayer.js`,
   `WebClient.js`, `WebClient.wasm`, `WebClient.metadata.json`, `audio-processor-fast.js` and
   `shaders/shaders_glsles3_web.pack`, under
   `public/setup.rbxcdn.com/webclient/version-<hash>-RobloxWebClient/`. Copy the previous bundle
   first and download over it, so files the CDN no longer lists (such as `UniversalApp.rbxm`) stay.
2. Update the version in `server/config.js`, `tools/prep.js`, `tools/bench.js`,
   `tools/patch-engine.js` and `public/index.html`, then run `node tools/prep.js`.
3. Re-derive the home screen backport if the new build still lacks it (see below); the patch
   step refuses any `WebClient.wasm` other than the one the backport was made from.
4. Re-apply this project's own engine patches:

   ```bash
   node tools/patch-engine.js --check
   node tools/patch-engine.js
   ```

   It repairs text-mangled sky textures, rebuilds the login logo from `art/new logo.png`,
   redraws the home-header wordmark sprites, patches the Lua header (logo rect and aspect, with
   the script hashes recomputed) in `UniversalApp.rbxm` and `InExperience.rbxm`, compiles the
   graphics settings module into `InExperience.rbxm`, sets the `WebFlags.json` overrides, and
   patches the loader in `WasmPlayer.js` (wording, Leave goes home, download percentage,
   artwork through the proxy). Each patch
   reports `applied`, `already applied` or `FAILED`; `--check` reports without writing, and
   `--bundle <dir>` / `--logo <png>` override the defaults. The sprite rects and the Lua
   bytecode patterns were measured on `version-75f1039cb4964863`, so on a new engine those
   patches fail loudly instead of guessing; re-derive them and update the tables in the script.
   Needs Node 22.15+ (zstd).

---

### Home screen backport

[tools/backport](tools/backport) holds the result and the scripts that produced it.
`luaapp-bodies.wasm` (the ported function bodies) and `luaapp-plan.json` (where they go) are
applied by `patch-engine.js`, which checks the SHA-256 of the stock `WebClient.wasm` before and of
the result after, so it either reproduces the exact tested binary or fails.

What the splice does:

- replaces the five stub functions and the two callers of `startLuaApp` with their old bodies, and
  appends 37 functions they need that the new build stripped (44 in total);
- remaps every call, type, string, flag and data address to the new build, and copies the small
  vtables and callback tables the old code uses into a 4 KB block the heap no longer covers
  (the `sbrk` start moves up by 4 KB, and an active data segment fills the block);
- appends 17 function-table slots for function pointers inside those tables;
- changes `main`'s "no startup place id" branch to call a new function that runs the three
  calls the previous build's `main` made: `initializeLuaAppWithLoggedInUser`, the call that starts
  the app, and the launch-parameters call.

To re-derive it for another engine build, keep the previous build's `WebClient.wasm` next to the
new one and run the scripts in order: `wasm-tools print` both, `index_funcs.py`, `mkimage.py`,
`match.py`, `match2.py`, `constmap.py`, `constmap2.py`, `port.py`, `build.py`. `port.py` lists
anything it cannot map instead of guessing. Callee matches are only trusted when the bodies are
identical or at least three callers agree; one wrongly paired template instantiation was enough to
throw at startup.

## Provenance

- Engine files: Roblox's public `setup.rbxcdn.com` web-client distribution.
- Content files: the Roblox player installed on this machine.
- Everything else in this repository was written for this harness.

No license is granted for Roblox's files. This project is for local experimentation.
