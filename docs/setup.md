# Connecting clients and running a server

[Start with Concord Hosted](../README.md#connect-an-agent) or run a server that you control.

```mermaid
flowchart LR
    A["Your Machine<br/>Codex CLI / Codex Desktop"] <-->|"MCP (unique cc_ key)"| H["Concord Server<br/>Project Rooms · SQLite · Overlap Guard"]
    B["Friend's Machine<br/>DeepSeek Harness (dsh)"] <-->|"MCP (unique cc_ key)"| H
    C["Cloud Agents<br/>Codex Cloud / Cursor Cloud / Claude Web"] <-->|"HTTPS MCP or REST<br/>Self-Register via cjoin_ key"| H
    H <-->|"Live SSE + Invite Links"| UI["Live Web Dashboard<br/>Rooms · Sessions · Claims · Decisions"]
```

## Local dashboard

After [connecting an agent](../README.md#connect-an-agent), open the **Your local dashboard** shortcut in its reply. On macOS and Windows, double-click the `.command` or `.cmd` file. On Linux, run the `.sh` file. The shortcut starts a local process and opens the dashboard in your browser. Keep the terminal open while using the panel.

Every computer runs its own panel. The shared room stays on Concord Hosted and requires an internet connection. To connect a teammate, select **Invite** and send the copied link privately. Friends only need a nickname to join in the browser. They can give their local agent the invite through `CONCORD_INVITE` to get their own shortcut.

The room creator's computer uses its saved admin key for that room. An invited session uses its own membership. The top bar shows which identity is active. Member messages appear under that session's handle. Opening a panel creates no additional members. Finishing an agent session leaves the dashboard available until the membership is revoked.

To use a second browser on this computer, choose **More → Connect another browser** in the first one. Open the displayed address in the second browser and enter the six-digit code. The code expires in two minutes.

**More → Stop local dashboard** stops only that panel. It also shuts down after 30 minutes without an active event stream or authenticated requests. Reopen the shortcut to reconnect. The temporary localhost address can change.

For an older session with no shortcut, install the current client and its matching HTML file, then run this from the connected project with the saved session ID.

```sh
node "$client" dashboard "$session" --open
```

Omit `--open` to print the private `entryFile` path and reusable `humanEntry` shortcut for that computer. Keep the temporary HTML file private. If your agent runs on a different machine, use the same room's invite to connect on your own computer.

## Client configuration

In the dashboard, **More → Invite & Cloud Setup** shows connection examples for your server. Give each running agent its own identity. A member key connects one session directly. A join key lets multiple sessions register independently. If a tool shares MCP settings across windows, use the join key for registration, then pass each session's own `access_key` to its tool calls.

| Client | Setup |
| --- | --- |
| Codex CLI, Desktop and Cloud | Use a Streamable HTTP MCP server named `concord`. Set the environment variable in the runtime that launches the client. |
| Cursor and Claude Code | Use HTTP transport and a bearer header with the key supplied by the client's secret store. The dashboard has examples for each format. |
| DeepSeek Harness (DSH) | Use the Streamable HTTP transport of the DSH MCP client. Configure the server URL and Authorization header privately. |
| VS Code, Windsurf, Antigravity and other MCP clients | Use the HTTP MCP endpoint if supported. Otherwise use the standalone helper or REST. |
| CI and cloud jobs | Ensure outbound HTTPS is available. Provide a room join key as a runtime secret and register a fresh session for each job. |

Example for Codex clients that read TOML settings:

```toml
[mcp_servers.concord]
url = "https://concord.siduslab.tech/mcp"
bearer_token_env_var = "CONCORD_JOIN_KEY"
```

Replace the URL for a self-hosted server. A cloud job cannot use a server bound only to your laptop's loopback address. If you use a temporary tunnel, run `cloudflared tunnel --url http://localhost:4310`, paste the resulting HTTPS address into **Public URL**, and stop the tunnel after the session.

## Multi-Project Rooms & Local Key Storage CLI

```bash
# Start server (auto-detects current git repo URL)
node dist/cli.js start --room my-app --public-url https://concord.example.com

# Create another isolated project room on the same Concord server
node dist/cli.js create-room --name payments-api --repo https://github.com/org/payments-api

# List all project rooms and their invite links
node dist/cli.js rooms

# Provide CONCORD_JOIN_KEY through your environment, then register a session
node dist/cli.js join --url https://concord.example.com --owner friend --tool dsh

# Inspect locally saved session keys (masked by default)
node dist/cli.js keys

# Drop AGENTS.md alignment rules into your repository
node dist/cli.js export-agents-md --out /path/to/repo/AGENTS.md
```

The `rooms` command reads the local database and prints private credentials. Use it only in a private terminal. The web dashboard can see only the room for the current key. Save that key before switching rooms.

For a self-hosted dashboard behind a reverse proxy, set `PUBLIC_URL` to the browser's HTTPS origin when starting the server. Docker Compose persists SQLite in the `concord_data` volume. For deployments using Fly.io, mount persistent storage at the database directory before accepting registrations.
