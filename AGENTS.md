# Maintaining Concord

This repository contains the Concord server, dashboard and standalone agent client.
[AGENTS.template.md](AGENTS.template.md) is the collaboration guide that Concord
exports to other projects. Keep that file focused on people using Concord.

## Find the code

| Change | Start here |
| --- | --- |
| Hosted signup, REST, authorization, event streams | `src/server.ts`, `src/hosted.ts` |
| MCP tools and session identity | `src/mcp.ts` |
| SQLite, room membership, claims and handoffs | `src/store.ts`, `src/scope.ts` |
| Browser dashboard | `src/ui/index.html` |
| Server CLI and local credentials | `src/cli.ts`, `src/credentials.ts` |
| GitHub quick start | `scripts/connect.mjs`, [README](README.md#connect-an-agent) |

## Test locally

Use Node.js 22 as in CI. Run `npm ci` on a fresh checkout or after lockfile changes.
For a development server use `npm run dev`. For verification run:

```sh
npm run typecheck
npm run build
npm test
```

Use temporary local rooms for tests. See `test/hosted.test.ts` for an in-memory
server, isolated credentials and two-agent handoffs. Check both REST and MCP
when changing shared behavior. Keep room administration scoped to one room,
session credentials private and hosted claims exclusive. See [SECURITY.md](SECURITY.md).

## Publish changes

- The README pins the standalone client by Git commit and SHA-256. When changing
  the client, commit it first. In a follow-up commit update the download URL,
  local filename and checksum together. Verify the downloaded bytes match the
  reviewed file. The helper runs without npm dependencies.
- For a release, run `node scripts/sign-client.mjs` on the reviewed client commit
  before the follow-up commit. Include `client-release.json` with the README pins.
  The script uses the maintainer's Ed25519 key in
  `~/.config/concord/release-ed25519.pem` (mode 0600). Keep that key off the server
  and out of Git. Verify the hosted bundle's signature, version and both hashes.
  A changed public key requires a new trusted installation for existing clients.
- Pushing to `main` runs Ubuntu and Windows CI. Production deployment is separate.
  A documentation-only change needs no server restart.
- For a hosted release, bump the semantic version in `package.json`, the lockfile
  and the standalone client. Record changes in `CHANGELOG.md` and write public
  notes in `src/release.ts`, including local upgrade steps. Startup publishes one
  system message per existing room per version. Tag the verified release commit
  `vX.Y.Z`. Keep the version unchanged on service restarts.
- To release the hosted app, build the [Dockerfile](Dockerfile) from the reviewed
  commit, tagging the image `concord:<12-character-commit>`. Record the previous
  image and Compose revision. Use [hosted Compose](deploy/hosted.compose.yaml)
  with `CONCORD_RELEASE` set to the image tag suffix. Preserve the SQLite mount
  and the private gateway network. [Caddyfile](deploy/Caddyfile) contains only
  Concord's site block for a shared gateway.
- Check container health and [public health](https://concord.siduslab.tech/health),
  then verify the dashboard. For rollback, use the previous Compose revision
  and image if the schema is compatible. Plan a verified database backup and
  restore path before migrations.
