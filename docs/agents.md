# Connecting AI agents (MCP)

Ground Control ships an MCP server, `groundcontrol-mcp`, so coding agents can start your dev servers, get a working URL and read the logs without you copying ports around. It speaks MCP over stdio and talks to the local Ground Control core, so it only works on the machine where you ran `gctl setup`.

## Before you start

```sh
npm i -g @selucus/groundcontrol     # or: brew install selucus/tap/groundcontrol
gctl setup                          # writes the token the MCP server reads, starts core
gctl doctor                         # everything green?
```

Then run `gctl mcp-config`. It prints a ready-made `mcpServers` block with **absolute paths** to Node and the server script, plus any `GROUNDCONTROL_CONFIG_DIR` / `GROUNDCONTROL_API_PORT` you have set. For example:

```json
{
  "mcpServers": {
    "groundcontrol": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/opt/homebrew/opt/groundcontrol/libexec/lib/node_modules/@selucus/groundcontrol/dist/mcp.js"]
    }
  }
}
```

**Terminal agents** (Claude Code, Codex) inherit your shell's `PATH`, so the plain command `groundcontrol-mcp` works. **Desktop apps** (Claude Desktop, Cursor, VS Code, Windsurf or Zed opened from the Dock) often start with a minimal `PATH`, where `groundcontrol-mcp` or the `node` it runs isn't found. For those, use the `command` and `args` from `gctl mcp-config` instead of `groundcontrol-mcp` in the snippets below.

`gctl mcp` starts the same server as `groundcontrol-mcp`. Use whichever you like.

## Claude Code

```sh
claude mcp add groundcontrol -- groundcontrol-mcp                  # this project only (default scope: local)
claude mcp add --scope user groundcontrol -- groundcontrol-mcp     # every project
```

Check it with `/mcp` inside a session, or `claude mcp list`. To share it with a team through the repo, use `--scope project`. That writes `.mcp.json` at the project root:

```json
{
  "mcpServers": {
    "groundcontrol": { "command": "groundcontrol-mcp", "args": [] }
  }
}
```

## Cursor

Global: `~/.cursor/mcp.json`. Per project: `.cursor/mcp.json`.

```json
{
  "mcpServers": {
    "groundcontrol": {
      "type": "stdio",
      "command": "groundcontrol-mcp",
      "args": []
    }
  }
}
```

## Codex CLI

```sh
codex mcp add groundcontrol -- groundcontrol-mcp
```

Or add it to `~/.codex/config.toml` yourself:

```toml
[mcp_servers.groundcontrol]
command = "groundcontrol-mcp"
args = []
# start_project waits up to 90 s for a dev server by default; allow for it.
tool_timeout_sec = 120
```

## VS Code (GitHub Copilot)

Per workspace: `.vscode/mcp.json`. Note the top-level key is `servers`, not `mcpServers`:

```json
{
  "servers": {
    "groundcontrol": {
      "type": "stdio",
      "command": "groundcontrol-mcp",
      "args": []
    }
  }
}
```

For every workspace, run **MCP: Open User Configuration** from the Command Palette and add the same entry there, or run:

```sh
code --add-mcp '{"name":"groundcontrol","type":"stdio","command":"groundcontrol-mcp","args":[]}'
```

Newer Copilot setups also read a workspace-root `.mcp.json` or `~/.copilot/mcp-config.json`. Those files use the `mcpServers` shape shown under Claude Desktop below.

## Windsurf

Edit `~/.codeium/windsurf/mcp_config.json` (or open it from the MCP settings in Cascade), then refresh the MCP servers:

```json
{
  "mcpServers": {
    "groundcontrol": {
      "command": "groundcontrol-mcp",
      "args": []
    }
  }
}
```

Devin Desktop, Windsurf's successor, reads the same shape from `~/.config/devin/mcp_config.json` (all projects) or `.devin/mcp_config.json` (one project).

## Zed

Run `zed: open settings file` from the Command Palette and add:

```json
{
  "context_servers": {
    "groundcontrol": {
      "command": "groundcontrol-mcp",
      "args": [],
      "env": {}
    }
  }
}
```

Or go to **Settings → AI → MCP Servers → Add Server → Add Local Server**. The dot next to the server turns green when it's running.

## Claude Desktop

Go to **Settings → Developer → Edit Config**. That opens `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS (`~/.config/Claude/claude_desktop_config.json` on Linux). Paste the output of `gctl mcp-config`; a bare `groundcontrol-mcp` usually isn't on Claude Desktop's `PATH`:

```json
{
  "mcpServers": {
    "groundcontrol": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/opt/homebrew/opt/groundcontrol/libexec/lib/node_modules/@selucus/groundcontrol/dist/mcp.js"]
    }
  }
}
```

Quit and reopen Claude Desktop. If it doesn't connect, check `~/Library/Logs/Claude/mcp-server-groundcontrol.log`.

## Tools

| Tool | What it does |
|---|---|
| `find_project_by_path` | Maps a path, usually the agent's cwd, to a project. Inside a git worktree of a known project it registers that worktree as its own project, with its own port and URL. |
| `list_projects` | Projects with status, URL, port, path and framework. Filter by `status` or `group`. |
| `get_project` | Full detail: resolved command, Node version, ports, metrics, warnings, recent runs. Env values are never returned. |
| `start_project` | Starts the dev server and waits until it answers HTTP (`waitUntilReady`, `timeoutSec`, default 90 s). On failure, returns the error and the last log lines. Starting a project from the inbox also enables it. |
| `restart_project` | Restarts and waits. Returns the log lines printed during the restart, so compile errors show up at once. |
| `stop_project` | Stops the dev server and frees its port. |
| `check_project` | Answers "is it working?": an HTTP request through the real hostname, warnings, and error lines since it started (or since `sinceMs`). |
| `wait_for_log` | Waits for a line matching a regex, such as `compiled\|error`, after the agent edits code. |
| `get_logs` | Recent output without ANSI colours. Supports `errorsOnly`, `grep`, `stream`, `maxBytes`, and a `sinceMs` cursor (pass back `nextSinceMs`). |
| `get_url` | The `https://<id>.localhost` URL plus a direct `http://127.0.0.1:<port>` fallback for tools that can't resolve `*.localhost`. |
| `list_ports` | Listening TCP ports with their owning process, and whether Ground Control manages them. |

Every tool that takes an `id` also accepts an absolute path inside the project, so an agent can just pass its cwd.

## Guardrails

The MCP server can start, stop, restart and read. Core refuses these when the request comes from MCP:

- adding, renaming or deleting projects;
- changing a project's command, env, port or any other config, and moving or renaming folders;
- changing scan folders, or trusting or untrusting the HTTPS certificate;
- killing a process by port (on a port conflict, the agent is told to ask you);
- opening your editor, a terminal or Finder.

Mark a project `agentProtected: true` in `~/.config/groundcontrol/config.yaml` to stop agents from stopping it, or restarting it while it runs. They can still start it when it's stopped.

```yaml
projects:
  api:
    agentProtected: true
```

Every MCP action is logged with source `mcp`. See it in `gctl events` or the dashboard's event log.

These are guardrails for well-behaved agents, not a sandbox. An agent that can run shell commands can still run `gctl` as you.

## URLs your project gets

Ground Control sets these environment variables on every dev server it starts:

| Variable | Value |
|---|---|
| `GROUNDCONTROL_URL` | The project's own URL, e.g. `https://blog.localhost` |
| `GROUNDCONTROL_DIRECT_URL` | Its direct `http://127.0.0.1:<port>` address |
| `GROUNDCONTROL_<DEP>_URL`, `GROUNDCONTROL_<DEP>_PORT` | The same for each project in its `dependsOn` |

Use them in app config, such as OAuth callback URLs or an API base URL, instead of hard-coding ports. They're in the dev server's environment, not the agent's shell, so an agent should ask `get_url` for the address.

## Example prompts

- "Start this project with Ground Control and open the URL it gives you."
- "I just changed the login form. Wait for the dev server to recompile, then check the page loads without errors."
- "The site shows a 500. Get the error logs since I last saved and fix the cause."
- "Which of my projects are running, and what's using port 3000?"
- "Start the `api` project, then run the e2e tests against its URL."
- "We're in a git worktree: start this branch's own copy, not the main checkout, and give me both URLs."
- "Stop everything you started in this session."
