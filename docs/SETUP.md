# Connect an assistant

First do the steps under "Start" in the [README](../README.md). `cutroom setup` then prints the exact lines for this computer. It never edits another program's settings.

Below, replace `/path/to/cutroom` with this folder. If `node` is not at `/opt/homebrew/bin/node`, use the path that `cutroom setup` prints. Use full paths, because apps opened from the Dock do not know your shell's `PATH`.

| Client | Support |
|---|---|
| Claude Code | Best supported |
| Codex CLI | Should work |
| Claude Desktop, Cursor, others | Should work. The steps follow their documentation |
| ChatGPT | Experimental. Needs a tunnel |

## Claude Code

```sh
claude mcp add --scope user cutroom -- /opt/homebrew/bin/node /path/to/cutroom/src/cli.ts mcp
```

Check with `claude mcp list`, or `/mcp` in a session.

## Codex CLI

```sh
codex mcp add cutroom -- /opt/homebrew/bin/node /path/to/cutroom/src/cli.ts mcp
```

Or in `~/.codex/config.toml`:

```toml
[mcp_servers.cutroom]
command = "/opt/homebrew/bin/node"
args = ["/path/to/cutroom/src/cli.ts", "mcp"]
```

Keep `tool_timeout_sec` at 60 (the default) or more: Cutroom answers within about 45 seconds and hands longer work back as a job.

## Claude Desktop

Open Settings > Developer > Edit Config. That opens `~/Library/Application Support/Claude/claude_desktop_config.json`. Add:

```json
{
  "mcpServers": {
    "cutroom": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/path/to/cutroom/src/cli.ts", "mcp"]
    }
  }
}
```

Quit Claude completely and open it again. If Cutroom is missing, look in `~/Library/Logs/Claude`.

## Cursor

Put the same JSON in `~/.cursor/mcp.json`, or in `.cursor/mcp.json` inside one project.

## Other clients

Any client that supports MCP can start the command above over stdio.

For clients that take an address instead, run `cutroom http` and use `http://127.0.0.1:4748/mcp`. It accepts connections from this computer only. Any program on this computer can then use it; set `CUTROOM_TOKEN` to ask for a bearer token as well.

## ChatGPT

ChatGPT cannot start programs on your computer, so it needs a tunnel. Two ways, both experimental:

**OpenAI's Secure MCP Tunnel** can run a local command, so nothing is opened to the internet by Cutroom. It needs a tunnel id and an API key from OpenAI. Follow OpenAI's guide for `tunnel-client`, and give it this as the MCP command:

```sh
/opt/homebrew/bin/node /path/to/cutroom/src/cli.ts mcp
```

**Your own HTTPS tunnel** to `cutroom http`:

```sh
export CUTROOM_TOKEN="$(openssl rand -hex 32)"
cutroom http --allow-host your-name.example.com
```

Cutroom refuses to start with `--allow-host` unless a token is set, and refuses requests that came through a proxy without one. This suits clients that can send `Authorization: Bearer <token>`. OpenAI's documentation offers OAuth or no authentication for ChatGPT and does not mention bearer tokens, so this way probably does not work there. Do not remove the token to make it work: whoever finds the address could then read your footage and import files from your computer.

## Settings

| Variable | Meaning |
|---|---|
| `CUTROOM_HOME` | Projects folder. Default `~/Movies/Cutroom` |
| `CUTROOM_TOKEN` | Bearer token for `cutroom http`, at least 16 characters |
| `PEXELS_API_KEY`, `PIXABAY_API_KEY`, `GIPHY_API_KEY` | Optional stock sources, in `.env` |

## When something is wrong

- Run `cutroom doctor`. Each problem comes with its fix.
- **"Waiting for heavy work"**: one transcription or render runs at a time, across all assistants, to spare memory. It continues by itself.
- **A file cannot be read**: macOS may be blocking the app that runs your assistant. Allow it in System Settings > Privacy & Security > Files and Folders.
- **Studio's link does not open**: it runs while an assistant session is open. `cutroom studio` keeps it open.
