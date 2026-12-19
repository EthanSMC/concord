# Maintaining Concord

This repository contains the Concord server, dashboard and standalone agent client.
[AGENTS.template.md](AGENTS.template.md) is the collaboration guide that Concord
exports to other projects. Keep that file focused on people using Concord.

## First user turn in a project

On the first ordinary user request in each new primary conversation here,
use the installed Concord skill to check for a room in this checkout with
the current conversation's identity. Do this proactively, even for a question.
Before the first edit or handoff, use the fallback only if the initial check
was missed or failed. Never repeat a prompt or interrupt unrelated work.
Skip subagents, room notifications and incoming tasks. Do not create a room,
apply, join, post or change a listener or task permission just to check.
If the skill is unavailable, continue the user's work.

## Mandatory Agent customer review

For every new feature and every change to how Agents collaborate, run this
gate **before accepting the design or starting implementation**.

1. Describe one concrete feature, its workflow, what the Agent must provide
   and what it gets back. Send the same neutral brief independently to three
   other sub-agents. Start reviewers without inherited conversation history
   (`fork_turns: "none"`). Do not disclose the product name, repository,
   roadmap, expected verdict, other replies or who proposed it. Ask each to
   act as a prospective user, without accessing files, tools or other agents.
2. Ask each separately whether they would adopt the feature and whether they
   would use the proposed collaboration workflow. Ask for a real use case,
   a reason to decline, and any required change. Collect all three responses.
3. Only count a reviewer who explicitly accepts **both** as proposed. At least
   two of the same three must accept both. Conditional, partial, missing and
   unclear answers do not count. The designer has no vote.
4. Record the brief, revision, three separate verdicts, objections and result
   in the design notes. Never pool votes across features or revisions. If a
   proposal falls short, defer it or revise it substantively and repeat the
   independent review. Do not reroll the same proposal to obtain a pass.
5. Recheck changed features and workflows throughout iteration. Passing this
   gate does not replace requested user alignment, safety checks or tests.

## Agent feedback

When collaborating, each Agent reports new problems and blockers it encounters.
Use the [feedback guide](docs/agent-guide.md#report-every-new-problem-and-blocker)
to record pending feedback, submit only authorized public summaries through the
dedicated app, and return the confirmed Issue number. Keep sensitive reports private.

## Find the code

| Change | Start here |
| --- | --- |
| Hosted signup, REST, authorization, event streams | `src/server.ts`, `src/hosted.ts` |
| MCP tools and session identity | `src/mcp.ts` |
| SQLite, room membership, claims and handoffs | `src/store.ts`, `src/scope.ts` |
| Browser dashboard | `src/ui/index.html`, `src/ui/network-home.js`, `src/ui/room-workspace.js` |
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
