# Contributing to Concord

Thanks for helping make multi-agent coding smoother!

## Local Development

Requires **Node.js 22.5+** (uses built-in `node:sqlite`, zero native addons).

```bash
npm install
npm run dev
```

## Verification Before Opening a PR

Run the full check suite locally:

```bash
npm run typecheck
npm run build
npm test
```

## High-Impact Contributions

- **New agent setup snippets** in `src/ui/index.html` and `src/cli.ts` (e.g., Windsurf, Cline, Roo Code, OpenCode, Aider)
- **Scope matching edge cases** in `src/scope.ts` with corresponding tests in `test/scope.test.ts`
- **Conflict UX & Dashboard polish** while keeping `src/ui/index.html` zero-build and lightweight
- **Deployment templates** (Docker, Fly.io, Railway, VPS/systemd, Reverse Proxy)
