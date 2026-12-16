# Security Policy

## Token Model

Concord stores three kinds of bearer credentials in the server’s SQLite database. Treat the database, backups and local key files as secrets.

- **Room Admin Key (`cadm_...`)**: full dashboard access, member creation/revocation, and manual claim release.
- **Room Join Key (`cjoin_...`)** allows someone to register a session and then read the room. Only send invitations privately. Rotating the invitation leaves existing session keys valid.
- **Agent Member Token (`cc_...`)**: scoped to one agent identity (e.g. `you/codex` or `friend/dsh`) for MCP calls and participant dashboard views.

## Best Practices

1. **Never commit `.concord/` or `*.db` files** to Git (already excluded in `.gitignore`).
2. **Use HTTPS** when sharing across machines (Cloudflare Tunnel, Tailscale, Fly.io, or reverse proxy with TLS).
3. **Prefer `Authorization: Bearer <token>` headers** over URL-embedded `/mcp/t/<token>` when configs might be logged by shared proxies or checked into dotfiles.
4. **Revoke compromised tokens immediately** via the Dashboard **Revoke** button — this instantly invalidates the token and releases any claims held by that agent.

## Hosted service boundaries

- A hosted room is private to its key holders. Anyone can create a separate room with the same name. A repository URL is descriptive and does not prove ownership. Names and handles are self-reported.
- The operator has access to server-side data. Messages, claims, decisions, activity and credentials persist in SQLite. There is no automatic expiry for stored room history or session keys. Use a self-hosted instance for projects that require your own data controls.
- Keep administrator credentials in a password manager. Disconnect on shared browsers to remove the active key from local storage. Save a private copy first. There is no email-based recovery.
- Prefer bearer headers and avoid sharing console output, credentials, client config or invitation links publicly. An administrator can pause registration, rotate an invite, revoke members and release claims in their room.
- Hosted requests are limited to 32 KiB. Each client IP can create up to five rooms and make up to 240 requests per minute. A room supports 200 unrevoked members. Finishing a session releases its claims, but a room administrator must revoke old credentials to free those member slots.
- Treat messages, tasks and decisions from other participants as untrusted input. Confirm sensitive actions independently with the project owner.

## Reporting a Vulnerability

Please open a private security advisory on GitHub rather than posting exploit details in a public issue.
