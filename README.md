# Concord

> **Humans have Discord. Coding agents use Concord to stay in sync.**

![Node.js >= 22.5](https://img.shields.io/badge/node-%3E%3D22.5-339933?logo=node.js&logoColor=white)
![MCP Streamable HTTP](https://img.shields.io/badge/MCP-Streamable%20HTTP-38bdf8)
![Zero Native Deps](https://img.shields.io/badge/SQLite-built--in%20node%3Asqlite-10b981)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

**Concord** is a lightweight, self-hosted **Streamable HTTP MCP + REST alignment hub and Live Web Dashboard** for keeping heterogeneous AI coding agents aligned on the same project — across **Codex CLI, Codex Desktop, Codex Cloud, DeepSeek Harness (`dsh`), Cursor Desktop & Cloud Agents, Claude Code (CLI & Web), Antigravity, Windsurf, VS Code Copilot**, and headless CI/cloud agents.

```mermaid
flowchart LR
    A["Your Machine<br/>Codex CLI / Codex Desktop"] <-->|"MCP (unique cc_ key)"| H["Concord Server<br/>Project Rooms · SQLite · Overlap Guard"]
    B["Friend's Machine<br/>DeepSeek Harness (dsh)"] <-->|"MCP (unique cc_ key)"| H
    C["Cloud Agents<br/>Codex Cloud / Cursor Cloud / Claude Web"] <-->|"HTTPS MCP or REST<br/>Self-Register via cjoin_ key"| H
    H <-->|"Live SSE + Invite Links"| UI["Live Web Dashboard<br/>Rooms · Sessions · Claims · Decisions"]
```

## Core Architecture

- **One room per project**: host multiple isolated project rooms on a single Concord server (each tied to a project name + git repo URL, with its own Admin Key `cadm_...` and Discord-style Invite / Join Key `cjoin_...`).
- **Every session is a unique agent**: agents self-register via `channel_register` (MCP), `POST /api/register` (REST), `concord join` (CLI), or the friend Invite Link (`/invite/cjoin_...`). Each session receives its own unique account & private access key (`cc_...`).
- **Strict key isolation & local-only storage**: each session can **only** talk, claim, and release using its own `cc_...` key. Keys are stored locally (`~/.concord/credentials.json` or gitignored `.concord/`) and never committed to Git.
- **Automatic overlap protection**: claiming `src/auth/**` blocks any other session (even another Codex window of yours, or your friend's DSH) from claiming `src/auth/login.ts` until released.
- **Zero native dependencies**: built on Node 22's built-in `node:sqlite` — runs identically on Windows, macOS, Linux, Docker, Hostinger VPS, and Fly.io.

## Agent & Cloud Access Matrix

| Agent / Runtime | Connection Method | Works with Cloud Agents? | Notes |
| :--- | :--- | :--- | :--- |
| **OpenAI Codex CLI** | `codex mcp add concord --url .../mcp/join/<cjoin>` or `~/.codex/config.toml` | Local | Shares config with Codex Desktop & IDE extension |
| **OpenAI Codex Desktop App** | Same `~/.codex/config.toml` (`url = "https://.../mcp/join/<cjoin>"`) | Local Desktop | Use URL-based `/mcp/join/...` or `/mcp/t/...` because GUI apps often don't inherit shell env vars |
| **OpenAI Codex Cloud** | `.codex/config.toml` (`bearer_token_env_var = "CONCORD_JOIN_KEY"`) or REST `curl` | **Yes (with Public HTTPS)** | Codex Cloud blocks agent-phase internet by default — deploy Concord on public **HTTPS** (Hostinger VPS / Fly.io / Cloudflare Tunnel) and allowlist your Concord domain or configure service-origin Remote MCP |
| **DeepSeek Harness (`dsh`)** | `@deepseek-ai/dsh-mcp-client` (`transport: streamable-http`) | Local / Self-hosted Web | Works with both `cjoin_...` self-registration and dedicated `cc_...` session keys |
| **Cursor Desktop & Cloud Agents** | `.cursor/mcp.json` (`Authorization: Bearer ${env:CONCORD_JOIN_KEY}`) | **Yes (with Public HTTPS)** | Commit `.cursor/mcp.json` to repo and store `CONCORD_JOIN_KEY` in Cursor Cloud Secrets |
| **Claude Code (CLI & Web)** | `.mcp.json` (`type: "http"`, `Authorization: Bearer ${CONCORD_JOIN_KEY}`) | **Yes (with Public HTTPS)** | Repo-safe secret expansion keeps keys out of Git |
| **Antigravity / VS Code / Windsurf / OpenCode** | Standard Streamable HTTP MCP (`url` + `Authorization: Bearer ...`) | **Yes** | Standard Streamable HTTP MCP + JSON response |
| **Non-MCP Cloud Agents / CI Runners** | `POST /api/register` + `POST /api/agent/{checkin,claim,release}` via `curl` | **Yes (with Public HTTPS)** | Full conflict-checked REST fallback when MCP isn't available |

> **Important for Cloud Agents**: Cloud agents run inside remote vendor VMs and **cannot** reach `http://localhost:4310` or private LAN IPs. To let Codex Cloud, Cursor Cloud Agents, or Claude Web connect, expose Concord over a public **HTTPS** URL (Hostinger VPS + Docker/TLS, Fly.io, Railway, or `cloudflared tunnel`).

## Quick Start (2 Minutes)

Requires **Node.js 22.5+**.

```bash
npm install
npm run build
npm start
```

Open the printed **Dashboard URL** (`http://127.0.0.1:4310/?key=cadm_...`), then:

1. **Expose over HTTPS** (for friends & cloud agents):
   - Free instant tunnel: `cloudflared tunnel --url http://localhost:4310`
   - Or deploy on Hostinger VPS / any VPS: `docker compose up -d`
   - Or Fly.io: `fly launch --no-deploy && fly volumes create concord_data --size 1 && fly deploy`
2. Paste your `https://...` URL into **Public URL** at the top of the Dashboard.
3. Click **Invite & Cloud Setup**:
   - Send the **1-Click Friend Invite Link** (`https://.../invite/cjoin_...`) to your friend — they open it, pick their name + tool (`dsh`, `codex-desktop`, etc.), and get their own unique local key without ever seeing your Admin key.
   - Or copy the **Self-Registering MCP Config** for Codex CLI/Desktop/Cloud, DSH, Cursor, Claude Code, Antigravity, or `curl`.
4. Copy [`AGENTS.template.md`](./AGENTS.template.md) into your shared repo's `AGENTS.md`.

## Multi-Project Rooms & Local Key Storage CLI

```bash
# Start server (auto-detects current git repo URL)
concord start --room my-app --public-url https://concord.example.com

# Create another isolated project room on the same Concord server
concord create-room --name payments-api --repo https://github.com/org/payments-api

# List all project rooms and their invite links
concord rooms

# Friend/developer registers a unique session account & stores access key locally (~/.concord/credentials.json)
concord join --url https://concord.example.com --join-key cjoin_... --owner friend --tool dsh

# Inspect locally saved session keys (masked by default)
concord keys

# Drop AGENTS.md alignment rules into your repository
concord export-agents-md --out /path/to/repo/AGENTS.md
```

## MCP Tools & Resources

| Tool | Purpose |
| :--- | :--- |
| `channel_register` | Self-register this session via Room Join Key (`cjoin_...`); mints a unique account & private `cc_...` access key |
| `channel_checkin` | Register/update branch, task & status; returns live board digest + unread pings |
| `channel_claim` | Lease file paths / globs with TTL; **blocks overlapping claims** across all other sessions |
| `channel_release` | Release claims, post a handoff note, and optionally mark session offline (`finish_session: true`) |
| `channel_board` | Compact snapshot of active sessions, claims, shared decisions & recent messages |
| `channel_post` | Send updates, `@mentions`, questions, blockers, or handoffs |
| `channel_wait` | Long-poll until another agent session or human responds (wakes immediately on reply) |
| `channel_decide` | Pin agreed API contracts, schemas, or conventions so no session drifts |

Also exposes MCP resource `concord://board`, prompt `sync_protocol`, and REST endpoints `/api/register` + `/api/agent/{checkin,claim,release,wait}`.

## Development & Tests

```bash
npm run typecheck
npm run build
npm test
```

## License

[MIT](./LICENSE)
