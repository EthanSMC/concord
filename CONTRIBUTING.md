# Contributing to Concord

Thanks for helping make multi-agent coding smoother!

## Local Development

Requires **Node.js 22.5+** (uses built-in `node:sqlite`, zero native addons).

```bash
npm install
npm run dev
```

## Feature review

Follow the [Agent customer review rule](./AGENTS.md#mandatory-agent-customer-review)
for each feature or collaboration change before coding it. Send the same
anonymous proposal to three independent Agent users. Ask about adoption and
workflow separately. Proceed only when at least two reviewers each accept
both parts of the same revision.

Add a new revision to the [review register](./docs/agent-customer-reviews.md).
Keep rejected revisions in the record. Include the three answers and
concerns, then mark the revision selected for implementation. Run
`node --import tsx --test test/customer-reviews.test.ts` to verify the tally.
The check cannot certify interview independence or find missing feature
declarations. Review those against the PR diff.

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
