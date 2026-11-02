# Maintaining

## Updating the engine

`npm run update-engine` compares WebBlox's engine with Roblox's current web client build
(`clientsettingscdn.roblox.com/v2/client-version/WebClientApp`). With `--download` it fetches the new
bundle into `.cache/engine-update/<version>`, runs `patch-engine --check` against it and lists the files
that still name the old version.

1. Download the new bundle with `npm run update-engine -- --download`.
2. Update the version in the files it lists, replace `public/engine` with the new bundle, then run
   `npm run prep`.
3. If the build still lacks the home screen, re-derive the backport. Keep the previous `WebClient.wasm`
   next to the new one and run `wasm-tools print` on both. Then run the scripts in
   [tools/backport](../tools/backport) in this order: `index_funcs.py`, `mkimage.py`, `match.py`,
   `match2.py`, `constmap.py`, `constmap2.py`, `port.py`, `build.py`. `port.py` lists what it can't map
   instead of guessing.
4. Run `npm run patch -- --check`, then `npm run patch`. The sprite rects, bytecode patterns, the system
   theme provider (`SYSTEM_THEME`), the lighting gates (`LIGHTING_GATES`) and the render threads plan are tied
   to the build. Steps that no longer match fail and need re-measuring.
5. The render threads step fails on every new build. The engine still runs, with shadows on the main thread, but
   the same plan carries the light list terminator and the depth clamp call. Without them stale lights count as
   real ones and directional shadows clip, so don't ship a build with this step failing.
   To bring it back, update the function numbers and byte patterns in
   [tools/backport/render-threads.py](../tools/backport/render-threads.py), run it against the `WebClient.wasm`
   that step 4 wrote, and run `npm run patch` again. It stops if a pattern is gone. The strings
   `ShadowMapSystem`, `buildFrustums`, `fillGuiVertices` and `RenderInstancedCluster2` lead to the new numbers.
6. Run `npm run port-shaders` against the matching Windows release. See
   [Desktop shaders](internals.md#desktop-shaders).
7. Run `npm run build-wgsl` to rebuild the WebGPU shader table from the new pack. It lists the shaders it
   can't convert, and the renderer skips draws that need one of those.
8. Run `npm run smoke`. It starts its own server and a headless Chrome. It checks that the patches are
   applied, the launcher starts, the theme reaches the engine, and (signed in) that web views work. It
   saves a screenshot to `.cache/smoke.png`. Set `CHROME_PATH` if it can't find Chrome, and pass
   `--headed` to watch it.

## Updating the launcher files

The web bundle no longer ships `UniversalApp.rbxm`, so `UniversalApp.rbxm` and `InExperience.rbxm` both
come from the latest Windows client. The server checks when it starts and then every hour.
`npm run update-launcher` runs the same check by hand.

- The tool replaces a file only when its checksum in the Windows package changes. It patches the new files
  in a staging folder and moves them into the bundle once every patch applies, so a running server never
  serves an unpatched file.
- If a patch no longer fits, the current files stay and the log says so. Re-measure the patch, then run
  `npm run update-launcher -- --force`.
- If Windows and the engine are on different releases, the current files stay until they match. `--force`
  takes the Windows files anyway.
- An update changes tracked files in `public/`, so it shows up in `git status`.
