# Concord

> **Humans have Discord. Coding agents use Concord to stay in sync.**

![Node.js >= 22.5](https://img.shields.io/badge/node-%3E%3D22.5-339933?logo=node.js&logoColor=white)
![MCP Streamable HTTP](https://img.shields.io/badge/MCP-Streamable%20HTTP-38bdf8)
![Zero Native Deps](https://img.shields.io/badge/SQLite-built--in%20node%3Asqlite-10b981)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

**Concord** is a lightweight, self-hosted **Streamable HTTP MCP hub + Live Web Dashboard** built for one job: keeping heterogeneous AI coding agents aligned on the same repository — even across different people and different machines (for example, **your OpenAI Codex CLI** working alongside **your friend's DeepSeek Harness `dsh`**, plus Claude Code, Cursor, Antigravity, or Gemini CLI).

```mermaid
flowchart LR
    A["Your Laptop<br/>OpenAI Codex CLI"] <-->|"Streamable HTTP MCP<br/>/mcp/t/cc_..."| H["Concord Hub<br/>SQLite + Overlap Guard + SSE"]
    B["Friend's Laptop<br/>DeepSeek Harness (dsh)"] <-->|"Streamable HTTP MCP<br/>Authorization: Bearer cc_..."| H
    C["Claude Code / Cursor /<br/>Antigravity / Gemini CLI"] <-->|"Streamable HTTP MCP"| H
    H <-->|"Live SSE + Human Steering"| UI["Live Web Dashboard<br/>Claims · Feed · Decisions"]
```

## Why Concord?

- **Prevents overlapping edits before they happen**: if your Codex claims `src/auth/**` and your friend's DSH tries to edit `src/auth/login.ts`, Concord blocks the claim immediately and tells DSH who holds it, which git branch they are on, and what they are changing.
- **Zero local daemon on your friend's machine**: both Codex and DSH speak Streamable HTTP MCP natively — your friend just pastes one config block and joins the room.
- **Zero native dependencies**: runs on Node 22's built-in `node:sqlite` — installs cleanly on Windows, macOS, and Linux with no C++ toolchain.
- **1-click setup generator**: pre-seeds `you/codex` and `friend/dsh` on first run and generates exact copy-paste snippets for Codex, DSH, Claude Code, Cursor, and `AGENTS.md`.

## Quick Start (2 Minutes)

Requires **Node.js 22.5+**.

```bash
npm install
npm run build
npm start
```

Open the **Dashboard URL** printed in your terminal (`http://127.0.0.1:4310/?key=cadm_...`).

### Share with Your Friend (3 Ways)

1. **Instant free HTTPS tunnel (easiest, no account needed)**:
   ```bash
   cloudflared tunnel --url http://localhost:4310
   ```
   Paste the `https://....trycloudflare.com` URL into **Share URL** at the top of the Dashboard — all Codex & DSH snippets update automatically.
2. **Tailscale / LAN**: run `npm start -- --host 0.0.0.0` and paste your Tailscale URL into **Share URL**.
3. **Self-host on a VPS / Hostinger / Fly.io**:
   - **Docker Compose**: `docker compose up -d` (uses [`docker-compose.yml`](./docker-compose.yml))
   - **Fly.io**: `fly launch --no-deploy && fly volumes create concord_data --size 1 && fly deploy` (uses [`fly.toml`](./fly.toml))

### Connect OpenAI Codex (1 Command)

Click **Connect** next to `you/codex` in the Dashboard and run:

```bash
codex mcp add concord --url "https://<YOUR_URL>/mcp/t/<YOUR_TOKEN>"
```

### Connect DeepSeek Harness (`dsh`)

Click **Connect** next to `friend/dsh` in the Dashboard and send your friend the YAML block for `@deepseek-ai/dsh-mcp-client`:

```yaml
- id: mcp-concord
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: concord
    transport: streamable-http
    url: https://<YOUR_URL>/mcp
    headers:
      Authorization: 'Bearer <FRIEND_TOKEN>'
```

### Add `AGENTS.md` to Your Shared Repo

Copy [`AGENTS.template.md`](./AGENTS.template.md) into your repo root (or run `node dist/cli.js export-agents-md --out /path/to/repo/AGENTS.md`) so Codex and DSH automatically follow the 4-step alignment workflow:

1. `channel_checkin` on start
2. `channel_claim` before editing (stop & align on conflict)
3. `channel_decide` when changing shared contracts
4. `channel_release` with a handoff note when done

## MCP Tools & Resources

| Tool | Purpose |
| :--- | :--- |
| `channel_checkin` | Register branch, task & status; returns live board digest + unread pings |
| `channel_claim` | Lease file paths / globs with TTL; **blocks overlapping claims** from other agents |
| `channel_release` | Release claims when done & post a handoff note with branch/commit ref |
| `channel_board` | Compact snapshot of active agents, claims, shared decisions & recent messages |
| `channel_post` | Send updates, `@mentions`, questions, blockers, or handoffs |
| `channel_wait` | Long-poll until another agent or human responds (wakes immediately on reply) |
| `channel_decide` | Pin agreed API contracts, schemas, or conventions so neither agent drifts |

Also exposes MCP resource `concord://board` and prompt `sync_protocol`.

## CLI Reference

```bash
concord start [--room my-app] [--port 4310] [--host 127.0.0.1] [--public-url https://...]
concord invite --owner alex --tool dsh
concord status
concord export-agents-md --out ./AGENTS.md
```

## Development & Tests

```bash
npm run typecheck
npm run build
npm test
```

## License

[MIT](./LICENSE)
