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
| `FFlagRenderFixCullHandleTransfer=True`, `FFlagShadowFValuesEnabled=True`, `FFlagTerrainShadowSkirtMainCamera=True` | Roblox sends these to the Windows and Mac clients but not to web, whose defaults are off. |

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

## WebGPU renderer

The engine only knows WebGL2. [gl-webgpu.js](../public/js/gl-webgpu.js) gives it an object that looks like a
WebGL2 context and runs every call on WebGPU instead. The engine doesn't change. In a browser, WebGL calls
pass through ANGLE, which validates and translates each one and tracks a lot of state. WebGPU skips most of
that, because state is compiled ahead of time into pipelines and bind groups.

The page picks the renderer before the engine starts. It reads `?renderer=`, then a failure flag in
`sessionStorage`, then the saved Renderer setting. When it uses WebGPU it sets `window.__webbloxWebGPU`, and
`ubo-stream.js`, `vertex-state.js`, `shaders.js` and `gl-origin.js` step aside because the layer does those
jobs itself. `light-grid.js` keeps only its culling code, which the layer calls.

**Shaders.** Browsers don't translate GLSL to WGSL at run time, so `npm run build-wgsl`
([tools/build-wgsl.mjs](../tools/build-wgsl.mjs)) does it ahead of time for the whole shader pack: GLSL to
SPIR-V with `glslangValidator`, then `spirv-opt --split-combined-image-sampler`, then WGSL with npm's
`naga-wasm`. The result is `public/gen/wgsl.txt` plus `wgsl-index.json`, keyed by a hash of the normalized
source ([gl-webgpu-key.js](../public/js/gl-webgpu-key.js)). It needs the same Vulkan SDK tools as
`port-shaders`. A shader missing from the table makes the program skip its draws and logs one error.

**Coordinates.** Storage keeps GL's row order. naga's SPIR-V reader already negates `gl_Position.y`, the
engine asks for `clipControl(LOWER_LEFT, ZERO_TO_ONE)` so depth needs no remap, and the layer flips the
front face to match. The default framebuffer is an ordinary texture, and `present()` copies it flipped to
the canvas.

**Uniforms.** The engine writes small uniform blocks into one buffer and overwrites them between draws.
The layer keeps a CPU copy, tracks each 256-byte granule's last write, copies only changed blocks into a
64 MB ring and binds them with dynamic offsets. A DOORS lobby frame writes about 18 MB this way, mostly
bone matrices.

**Failure.** No WebGPU, no adapter, a missing feature, a missing shader table or a lost device all set the
`sessionStorage` flag and reload on WebGL. So does a burst of 200 GPU errors. The layer has no silent
success path: `window.__webgpuGL.errors` lists what went wrong.

**Frame pacing.** On WebGL the main loop runs once per display frame. Under WebGPU, when a frame takes
longer than a display period, `__webbloxFrameLate` in [perf.js](../public/js/perf.js) starts the next one
as soon as the period has passed. Without this a 17 ms frame waits for the next vsync and DOORS sits at
33 ms per frame. The engine returns from an iteration without drawing if called within about 0.5 ms of
finishing the previous frame, so empty iterations retry straight away instead of waiting a whole period.
The loop also holds the next frame when three are already waiting on the GPU, which caps input latency.

A frame cap above the display's refresh rate can't use `requestAnimationFrame`, so on both renderers the loop
then runs on a timer in `perf.js`. The engine has its own limit of 240 fps and renders on a 4.17 ms grid, so
caps that don't fit the grid, like 144, hit the right average with uneven gaps.

**Presenting.** The engine can suspend through JSPI partway through a main loop iteration, so the layer
presents when the iteration finishes, not when the browser next runs microtasks. Presenting earlier put
half-drawn frames on screen as black, grey or white flashes. The canvas blit has its own submit, because one
GPU error invalidates a whole command buffer. WebGL drops a single out-of-range draw, while WebGPU would
lose the frame, so the layer checks index and vertex ranges and skips those draws.

**Reporting capabilities.** The engine reads `CLIP_DEPTH_MODE` back after enabling clip control. If it doesn't
get `ZERO_TO_ONE`, it picks shaders that treat depth as -1 to 1, which corrupts the EVSM shadow atlas and shows
up as a missing sun, the sky drawing over objects and flickering lights. `getParameter` answers these itself
and sends everything else to a probe WebGL context, so a new query can return `null` from the probe. Compare
new values against a real WebGL context.

**Light list.** The engine writes all 16320 bytes of the CB6 light block and never uploads a count. Past the
real lights is stale data from earlier frames. `lightCount` in [light-grid.js](../public/js/light-grid.js)
stops at the first repeated shadow slot, or where the rest of the list is at least half duplicates. Lights
counted twice were the random flicker in scenes with many lights.

**Tracing.** Start the server with `GL_TRACE=1` and open `?renderer=webgl&gltrace=<frames>&gltracename=<name>`
to record every GL call to `.cache/gl-traces/<name>`. Recording needs `renderer=webgl`, because the recorder
hooks the WebGL prototype. [tools/gl-replay-run.js](../tools/gl-replay-run.js) plays a trace on either
backend, and [tools/gl-replay-compare.js](../tools/gl-replay-compare.js) compares the frames pixel by pixel.
Set `CHROME` to a Chromium executable and make `puppeteer-core` reachable through `NODE_PATH`.

Don't trust `perfReport()` fps or the `requestAnimationFrame` rate when comparing renderers, since both can
read 60 while the engine draws far less. Count `window.__webgpuGL.stats.frames` per second. Per-pass GPU
timestamps aren't reliable on Apple GPUs, so removing passes in a replay is the better test.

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
