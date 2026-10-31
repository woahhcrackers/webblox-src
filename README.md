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

Open `http://localhost:3000/` for the WebBlox launcher, or `http://localhost:3000/?placeId=<id>` to
join a place directly. Roblox's own launcher is at `http://localhost:3000/roblox`, and you can also
open it from the profile menu or Settings. With no session, the launcher sends you to Roblox's
sign-in page; Quick Sign In works. The server saves the session to `.roblosecurity` in the project
folder. Delete that file to sign out.

## WebBlox launcher

The launcher in `public/launcher` is a plain web page, so it opens instantly and Play goes straight
to the game without loading the engine first. Leave in the in-game menu brings you back to it. It
calls the same Roblox APIs as the real launcher and covers Home, Charts, Search, game pages,
Avatar with a 3D preview, Marketplace, Chat, Friends, Profiles, Communities, Notifications,
Messages, Settings, Robux and Account.

A few things still open Roblox's own pages or launcher: signing in, buying Robux and the less common
account settings. `/?launcher=roblox` runs the Roblox launcher for as long as you stay on that page,
and games you leave from there return to it.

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
4. Joins always use the native client's identity, since many places refuse the web client
   ("Playtesters Only"). Native joins don't include a `gameFqdn`, so
   [server/join.js](server/join.js) builds one from the join script:
   `<token>-<machine>-<port>.<edge>.qdmux.roblox.com`, all in hex. The edge is the UDMUX
   address with the last octet plus one.
5. The engine opens a WebTransport session to that host and plays.

**Assets.** The engine looks up game assets in batches at `assetdelivery.roblox.com`, then
downloads them from `contentdelivery.roblox.com` and `fts.rbxcdn.com`. The server starts
downloading everything a batch lists before the engine asks. The engine also keeps its own
asset cache in the browser's origin-private file system (`rbx-storage`), so a game you've played
before loads mostly from disk and barely shows in the Network tab. Built-in content (fonts,
sky, sounds, UI) is served from the engine bundle in `public/engine/`.

**Home screen.** Roblox compiled the home app's entry points out of this build, and the engine
exits when there's no place id. [tools/backport](tools/backport) ports those functions from the
previous build into the new `WebClient.wasm`, so `/` opens the home screen and leaving a game
returns to it.

## Settings

Esc → Settings has WebBlox's rows next to Roblox's own graphics options. **Graphics Preset**
sets all of them at once:

| Preset | Quality | 3D resolution | Interface | View distance | Frame cap | Mesh detail | Anti-aliasing | Grass |
|---|---|---|---|---|---|---|---|---|
| Performance | Level 1 | 75% | Standard | Default | 60 | Lowest | Off | Off |
| Balanced | Automatic | 100% | Sharp | Default | 60 | Default | Off | On |
| Quality | Level 10 | Full | Sharp | Very Far | 60 | High | 4x | On |

3D Resolution scales only the 3D scene; menus and text are drawn separately and stay sharp.
On a high-DPI screen the engine draws the 3D scene at half the screen's pixel density; Full keeps
the pixel ratio just under 2 so it renders at the screen's real resolution, at about four times
the GPU cost. View Distance raises the engine's render distance (300 studs at Default, up to
1300 at Very Far). The engine's texture budget is set from the device's memory instead of the
64 MB WebGL reports.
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
| `PROXY_LOG=1` | Log every proxied request. Failed requests are always logged. |
| `ASSET_LOG=1` | Log asset ids Roblox refuses. `GET /__assets` lists them. |
| `SAVE_ASSETS=1` | Save every game's asset files to `game-cache/`, sorted by game. See [Cache by game](#cache-by-game). |
| `UPSTREAM_H2=0` | Talk to Roblox over HTTP/1.1 instead of HTTP/2. |

## Cache by game

When you join a place, the server tags your browser with that place, until the page reloads or you
join somewhere else. Each asset it then looks up or sends you is recorded under that place, with the
asset id, type, format and size. Records live in `.cache/places/` and survive restarts. Wisp mode
doesn't go through the server, so its joins aren't recorded.

| Search | Shows |
|---|---|
| `npm run cache` | Every recorded place, most recent first. |
| `npm run cache -- tower` | Places whose id, universe id or name contains `tower`, or that loaded asset `tower`. |
| `npm run cache -- --place 85445143621846` | That place's assets, largest first. Add `--type Mesh` or a search word to narrow it. |
| `GET /__cache?q=…&place=…&type=…&limit=…` | The same searches as JSON. `inMemory` marks assets the server still holds. |

### Saving the files

Start the server with `SAVE_ASSETS=1` to also write each game asset to disk, under
`game-cache/<Game name> (<place id>)/<type>/<asset id>.<ext>`. Everything the game loads is saved except other players' avatars. A script in the engine's settings
module reports what's on player characters and avatar copies in the world, and those files are skipped or
deleted unless the game also uses them elsewhere. It only runs while saving is on. Images, meshes, models and
animations the script doesn't see in the world are kept only if their creator also made something it did see, so
clothes and accessories that load outside the world stay out. Sounds and fonts skip this check. At server start,
avatar files are removed and missed assets are downloaded again. The extension comes from the
file's contents (png, ktx2, ogg, mesh, rbxm and so on). The folder comes from the type Roblox
reports, or from the contents when Roblox's type is missing or doesn't match them. A file moves
if its type becomes known after it was saved. Assets the browser already had cached
never pass through the server, so the server downloads those itself in the background, about
15 seconds after the game asks for them. An asset shared by several games is hard-linked
rather than stored twice. `SAVE_ASSETS_DIR` picks a different folder.

Most viewers show `.ktx2` textures as noise, because they're GPU-compressed (BC1 or BC3) and then
Zstandard-compressed. `npm run ktx2png` writes a viewable `<name>.ktx2.png` beside each one in
`game-cache/`, or in a folder you name after `--`.

[fun/viewer](fun/viewer) is a local website for browsing all of this, with 3D meshes, sounds and
animations. Run `npm run viewer`, then open http://localhost:3200/.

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
- **Future lighting gates** in `WebClient.wasm`. The engine only builds its "Future is bright"
  shadow maps and per-pixel local lights for an allowlist of graphics APIs (D3D11, Metal, Vulkan,
  consoles), so the web build fell back to the old shadow path and the lower lighting tiers. Two
  functions get `glsles3_web` added to their allowlist, and the local light check stops requiring
  compute support (`LIGHTING_GATES` in the patch tool).
- **Flag overrides** in `WebFlags.json`:
  - `FFlagUIGpuGradient12=False`. The GPU gradient path draws nothing in WebGL, which hid
    buttons and panels.
  - `FFlagNetworkPerfTestClientAnalysis5=False`. With it on, joins hang on "Loading
    experience…".
  - `FIntTM2NotSupportedUserMask` gets bit 9 added, so studs and plastic load at full
    resolution.
  - `DFIntNumConcurrentBatchWorkflowsPerAssetProviderInstance` is raised so more asset batches
    resolve at once.
  - `FFlagSmoothClusterUseTextureArrays=True`. Terrain uses 512 px texture arrays like the
    desktop client instead of the 256 px atlas.
  - `FFlagRenderLightIndexTexture2D=False`, so the light index texture is the 3D one the shader
    variants expect.

The page fixes a few things on its own:

- [perf.js](public/js/perf.js) creates the WebGL2 context without MSAA or alpha but keeps the
  stencil buffer, which the engine's UI clipping needs.
- [shaders.js](public/js/shaders.js) pre-links known shader programs in parallel, which removes
  the multi-second freeze on joins. The shipped list is `public/gen/shader-warmup.json`; programs
  the server learns while you play go to `.cache/shader-warmup.json` and are served merged with it.
- [gl-origin.js](public/js/gl-origin.js) converts sub-rectangle viewports and scissors on
  depth-only framebuffers to GL's bottom-left origin. The engine renders shadow cascades into
  tiles of one depth texture with top-left coordinates, so without it the near cascades were
  read from empty texels and cast no shadows.
- [light-grid.js](public/js/light-grid.js) fills the local light grid. On desktop a compute
  pass sorts point, spot and surface lights into screen tiles and depth slices; WebGL has no
  compute, so the page does the same on the CPU from the engine's own light list and froxel
  transform, and only when a light or the camera changes.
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

## Desktop shaders

Roblox's web shader pack only has the two lowest lighting tiers. `npm run port-shaders`
(`tools/port-shaders.js`) adds the desktop tiers by converting the Windows client's Vulkan pack
from the same release:

- downloads `<windows version>-shaders.zip` from setup.rbxcdn.com into `.cache/shader-port` and
  refuses a different release unless you pass `--windows <version-hash>` or `--force`;
- patches the SPIR-V ([spirv-patch.js](tools/spirv-patch.js)) and converts it to GLSL ES 3.00
  with `spirv-cross`, then validates it with `spirv-val` and `glslangValidator`;
- names samplers from the D3D11 pack's reflection data, since the engine binds some textures
  (the shadow atlas, the BRDF table) by name;
- rewrites the normal-map decode to the web's `(x * w, y)` form, because web normal maps are not
  stored as DXT5nm;
- replaces both terrain families with the texture-array versions;
- repairs Roblox's own web variants that WebGL rejects (an unsigned uniform index, and the EVSM
  blur's read flip);
- sizes uniform arrays to the buffers the web engine actually binds (the shadowed light block is
  84 vectors here, not 256), since WebGL refuses to draw with an undersized buffer.

It starts from the original pack each time (kept in `.cache/shader-port`), so running it again is
safe. `--check` reports whether the pack is ported. About 800 Vulkan variants can't be converted
(storage buffers, more than 16 texture units, multisampled textures) and are listed in
`.cache/shader-port/failures.txt`. It needs `spirv-cross`; `spirv-val` and `glslangValidator`
are optional but recommended (all three ship with the Vulkan SDK, or `brew install spirv-cross
spirv-tools glslang`).

## Updating the engine

`npm run update-engine` compares WebBlox's engine with Roblox's current web client build
(`clientsettingscdn.roblox.com/v2/client-version/WebClientApp`). With `--download` it fetches the
new bundle into `.cache/engine-update/<version>`, runs `patch-engine --check` against it and lists
the files that still name the old version.

1. Download the new bundle with `npm run update-engine -- --download`.
2. Update the version in the files it lists, replace `public/engine` with the new bundle, then run
   `npm run prep`.
3. If the build still lacks the home screen, re-derive the backport. Keep the previous
   `WebClient.wasm` next to the new one, run `wasm-tools print` on both, then run the scripts
   in [tools/backport](tools/backport) in this order: `index_funcs.py`, `mkimage.py`,
   `match.py`, `match2.py`, `constmap.py`, `constmap2.py`, `port.py`, `build.py`. `port.py`
   lists what it can't map instead of guessing.
4. Run `npm run patch -- --check`, then `npm run patch`. The sprite rects, bytecode patterns,
   the system theme provider (`SYSTEM_THEME`) and the lighting gates (`LIGHTING_GATES`) are tied
   to the build, so steps that no longer match fail and need re-measuring. Then run
   `npm run port-shaders` against the matching Windows release.
5. Run `npm run smoke`. It starts its own server and a headless Chrome, checks that the patches
   are applied, the launcher starts, the theme reaches the engine, and (signed in) that web views
   work, and saves a screenshot to `.cache/smoke.png`. Set `CHROME_PATH` if Chrome is not found,
   and pass `--headed` to watch it.

## Updating the launcher

The web bundle no longer ships `UniversalApp.rbxm`, so `UniversalApp.rbxm` and `InExperience.rbxm` both
come from the latest Windows client. The server checks when it starts and then every hour, and
`npm run update-launcher` runs the same check by hand.

- A file is only replaced when its checksum in the Windows package changes. The new files are
  patched in a staging folder and moved into the bundle once every patch applies, so a running
  server never serves an unpatched file.
- If a patch no longer fits, the current files stay and the log says so. Re-measure the patch, then run
  `npm run update-launcher -- --force`.
- If Windows and the engine are on different releases, the current files stay until they match. `--force`
  takes the Windows files anyway.
- An update changes tracked files in `public/`, so it shows up in `git status`.

## Wisp mode

`?mode=wisp` runs without the Node server, and opens the WebBlox launcher at `/launcher/`. To try
it locally, open `http://localhost:3000/?mode=wisp` or use Settings > Connection in the launcher. On a
static host serving `public/`, the root URL is enough, because a static host always uses wisp. It has
to be https or localhost, since it needs a service worker. The first request asks for your
`.ROBLOSECURITY` value. The in-game UI picker is hidden here because old UI builds come from the
Node server. Roblox requests then go through a public wisp relay listed in `public/cobalt/wisps.js` (or the one
given with `?wisp=`), and your session is stored in the browser's `localStorage`. Cobalt's epoxy
transport does TLS inside the browser, so the relay carries encrypted traffic: it sees which hosts
you connect to and how much, not your requests or cookie. You still trust the relay with that
metadata and with staying up; node mode keeps everything on your machine. Web views (Settings pages, challenges)
load through the service worker at `/__frame__/`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Blank page, console mentions `WebAssembly.Suspending` | The browser lacks JSPI. Use current Chrome, Edge or Helium. |
| Stuck loading while the window is hidden | Chrome throttles background tabs. Keep the window visible. |
| Every join fails with 401 or 403 | The session expired. Sign in again or replace `.roblosecurity`. |
| "Playtesters Only" | The place refused the native join too. |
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
├── public/                 site root: index.html, sw.js, js/, gen/, launcher/, the engine bundle
├── server/                 Node server: proxy, join, settings, static files, cache
├── tools/                  patch-engine.js, smoke.js, update-engine.js, update-launcher.js, prep.js, bench.js, lua/, backport/
├── art/                    logo and loader artwork used by the patch tool
└── bench/                  benchmark results from tools/bench.js
```

Engine files come from Roblox's public `setup.rbxcdn.com` distribution. No license is granted
for them. Everything else was written for this project.
