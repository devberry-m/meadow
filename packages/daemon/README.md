# @meadow-cobrowsing/daemon

`meadowd` is the local coordinator for [Meadow](https://github.com/devberry-m/meadow#readme). It listens on `127.0.0.1` only, authenticates the Firefox extension and local clients with mutual HMAC challenge–response, and relays agent requests to the isolated Firefox **Meadow** container.

Most people never run it directly: `meadow` (`@meadow-cobrowsing/cli`) and `meadow-mcp` (`@meadow-cobrowsing/mcp`) start it on demand and stop it when idle.

```bash
meadowd --port 43110
```

The package also exports `MeadowDaemon`, `DaemonClient` and `AuthManager` for embedding. Requires Node.js 20 or newer. Security model: [SECURITY.md](https://github.com/devberry-m/meadow/blob/main/SECURITY.md).
