# Maintaining

## Updating the engine

Every WebBlox patch is tied to one engine build. `npm run autoport` moves all of them to a new build and
checks the result. It works in `.cache/engine-update/<version>` and leaves `public/` alone until you
install the result.

1. Run `npm run autoport`. It downloads the live web client, matches its functions against the current
   build, ports every patch and builds a complete copy of `public/engine` and `public/gen` called the stage.
   The first run for a build takes a few minutes. Later runs reuse the saved function match.
2. Read `.cache/engine-update/<version>/report.md`. It lists every patch with its status, anything worth
   checking by hand, and what the contract checks found.
3. Run `npm run autoport -- --smoke` to boot the stage in a headless browser.
4. Run `npm run autoport -- --apply`, restart the server and play a few games. `--apply` swaps in the stage,
   updates the version in `server/config.js`, `public/index.html` and `TODO.md`, and replaces the plans in
   `tools/backport`. `npm run autoport -- --rollback` undoes all of that.
5. Commit the result.

`npm run update-engine` prints the current and live builds. `npm run autoport -- --help` lists every option.

The tool exits with 0 when the stage is ready, 2 when it works without some optional patches, and 1 when
it stopped. A stopped run changes nothing in `public/`. A stage that is missing optional patches installs
only with `--allow-partial`.

### What it ports

| Patch | How it moves to a new build | If it fails |
| --- | --- | --- |
| Home screen backport | Translates each function, table slot, string and data address in the 44 backported functions | Stops the update |
| System theme provider | Finds the vtable by address and checks its functions | Optional. The launcher stops following the device theme |
| Future lighting gates | Finds the three checks by pattern, and the shader pack names by text | Optional. Future lighting stays off |
| Light list end, raster depth clamp | Regenerated from patterns | Stops the update, because stale lights and clipped shadows would ship |
| Particle curves, bounds update, light cull skip, shadow thread | Regenerated from patterns | Optional. Each one costs main thread time |
| `WebClient.js` patches | Follows renamed minified identifiers | Stops the update |
| `WasmPlayer.js` wording | Follows renamed minified identifiers | Optional unless the patch calls WebBlox code |
| Lua bytecode edits and sprite rects | Finds each function by shape and re-reads the sprite table | Optional, except a replaced script that vanished |
| Desktop shaders, WGSL table | Runs `tools/port-shaders.js` and `tools/build-wgsl.mjs` on the stage | Stops the update |

### How it checks itself

The function matcher is only a starting point. It compares both builds using strings, call graphs, constants
and vtables, and matches about 97% of the code between real builds. Its weak answers can be wrong, so a patch
never trusts them. Each patch describes the code it edits as a small pattern with holes, and a hole binds
to whatever the new build has there: a struct offset, a local or a callee. A missing or ambiguous site fails
that one unit with the closest match and a code listing. The unit rolls back and the others carry on, so a
single run reports every problem at once.

After porting, the contract checks test what the JavaScript side assumes:

- The render worker still records GL calls the engine imports, with the same argument counts.
- The frame constant struct has not changed, so the rows in `fullbright.js` and `light-grid.js` still hold.
- Light entries are still 5 rows and the froxel transform is still at row 54.
- Fullbright treats every shader the same way it did.
- V8 and `wasm-tools` accept the patched module, and the patched JavaScript parses.
- The patches applied by `tools/patch-engine.js` reproduce the hash the planner recorded.

The contracts cannot see behaviour. A clean report means the patches landed where they should, and playing a
few games is still the final check.

### Where the data lives

`tools/backport/profile.json` holds every value tied to one build, and `tools/patch-engine.js` applies exactly
what it says. The profile and the plans next to it are the output of the last port and the input of the next.
`pristine.delta` rebuilds the unpatched `WebClient.wasm` from the patched one, because Roblox's CDN drops old
builds. It is about 3 KB.

### When a unit fails

Open the report and find the unit. Its code listing shows the closest match in the new build.

1. Change the pattern in [tools/autoport/patches](../tools/autoport/patches). `render-threads.js` holds the
   thread, light and depth patches, and `engine-wasm.js` holds the theme and gates. Use `gap(n)` where the
   compiler may reorder a few harmless instructions, and keep patterns short.
2. Run `npm run autoport` again. The saved match makes this take about a minute.
3. If the match itself is wrong, the report's named functions table shows it. A pattern that names a callee
   binds the true function and overrides the matcher.

If a contract check fails, the JavaScript in `public/js` needs changing to match the new build.

### Testing the tool

- `npm run autoport:test` runs the unit tests in a few seconds.
- `npm run autoport -- --selftest` rebuilds the live engine from its pristine download and compares every file
  with `public/`. Run it after changing a patch or the tool. `UniversalApp.rbxm` may differ in its compiled bundle
  when the live file came from another Windows upload with the same checksum. The report notes this.
- `node tools/autoport/test/scenarios.js` fakes new builds with a known answer: shuffled functions, renumbered
  locals, moved data, moved struct fields, renamed JavaScript, removed patch sites, and two updates in a row.
  Undoing a shuffle after a port must give the live engine byte for byte. It needs the pristine build in
  `.cache/engine-builds` and takes about 7 minutes. Pass `boot` to port a shuffled build and boot it to the
  launcher in a headless browser instead.

## Updating the launcher files

The web bundle no longer ships `UniversalApp.rbxm`, so `UniversalApp.rbxm` and `InExperience.rbxm` both
come from the latest Windows client. The server checks when it starts and then every hour.
`npm run update-launcher` runs the same check by hand.

- The tool replaces a file only when its checksum in the Windows package changes. It patches the new files
  in a staging folder and moves them into the bundle once every patch applies, so a running server never
  serves an unpatched file.
- If a patch no longer fits, the tool ports it to the new files and saves the result in
  `tools/backport/profile.json`, which then shows up in `git status`. If that fails, the current files stay and
  the log says so. Run `npm run autoport -- --force` for a full report.
- If Windows and the engine are on different releases, the current files stay until they match. `--force`
  takes the Windows files anyway.
- An update changes tracked files in `public/`, so it shows up in `git status`.
