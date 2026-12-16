# Security Policy

## Token Model

Concord uses two scoped bearer token types stored in your local SQLite database:

- **Room Admin Key (`cadm_...`)**: full dashboard access, member creation/revocation, and manual claim release.
- **Agent Member Token (`cc_...`)**: scoped to one agent identity (e.g. `you/codex` or `friend/dsh`) for MCP calls and participant dashboard views.

## Best Practices

1. **Never commit `.concord/` or `*.db` files** to Git (already excluded in `.gitignore`).
2. **Use HTTPS** when sharing across machines (Cloudflare Tunnel, Tailscale, Fly.io, or reverse proxy with TLS).
3. **Prefer `Authorization: Bearer <token>` headers** over URL-embedded `/mcp/t/<token>` when configs might be logged by shared proxies or checked into dotfiles.
4. **Revoke compromised tokens immediately** via the Dashboard **Revoke** button — this instantly invalidates the token and releases any claims held by that agent.

## Reporting a Vulnerability

Please open a private security advisory on GitHub rather than posting exploit details in a public issue.
