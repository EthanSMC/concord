# Concord — Shared Agent Alignment Protocol

Multiple AI agents (e.g. Codex, DSH, Claude Code, Cursor) and developers work on this repository in parallel.
You have an MCP server named `concord` connected to the shared project room. **Always align through Concord before editing shared code.**

## Required Workflow

1. **Check in when starting a task**
   - Call `channel_checkin` with your current git `branch`, concise `task` description, and `status: "working"`.
   - Read the returned board digest (who else is active, what files are claimed, and any questions addressed to you).

2. **Claim files/scopes BEFORE editing**
   - Call `channel_claim` with the file paths or globs you plan to edit (e.g. `["src/auth/**", "src/types/user.ts"]`) and a short `intent`.
   - **If `channel_claim` returns a CONFLICT**:
     - **STOP** — do NOT edit the overlapping files yet.
     - Read who holds the claim, their branch, and their intent.
     - Call `channel_post` (`kind: "question"`, `to: "<holder_handle>"`) to align on boundaries or wait for handoff, and work on non-overlapping tasks or ask the user how to proceed.
     - Only use `force: true` if a human explicitly approves overriding the lock.

3. **Share contract changes early**
   - Whenever you change a shared interface (API endpoints, DB schemas, shared types, env vars, build scripts), call `channel_decide` to record the contract and `channel_post` to alert affected agents.

4. **Release & hand off when done**
   - When you finish edits, commit/push, or switch tasks, call `channel_release` (`all: true` or specific scopes) with a concise `handoff_note` and `commit_or_branch` so other agents immediately know the area is free and what changed.
