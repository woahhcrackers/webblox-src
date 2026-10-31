<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="art/readme-logo-dark.png">
    <img src="art/readme-logo-light.png" alt="WebBlox" width="420">
  </picture>
</h1>

WebBlox runs Roblox's web client (`WebClient.wasm`) on your own machine, so you can play Roblox
experiences in Chrome without installing the player. It has its own launcher, and it adds graphics
settings to the in-game menu.

This is an unofficial, experimental project. It is not affiliated with Roblox, and using it may
break Roblox's terms of service.

## Quick start

You need Node 22.15 or newer and a Chromium browser with WebAssembly JSPI and `exnref`. Current
Chrome, Edge and Helium work, on macOS, Windows or Linux. There are no packages to install.

```bash
npm start
```

| Address | Opens |
|---|---|
| `http://localhost:3000/` | The WebBlox launcher |
| `http://localhost:3000/?placeId=<id>` | That place, directly |
| `http://localhost:3000/roblox` | Roblox's own launcher |

With no session, the launcher sends you to Roblox's sign-in page, and Quick Sign In works. The
server saves the session to `.roblosecurity` in the project folder. Delete that file to sign out.

The first load compiles about 100 MB of WebAssembly and takes up to a minute. Reloads take a few
seconds.

To run without the Node server, see [Wisp mode](docs/usage.md#wisp-mode).

## Docs

- [Usage](docs/usage.md) covers the launcher, graphics settings, URL and server options, the asset
  cache and Wisp mode.
- [Internals](docs/internals.md) covers how requests and joins work, the engine fixes, the desktop
  shaders and the project layout.
- [Maintaining](docs/maintaining.md) covers updating the engine and the launcher files.
- [TODO.md](TODO.md) lists open issues.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Blank page, console mentions `WebAssembly.Suspending` | The browser lacks JSPI. Use current Chrome, Edge or Helium. |
| Stuck loading while the window is hidden | Chrome throttles background tabs. Keep the window visible. |
| Every join fails with 401 or 403 | The session expired. Sign in again or replace `.roblosecurity`. |
| "Playtesters Only" | The place refused the native join too. |
| Joins hang with no code change | Roblox probably changed a live flag. Compare flags with an older copy and test suspects with `?flag=`. |

## Security

- `.roblosecurity` is a full account session. Git ignores it and the server saves it with owner-only
  permissions. Don't share it.
- The server listens on `127.0.0.1` only and rejects non-local Host and Origin headers.
- `/__proxy__/`, `/__settings`, `/__shaders` and `/__assets` need a token that the page receives as
  an HttpOnly cookie, so other programs on the machine can't use your session through the proxy.
  The server keeps the token in `.cache/proxy-token`. Delete that file to rotate it.
- The browser never sees your cookie in node mode. Logs leave out tickets, tokens and signatures.
- HAR exports from DevTools include your cookies. Don't commit them.

## License

Engine files come from Roblox's public `setup.rbxcdn.com` distribution. No license is granted for
them. Everything else was written for this project.
