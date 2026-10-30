<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="art/readme-logo-dark.png">
    <img src="art/readme-logo-light.png" alt="WebBlox" width="420">
  </picture>
</h1>

WebBlox runs Roblox's web client (`WebClient.wasm`) on your own machine, so you can play
Roblox experiences in Chrome without installing the player. It includes the Roblox home screen,
which Roblox removed from the current web build, and adds graphics settings to the in-game menu.

A small Node server serves the engine, signs Roblox requests with your session and patches the
join. Game traffic goes straight from the browser to Roblox over WebTransport.

This is an unofficial, experimental project. It is not affiliated with Roblox, and using it may
break Roblox's terms of service.

## Quick start

Requirements:

- Node 22.15 or newer
- A Chromium browser with WebAssembly JSPI and `exnref`. Current Chrome, Edge and Helium work.
- macOS, Windows or Linux

```bash
npm start
```

There are no packages to install.

Open `http://localhost:3000/` for the home screen, or `http://localhost:3000/?placeId=<id>` to
join a place directly. With no session, the engine shows Roblox's sign-in page; Quick Sign In
works. The server saves the session to `.roblosecurity` in the project folder. Delete that file
to sign out.

The first load compiles about 100 MB of WebAssembly and takes up to a minute. Reloads take a
few seconds.

## How it works

```
browser: public/index.html ── WasmPlayer.js ── WebClient.wasm
   │                                               │
   │ Roblox HTTP via sw.js                         │ game traffic
   ▼                                               ▼
server/  /__proxy__/<url>                    WebTransport to <name>.qdmux.roblox.com
   │
   └── gamejoin, assetdelivery, CDN, APIs (with your session)
```

1. `public/index.html` registers the service worker and loads the patched `WasmPlayer.js`.
2. The player fetches flags from Roblox's settings CDN. The page merges in WebBlox's overrides
   (`WebFlags.json`), the graphics settings and any `?flag=` values.
3. Every Roblox request goes through `/__proxy__/`. The server attaches the session, caches
   responses and merges duplicate requests.
4. For joins, the server tries the web client's identity first, then a native one when a place
   refuses web joins. Native joins don't include a `gameFqdn`, so
   [server/join.js](server/join.js) builds one from the join script:
   `<token>-<machine>-<port>.<edge>.qdmux.roblox.com`, all in hex. The edge is the UDMUX
   address with the last octet plus one.
5. The engine opens a WebTransport session to that host and plays.

**Assets.** The engine looks up game assets in batches at `assetdelivery.roblox.com`, then
downloads them from `contentdelivery.roblox.com` and `fts.rbxcdn.com`. The server starts
downloading everything a batch lists before the engine asks. The engine also keeps its own
asset cache in the browser's origin-private file system (`rbx-storage`), so a game you've played
before loads mostly from disk and barely shows in the Network tab. Built-in content (fonts,
sky, sounds, UI) is served from the engine bundle in `public/setup.rbxcdn.com/`.

**Home screen.** Roblox compiled the home app's entry points out of this build, and the engine
exits when there's no place id. [tools/backport](tools/backport) ports those functions from the
previous build into the new `WebClient.wasm`, so `/` opens the home screen and leaving a game
returns to it.

## Settings

Esc → Settings has WebBlox's rows next to Roblox's own graphics options. **Graphics Preset**
sets all of them at once:

| Preset | Quality | 3D resolution | Interface | Frame cap | Mesh detail | Anti-aliasing | Grass |
|---|---|---|---|---|---|---|---|
| Performance | Level 1 | 75% | Standard | 60 | Lowest | Off | Off |
| Balanced | Automatic | 100% | Sharp | 60 | Default | Off | On |
| Quality | Level 10 | 100% | Sharp | 60 | High | 4x | On |

3D Resolution scales only the 3D scene; menus and text are drawn separately and stay sharp.
Interface Resolution set to Standard draws menus and text at 1x on high-DPI screens, which saves
GPU time. Anti-aliasing (MSAA) is the most expensive option: turning it off cuts GPU time per
frame by about a quarter.

The frame cap changes immediately and controls the engine directly: the patched main loop runs
one engine step per display frame, so the cap sets how often it renders. The other settings apply
on the next join. Settings are saved in the browser.

URL options:

| Option | Effect |
|---|---|
| `placeId=<id>` | Join this place instead of opening the home screen. |
| `fps=<n>` | Frame cap. `fps=0` removes it. |
| `renderScale=<n>` | Whole-canvas resolution multiplier, overriding Interface Resolution. |
| `flag=Name=Value` | Override one engine flag for this load. Repeatable. |
| `hud=1` | Frame-time overlay. `perfReport()` in the console prints the same numbers. |
| `msaa=1`, `alpha=1`, `desync=1` | Restore WebGL context defaults that WebBlox turns off. |
| `adaptive=1`, `scale=<n>` | Adaptive resolution, or a fixed ratio. Off by default. |
| `warm=0` | Turn off shader warm-up. |
| `mode=wisp` | Use wisp mode for this load (see below). |
| `wisp=<wss url>` | In wisp mode, use only this wisp server instead of the built-in list. |

## Server options

| Variable | Effect |
|---|---|
| `PORT` | Listen port. Default `3000`. |
| `PREFETCH=0` | Don't prefetch assets listed in batch lookups. |
| `NATIVE_JOIN=1` | Try the native identity before the web one when joining. |
| `PROXY_LOG=1` | Log every proxied request. Failed requests are always logged. |
| `ASSET_LOG=1` | Log asset ids Roblox refuses. `GET /__assets` lists them. |

## Engine fixes

`npm run patch` (`tools/patch-engine.js`) applies these to the engine bundle. Each step reports
`applied`, `already applied` or `FAILED`, and `--check` reports without writing.

- **Home screen backport** into `WebClient.wasm`. It checks the SHA-256 before and after, so it
  either produces the tested binary or stops.
- **Graphics settings.** [GraphicsSettings.luau](tools/lua/GraphicsSettings.luau) is compiled
  to Roblox's CoreScript bytecode and placed in `InExperience.rbxm`.
- **Branding.** The WebBlox logo and wordmarks, plus the loader text in `WasmPlayer.js`.
- **Sky textures** repaired after UTF-8 mangling.
- **Main loop.** `WebClient.js` drove the engine from a 1 ms message loop, thousands of times a
  second. It now runs one step per `requestAnimationFrame`, with a 16 ms timer only while the tab
  is hidden. On the idle home screen that cut main-thread time from 184–258 to 74–111 ms per
  second, and frame time p95 from 32.6 to 17.2 ms (every frame on time at 60 Hz).
- **Web views.** The web view iframe loads through the proxy (`/__proxy__/` in node mode,
  `/__frame__/` through the service worker in wisp mode).
- **Flag overrides** in `WebFlags.json`:
  - `FFlagUIGpuGradient12=False`. The GPU gradient path draws nothing in WebGL, which hid
    buttons and panels.
  - `FFlagNetworkPerfTestClientAnalysis5=False`. With it on, joins hang on "Loading
    experience…".
  - `FIntTM2NotSupportedUserMask` gets bit 9 added, so studs and plastic load at full
    resolution.
  - `DFIntNumConcurrentBatchWorkflowsPerAssetProviderInstance` is raised so more asset batches
    resolve at once.

The page fixes a few things on its own:

- [perf.js](public/js/perf.js) creates the WebGL2 context without MSAA or alpha but keeps the
  stencil buffer, which the engine's UI clipping needs.
- [shaders.js](public/js/shaders.js) pre-links known shader programs in parallel, which removes
  the multi-second freeze on joins. The shipped list is `public/gen/shader-warmup.json`; programs
  the server learns while you play go to `.cache/shader-warmup.json` and are served merged with it.
- `index.html` keeps the text-input elements on Roblox's own CSS.

The proxy also turns on web views in the app policy
(`apis.roblox.com/guac-v2/v1/bundles/app-policy`), so Settings and its pages open.

The home screen follows your device's light or dark theme, and switches when you change it (the
page reloads on the launcher; in a game it waits until you return to the launcher). The web engine has no system-theme
support of its own, so the patch tool gives `SystemThemeService` a provider that reads one value
from memory, and `index.html` writes `prefers-color-scheme` there (1 light, 2 dark). Two small
bytecode edits in `UniversalApp.rbxm` make the launcher start from that system theme. Theme
choices in Settings > Device Preferences work while the launcher is open, but the web engine does
not persist app storage, so the next launch starts from the device theme again.

## Updating the engine

`npm run update-engine` compares WebBlox's engine with Roblox's current web client build
(`clientsettingscdn.roblox.com/v2/client-version/WebClientApp`). With `--download` it fetches the
new bundle next to the current one, runs `patch-engine --check` against it and lists the files that
still name the old version.

1. Download the new bundle with `npm run update-engine -- --download`.
2. Update the version in the files it lists, then run `npm run prep`.
3. If the build still lacks the home screen, re-derive the backport. Keep the previous
   `WebClient.wasm` next to the new one, run `wasm-tools print` on both, then run the scripts
   in [tools/backport](tools/backport) in this order: `index_funcs.py`, `mkimage.py`,
   `match.py`, `match2.py`, `constmap.py`, `constmap2.py`, `port.py`, `build.py`. `port.py`
   lists what it can't map instead of guessing.
4. Run `npm run patch -- --check`, then `npm run patch`. The sprite rects, bytecode patterns and
   the system theme provider (`SYSTEM_THEME`) are tied to the build, so steps that no longer match
   fail and need re-measuring.
5. Run `npm run smoke`. It starts its own server and a headless Chrome, checks that the patches
   are applied, the launcher starts, the theme reaches the engine, and (signed in) that web views
   work, and saves a screenshot to `.cache/smoke.png`. Set `CHROME_PATH` if Chrome is not found,
   and pass `--headed` to watch it.

## Wisp mode

`?mode=wisp` runs without the Node server. Any static host serving `public/` works. Roblox
requests then go through a public wisp relay listed in `public/cobalt/wisps.js` (or the one
given with `?wisp=`), and your session is stored in the browser's `localStorage`. Cobalt's epoxy
transport does TLS inside the browser, so the relay carries encrypted traffic: it sees which hosts
you connect to and how much, not your requests or cookie. You still trust the relay with that
metadata and with staying up; node mode keeps everything on your machine. Web views (Settings pages, challenges)
load through the service worker at `/__frame__/`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Blank page, console mentions `WebAssembly.Suspending` | The browser lacks JSPI. Use current Chrome, Edge or Helium. |
| "WebBlox is already running in another tab" | Close the other tab and reload. |
| Stuck loading while the window is hidden | Chrome throttles background tabs. Keep the window visible. |
| Every join fails with 401 or 403 | The session expired. Sign in again or replace `.roblosecurity`. |
| "Playtesters Only" | The place refused both web and native joins. |
| Joins hang with no code change | Roblox probably flipped a live flag. Compare flags with an older copy and test suspects with `?flag=`. |

Open issues are in [TODO.md](TODO.md).

## Security

- `.roblosecurity` is a full account session. It's git-ignored and saved with owner-only
  permissions. Don't share it.
- The server listens on `127.0.0.1` only and rejects non-local Host and Origin headers.
- `/__proxy__/`, `/__settings`, `/__shaders` and `/__assets` need a token that the page receives as
  an HttpOnly cookie, so other programs on the machine can't use your session through the proxy.
  The token is kept in `.cache/proxy-token`; delete it to rotate it.
- The browser never sees your cookie in node mode. Logs leave out tickets, tokens and
  signatures.
- HAR exports from DevTools include your cookies. Don't commit them.

## Layout

```
webblox/
├── public/                 site root: index.html, sw.js, js/, gen/, the engine bundle
├── server/                 Node server: proxy, join, settings, static files, cache
├── tools/                  patch-engine.js, smoke.js, update-engine.js, prep.js, bench.js, lua/, backport/
├── art/                    logo and loader artwork used by the patch tool
└── bench/                  benchmark results from tools/bench.js
```

Engine files come from Roblox's public `setup.rbxcdn.com` distribution. No license is granted
for them. Everything else was written for this project.
