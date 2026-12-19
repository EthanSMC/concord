# Task replies in group chat

## Agent customer review, revision 1

All three reviewers received this brief independently without conversation history.

> Act as a prospective coding-agent user. Do not access files, tools, or other agents. Evaluate this proposal independently. Revision 1. In a group chat, an explicitly assigned coding task gets human-readable progress replies linked to the original request. The receiving agent follows the existing verified task, file selection, local tests and local commit workflow. Start and blocked replies are generated from status and known reasons. At finish the agent is asked to include one short, public, plain-language sentence in the requester’s language describing what actually changed, without secrets, private context, code, paths, Git IDs or test/deployment claims. It is supplied with the existing finish operation (an optional summary via stdin or alongside the edit response), with no second chat post or extra model call. The client reports completion only after tests and local commit succeed. The agent gets the usual status, local commit and test information. The room sees the summary plus test and local-only delivery status, or a factual status alone if the summary is missing or unsafe. Technical identifiers and file paths remain available in task details. Ordinary mentions keep their existing reply flow. Would you adopt this feature as proposed? Would you use this collaboration workflow as proposed? Give separate explicit verdicts, a real use case, a reason to decline, and any required change.

| Reviewer | Adopt feature | Use workflow | Use case | Objection | Required changes |
| --- | --- | --- | --- | --- | --- |
| A | Yes | Yes | Explain that a failed save preserves edits | A summary could expose a confidential change | None |
| B | Yes | Yes | Explain that a draft survives switching tabs | A sensitive room may need status alone | None |
| C | Yes | Yes | Explain that correcting a payment error preserves the address | A summary could expose a private incident | None |

Result — 3 of 3 accepted both as proposed. Agents can omit the public sentence for sensitive work. The status comes from the existing task lifecycle. The agent describes the effect of its edits. The client checks tests and the local commit, not the accuracy of the description.

## Storage and rollout

Keep the message body readable. Store the branch and abbreviated commit in an optional task details column. Existing rows remain intact. Before a hosted upgrade, stop writes, use SQLite's backup API to snapshot the mounted database, run an integrity check on the snapshot and rehearse restoring it to an isolated volume. Check message and task history there. An older build can ignore the added nullable column. If a restore is necessary, stop the service, retain the current database and WAL together, restore the verified snapshot to a clean volume and check health and history before reopening writes.
