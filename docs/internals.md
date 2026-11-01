# Internals

## How it works

A small Node server serves the engine, signs Roblox requests with your session and patches the join.
Game traffic goes straight from the browser to Roblox over WebTransport.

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
3. Every Roblox request goes through `/__proxy__/`. The server attaches the session, caches responses
   and merges duplicate requests.
4. Joins always use the native client's identity, since many places refuse the web client
   ("Playtesters Only"). Native joins don't include a `gameFqdn`, so
   [server/join.js](../server/join.js) builds one from the join script:
   `<token>-<machine>-<port>.<edge>.qdmux.roblox.com`, all in hex. The edge is the UDMUX address with
   the last octet plus one.
5. The engine opens a WebTransport session to that host and plays.

**Assets.** The engine looks up game assets in batches at `assetdelivery.roblox.com`, then downloads
them from `contentdelivery.roblox.com` and `fts.rbxcdn.com`. The server starts downloading everything
a batch lists before the engine asks. The engine also keeps its own asset cache in the browser's
origin-private file system (`rbx-storage`), so a game you've played before loads mostly from disk and
barely shows in the Network tab. Built-in content (fonts, sky, sounds, UI) comes from the engine bundle
in `public/engine/`.

**Home screen.** Roblox compiled the home app's entry points out of this build, and the engine exits
when there's no place id. [tools/backport](../tools/backport) ports those functions from the previous
build into the new `WebClient.wasm`, so the Roblox launcher opens and leaving a game returns to it.

## Engine fixes

`npm run patch` ([tools/patch-engine.js](../tools/patch-engine.js)) applies these to the engine bundle.
Each step reports `applied`, `already applied` or `FAILED`, and `--check` reports without writing.

- **Home screen backport** into `WebClient.wasm`. The tool checks the SHA-256 before and after, so it
  either produces the tested binary or stops.
- **Graphics settings.** [GraphicsSettings.luau](../tools/lua/GraphicsSettings.luau) is compiled to
  Roblox's CoreScript bytecode and placed in `InExperience.rbxm`.
- **Branding.** The WebBlox logo and wordmarks, plus the loader text in `WasmPlayer.js`.
- **Sky textures**, repaired after UTF-8 mangling.
- **Main loop.** `WebClient.js` drove the engine from a 1 ms message loop, thousands of times a second.
  It now runs one step per `requestAnimationFrame`, with a 16 ms timer only while the tab is hidden. On
  the idle home screen that cut main-thread time from 184–258 to 74–111 ms per second, and frame time
  p95 from 32.6 to 17.2 ms.
- **Web views.** The web view iframe loads through the proxy, at `/__proxy__/` in node mode and
  `/__frame__/` through the service worker in Wisp mode.
- **Future lighting gates** in `WebClient.wasm`. The engine only builds its "Future is bright" shadow
  maps and per-pixel local lights for an allowlist of graphics APIs (D3D11, Metal, Vulkan, consoles), so
  the web build fell back to the old shadow path and the lower lighting tiers. The patch adds
  `glsles3_web` to two allowlists and stops the local light check from requiring compute support
  (`LIGHTING_GATES` in the patch tool).

### Flag overrides

These live in `WebFlags.json`.

| Flag | Why |
|---|---|
| `FFlagUIGpuGradient12=False` | The GPU gradient path draws nothing in WebGL, which hid buttons and panels. |
| `FFlagNetworkPerfTestClientAnalysis5=False` | With it on, joins hang on "Loading experience…". |
| `FIntTM2NotSupportedUserMask` with bit 9 added | Studs and plastic load at full resolution. |
| `DFIntNumConcurrentBatchWorkflowsPerAssetProviderInstance` raised | More asset batches resolve at once. |
| `FFlagSmoothClusterUseTextureArrays=True` | Terrain uses 512 px texture arrays like the desktop client, not the 256 px atlas. |
| `FFlagRenderLightIndexTexture2D=False` | The light index texture is the 3D one the shader variants expect. |
| `DFFlagRenderShadowMapInvertChartProcessingOrder=True` | Sorts shadow tile jobs the way the Windows and Mac clients do. Roblox doesn't send this flag to the web client, whose default is off. |

### Page fixes

- [perf.js](../public/js/perf.js) creates the WebGL2 context without MSAA or alpha but keeps the stencil
  buffer, which the engine's UI clipping needs.
- [shaders.js](../public/js/shaders.js) pre-links known shader programs in parallel, which removes the
  multi-second freeze on joins. The shipped list is `public/gen/shader-warmup.json`. Programs the server
  learns while you play go to `.cache/shader-warmup.json`, and the server merges the two.
- [gl-origin.js](../public/js/gl-origin.js) converts sub-rectangle viewports and scissors on depth-only
  framebuffers to GL's bottom-left origin. The engine renders shadow cascades into tiles of one depth
  texture with top-left coordinates. Without this, the near cascades read empty texels and cast no
  shadows. It also sets the star size. The engine draws stars 2 pixels wide in the 3D buffer, which runs
  at half density on a high-DPI screen, so the page shrinks them to keep them 2 screen pixels wide, with
  a minimum of 1 buffer pixel.
- [light-grid.js](../public/js/light-grid.js) fills the local light grid. On desktop a compute pass sorts
  point, spot and surface lights into screen tiles and depth slices. WebGL has no compute, so the page
  does the same on the CPU from the engine's own light list and froxel transform, and only when a light
  or the camera changes.
- `index.html` keeps the text-input elements on Roblox's own CSS.

The proxy also turns on web views in the app policy (`apis.roblox.com/guac-v2/v1/bundles/app-policy`), so
Settings and its pages open.

### System theme

Roblox's launcher follows your device's light or dark theme and switches when you change it. The page
reloads on the launcher, and in a game it waits until you return to the launcher.

The web engine has no system-theme support of its own. The patch tool gives `SystemThemeService` a
provider that reads one value from memory, and `index.html` writes `prefers-color-scheme` there (1 light,
2 dark). Two small bytecode edits in `UniversalApp.rbxm` make the launcher start from that system theme.

Theme choices in Settings > Device Preferences work while the launcher is open. The web engine doesn't
persist app storage, so the next launch starts from the device theme again.

## Desktop shaders

Roblox's web shader pack only has the two lowest lighting tiers. `npm run port-shaders`
([tools/port-shaders.js](../tools/port-shaders.js)) adds the desktop tiers by converting the Windows
client's Vulkan pack from the same release. The tool does the following:

- downloads `<windows version>-shaders.zip` from setup.rbxcdn.com into `.cache/shader-port`, and refuses
  a different release unless you pass `--windows <version-hash>` or `--force`
- patches the SPIR-V ([spirv-patch.js](../tools/spirv-patch.js)), converts it to GLSL ES 3.00 with
  `spirv-cross`, and validates it with `spirv-val` and `glslangValidator`
- names samplers from the D3D11 pack's reflection data, since the engine binds some textures (the shadow
  atlas, the BRDF table) by name
- rewrites the normal-map decode to the web's `(x * w, y)` form, because web normal maps aren't stored as
  DXT5nm
- replaces both terrain families with the texture-array versions
- repairs Roblox's own web variants that WebGL rejects (an unsigned uniform index, and the EVSM blur's
  read flip)
- removes the Y flip from `ShadowEvsmClearVS`. It gets the same tile rects as the EVSM copy passes, which
  don't flip, so on WebGL it cleared the mirrored tile and left the empty tile's old contents in place
- sizes uniform arrays to the buffers the web engine binds (the shadowed light block is 84 vectors here,
  not 256), since WebGL refuses to draw with an undersized buffer

It starts from the original pack each time, so you can run it again safely. `--check` reports whether the
pack is ported. About 800 Vulkan variants can't convert (storage buffers, more than 16 texture units,
multisampled textures), and the tool lists them in `.cache/shader-port/failures.txt`.

It needs `spirv-cross`. `spirv-val` and `glslangValidator` are optional. All three ship with the Vulkan
SDK, or run `brew install spirv-cross spirv-tools glslang`.

## Layout

```
webblox/
├── public/      site root: index.html, sw.js, js/, gen/, launcher/, the engine bundle
├── server/      Node server: proxy, join, settings, static files, cache
├── tools/       patch-engine.js, smoke.js, update-engine.js, update-launcher.js, prep.js, bench.js, lua/, backport/
├── fun/         the local asset viewer
├── art/         logo and loader artwork the patch tool uses
├── bench/       benchmark results from tools/bench.js
├── archive/     old launcher experiments, not used by the app
└── docs/        these docs
```
