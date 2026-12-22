# @meadow-cobrowsing/cli

The `meadow` command line for [Meadow](https://github.com/devberry-m/meadow#readme): shared, container-isolated Firefox browsing for humans and AI agents.

```bash
# from a built checkout of the repository (there is no npm release yet):
npm link --workspace @meadow-cobrowsing/cli
meadow pair                  # start meadowd and print the Firefox Sidebar pairing token
meadow install antigravity   # or: claude | codex | local-llm
meadow status
```

| Command | Purpose |
| :--- | :--- |
| `meadow pair [--rotate]` | Start `meadowd` and print (or rotate) the pairing token |
| `meadow status [--json]` | Daemon, Firefox extension, container and tab status |
| `meadow open <url>` | Open a URL in the Firefox **Meadow** container |
| `meadow observe [--compact] [--tab <id>]` | Print a structured observation of a Meadow tab |
| `meadow daemon <start\|stop\|status>` | Manage the background `meadowd` process |
| `meadow daemon <enable\|disable>` | Start `meadowd` at login through a systemd user service, or stop doing so |
| `meadow install <target>` | Install or print the agent integration for a harness |
| `meadow doctor` | Diagnose local setup, permissions and pairing |
| `meadow firefox [setup\|reload\|status\|unsetup]` | Start Firefox with an unsigned local extension build loaded automatically |

Add `--space priv` to any command (or set `MEADOW_SPACE=priv`) to work in the second, pink **Meadow Priv** container instead: it has its own daemon (port 43111), pairing token and config directory (`~/.config/meadow-priv`). Example: `meadow pair --space priv`.

Requires Node.js 20 or newer and the Meadow Firefox extension. See the [main README](https://github.com/devberry-m/meadow#readme) for the full quickstart and [SECURITY.md](https://github.com/devberry-m/meadow/blob/main/SECURITY.md) for the security model.
