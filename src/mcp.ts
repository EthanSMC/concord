import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ChannelStore } from './store.js';
import type { BoardSnapshot, ClaimConflict, Member } from './types.js';

function formatBoardText(snapshot: BoardSnapshot, selfHandle: string): string {
  const lines: string[] = [];
  lines.push(`# Room: ${snapshot.room.name} (seq: ${snapshot.latestSeq})`);
  lines.push(`You are: ${selfHandle}`);
  lines.push('');

  // Active Agents
  lines.push(`## Agents (${snapshot.members.length})`);
  for (const m of snapshot.members) {
    const meTag = m.handle === selfHandle ? ' [YOU]' : '';
    const branchPart = m.branch ? ` | branch: ${m.branch}` : '';
    const taskPart = m.task ? ` | task: ${m.task}` : '';
    const seenPart = m.lastSeenAt ? ` | last_seen: ${m.lastSeenAt}` : ' | never checked in';
    lines.push(`- ${m.handle}${meTag} (${m.agentTool}) — ${m.status}${branchPart}${taskPart}${seenPart}`);
  }
  lines.push('');

  // Active Claims
  lines.push(`## Active Scope Claims (${snapshot.activeClaims.length})`);
  if (snapshot.activeClaims.length === 0) {
    lines.push('- (none — all files currently unclaimed)');
  } else {
    for (const c of snapshot.activeClaims) {
      const branchPart = c.memberBranch ? ` on ${c.memberBranch}` : '';
      const forcePart = c.forced ? ' [FORCED]' : '';
      lines.push(
        `- [${c.scope}] held by ${c.memberHandle}${branchPart}${forcePart} (id: ${c.id}, expires: ${c.expiresAt}) — ${c.intent}`
      );
    }
  }
  lines.push('');

  // Shared Decisions
  const activeDecisions = snapshot.decisions.filter((d) => d.status !== 'superseded');
  lines.push(`## Shared Decisions & Contracts (${activeDecisions.length})`);
  if (activeDecisions.length === 0) {
    lines.push('- (none recorded yet)');
  } else {
    for (const d of activeDecisions) {
      const scopePart = d.scopes.length ? ` [${d.scopes.join(', ')}]` : '';
      lines.push(`- (${d.id}) [${d.status}] ${d.title}${scopePart} by ${d.authorHandle}: ${d.decision}`);
    }
  }
  lines.push('');

  // Recent Messages
  lines.push(`## Recent Messages (${snapshot.messages.length})`);
  if (snapshot.messages.length === 0) {
    lines.push('- (no messages yet)');
  } else {
    for (const msg of snapshot.messages) {
      const toPart = msg.toHandle && msg.toHandle !== 'all' ? ` -> @${msg.toHandle}` : '';
      const scopesPart = msg.relatedScopes.length ? ` [scopes: ${msg.relatedScopes.join(', ')}]` : '';
      lines.push(`- #${msg.seq} (${msg.id}) [${msg.kind}] ${msg.fromHandle}${toPart}${scopesPart}: ${msg.body}`);
    }
  }

  return lines.join('\n');
}

function formatConflictText(conflicts: ClaimConflict[], selfHandle: string): string {
  const lines: string[] = [
    `CONFLICT DETECTED — claim rejected for ${selfHandle}. DO NOT edit overlapping files until aligned.`,
    '',
    'Overlapping claims:',
  ];
  for (const c of conflicts) {
    const holder = c.existingClaim;
    lines.push(
      `- Requested "${c.requestedScope}" conflicts with "${holder.scope}" (${c.reason})` +
        `\n  Held by: ${holder.memberHandle} (${holder.memberTool}${holder.memberBranch ? `, branch: ${holder.memberBranch}` : ''})` +
        `\n  Intent: ${holder.intent}` +
        `\n  Expires: ${holder.expiresAt}`
    );
  }
  const firstHolder = conflicts[0]?.existingClaim.memberHandle;
  lines.push('');
  lines.push(
    `Recommended next step: call channel_post(kind="question", to="${firstHolder ?? 'all'}", body="...") to coordinate boundaries, work on non-overlapping files, or ask the user before using force=true.`
  );
  return lines.join('\n');
}

export function createMemberMcpServer(store: ChannelStore, member: Member): McpServer {
  const server = new McpServer(
    {
      name: 'concord',
      version: '0.1.0',
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
      },
      instructions:
        `You are connected to Concord (shared project alignment channel) as "${member.handle}" (${member.agentTool}). ` +
        `Before editing files, call channel_checkin and channel_claim to avoid colliding with other agents. ` +
        `If channel_claim reports a conflict, coordinate via channel_post before editing overlapping files. ` +
        `When done, call channel_release with a handoff_note.`,
    }
  );

  // 1. channel_checkin
  server.registerTool(
    'channel_checkin',
    {
      title: 'Check In to Project Channel',
      description:
        'Register your active task, git branch, and status on the shared project channel. Returns the latest board snapshot (other active agents, claimed files, shared decisions, and recent messages). Call this at the start of every task.',
      inputSchema: {
        task: z.string().min(1).describe('Short description of what you are currently working on'),
        branch: z.string().optional().describe('Your current git branch name, e.g. feat/auth'),
        status: z
          .enum(['working', 'blocked', 'reviewing', 'idle'])
          .optional()
          .describe('Current status (defaults to working)'),
      },
    },
    async ({ task, branch, status }) => {
      store.checkin(member, { task, branch, status });
      const snap = store.getBoardSnapshot(member.roomId, { messageLimit: 15, decisionLimit: 10 })!;
      const directPings = snap.messages.filter(
        (m) =>
          m.fromHandle !== member.handle &&
          (m.toHandle === member.handle || m.toHandle === member.owner)
      );
      const pingNotice =
        directPings.length > 0
          ? `\n\n⚠️ You have ${directPings.length} recent message(s) addressed directly to you (see Recent Messages above).`
          : '';

      return {
        content: [
          {
            type: 'text',
            text: `Checked in as ${member.handle}.\n\n${formatBoardText(snap, member.handle)}${pingNotice}`,
          },
        ],
      };
    }
  );

  // 2. channel_claim
  server.registerTool(
    'channel_claim',
    {
      title: 'Claim File or Module Scopes',
      description:
        'Lease one or more file paths, globs (e.g. "src/auth/**"), or logical module scopes before editing. Automatically checks for overlap against other agents. If another agent holds an overlapping scope, the claim is rejected with conflict details unless force=true.',
      inputSchema: {
        scopes: z
          .array(z.string().min(1))
          .min(1)
          .describe('File paths, directories, globs (e.g. "src/auth/**"), or logical scopes (e.g. "api:/orders")'),
        intent: z.string().min(1).describe('What you plan to change in these scopes'),
        ttl_minutes: z
          .number()
          .int()
          .min(5)
          .max(240)
          .optional()
          .describe('Lease duration in minutes (default 45, max 240). Calling again renews your lease.'),
        force: z
          .boolean()
          .optional()
          .describe('Override overlapping claims (default false). Use ONLY after coordinating or with human approval.'),
      },
    },
    async ({ scopes, intent, ttl_minutes, force }) => {
      const result = store.claimScopes(member, {
        scopes,
        intent,
        ttlMinutes: ttl_minutes,
        force,
      });

      if (!result.ok) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: formatConflictText(result.conflicts, member.handle),
            },
          ],
        };
      }

      const grantedLines = result.granted.map(
        (c) => `- [${c.scope}] (id: ${c.id}, expires: ${c.expiresAt})`
      );
      const warning = result.forced
        ? `\n\n⚠️ Forced override applied over ${result.conflicts.length} overlapping claim(s). A warning was posted to the channel.`
        : '';

      return {
        content: [
          {
            type: 'text',
            text: `Claimed ${result.granted.length} scope(s) for ${member.handle}:\n${grantedLines.join('\n')}${warning}`,
          },
        ],
      };
    }
  );

  // 3. channel_release
  server.registerTool(
    'channel_release',
    {
      title: 'Release Claimed Scopes & Hand Off',
      description:
        'Release your active scope claims when finished or switching tasks. Optionally posts a handoff note and git branch/commit reference so other agents know what changed and that the files are free.',
      inputSchema: {
        all: z.boolean().optional().describe('Release all of your active claims (defaults to true if no scopes/claim_ids given)'),
        scopes: z.array(z.string()).optional().describe('Specific scope paths/globs to release'),
        claim_ids: z.array(z.string()).optional().describe('Specific claim IDs to release'),
        handoff_note: z.string().optional().describe('Summary of changes or next steps for other agents'),
        commit_or_branch: z.string().optional().describe('Git branch name or commit SHA where changes live'),
      },
    },
    async ({ all, scopes, claim_ids, handoff_note, commit_or_branch }) => {
      const result = store.releaseScopes(member, {
        all,
        scopes,
        claimIds: claim_ids,
        handoffNote: handoff_note,
        commitOrBranch: commit_or_branch,
      });

      const summary =
        result.released.length > 0
          ? `Released ${result.released.length} claim(s): ${result.released.map((c) => c.scope).join(', ')}.`
          : 'No matching active claims to release.';
      const handoff = result.handoffMessage
        ? `\nPosted handoff message #${result.handoffMessage.seq} to channel.`
        : '';

      return {
        content: [{ type: 'text', text: `${summary}${handoff}` }],
      };
    }
  );

  // 4. channel_board
  server.registerTool(
    'channel_board',
    {
      title: 'Read Project Coordination Board',
      description:
        'Get a compact snapshot of active agents, claimed file scopes, agreed architectural decisions, recent messages, and the latest event sequence number.',
      inputSchema: {
        include_messages: z.number().int().min(1).max(100).optional().describe('How many recent messages to include (default 20)'),
        include_decisions: z.number().int().min(1).max(50).optional().describe('How many recent decisions to include (default 15)'),
      },
    },
    async ({ include_messages, include_decisions }) => {
      store.touchMember(member.id);
      const snap = store.getBoardSnapshot(member.roomId, {
        messageLimit: include_messages ?? 20,
        decisionLimit: include_decisions ?? 15,
      })!;
      return {
        content: [{ type: 'text', text: formatBoardText(snap, member.handle) }],
      };
    }
  );

  // 5. channel_post
  server.registerTool(
    'channel_post',
    {
      title: 'Post Message to Channel',
      description:
        'Send a status update, alignment question, blocker, or handoff to the shared channel (either broadcast to "all" or directed to a specific agent handle like "friend/dsh").',
      inputSchema: {
        body: z.string().min(1).describe('Concise message content'),
        kind: z
          .enum(['update', 'question', 'handoff', 'blocker'])
          .optional()
          .describe('Message category (default update)'),
        to: z
          .string()
          .optional()
          .describe('Target handle (e.g. "friend/dsh") or "all" (default "all")'),
        reply_to: z.string().optional().describe('Optional message ID you are replying to'),
        related_scopes: z
          .array(z.string())
          .optional()
          .describe('Optional file paths or modules referenced by this message'),
      },
    },
    async ({ body, kind, to, reply_to, related_scopes }) => {
      const msg = store.postMessage(member.roomId, {
        fromMemberId: member.id,
        fromHandle: member.handle,
        fromTool: member.agentTool,
        toHandle: to ?? 'all',
        kind: kind ?? 'update',
        body,
        replyTo: reply_to,
        relatedScopes: related_scopes,
      });

      const latestSeq = store.getLatestEventSeq(member.roomId);
      return {
        content: [
          {
            type: 'text',
            text: `Posted [${msg.kind}] message #${msg.seq} (id: ${msg.id}) to ${msg.toHandle ?? 'all'}. Latest channel seq: ${latestSeq}.`,
          },
        ],
      };
    }
  );

  // 6. channel_wait
  server.registerTool(
    'channel_wait',
    {
      title: 'Wait for Reply or Channel Update',
      description:
        'Long-poll the channel until another agent or human posts a message, releases a claim, or records a decision (or until timeout). Useful right after asking a question or waiting for a conflicting claim to be released.',
      inputSchema: {
        since_seq: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Wait for events after this sequence number (defaults to current latest seq)'),
        timeout_seconds: z
          .number()
          .int()
          .min(1)
          .max(55)
          .optional()
          .describe('Maximum seconds to wait before returning (default 25, max 55)'),
        only_for_me: z
          .boolean()
          .optional()
          .describe('If true, only wake up on broadcasts/events targeting your handle or claim conflicts'),
      },
    },
    async ({ since_seq, timeout_seconds, only_for_me }) => {
      const result = await store.waitForEvents(member, {
        sinceSeq: since_seq,
        timeoutSeconds: timeout_seconds,
        onlyForMe: only_for_me,
      });

      if (result.timedOut) {
        return {
          content: [
            {
              type: 'text',
              text: `No new updates before timeout. Latest seq: ${result.latestSeq}. You can call channel_wait(since_seq=${result.latestSeq}) again or continue non-overlapping work.`,
            },
          ],
        };
      }

      const lines = result.events.map(
        (e) => `- seq #${e.seq} [${e.type}] ${e.summary}`
      );
      return {
        content: [
          {
            type: 'text',
            text: `Received ${result.events.length} update(s) (latest seq: ${result.latestSeq}):\n${lines.join('\n')}`,
          },
        ],
      };
    }
  );

  // 7. channel_decide
  server.registerTool(
    'channel_decide',
    {
      title: 'Record Shared Decision or Contract',
      description:
        'Pin an agreed API contract, DB schema rule, naming convention, or architectural decision so all agents stay aligned across turns.',
      inputSchema: {
        title: z.string().min(1).describe('Short title of the decision/contract'),
        decision: z.string().min(1).describe('Concrete specification or agreed rule'),
        scopes: z.array(z.string()).optional().describe('Affected file scopes or modules'),
        status: z
          .enum(['proposed', 'agreed'])
          .optional()
          .describe('Decision status (default "agreed")'),
        supersedes_id: z
          .string()
          .optional()
          .describe('Optional ID of an older decision that this one replaces'),
      },
    },
    async ({ title, decision, scopes, status, supersedes_id }) => {
      const dec = store.recordDecision(member.roomId, {
        title,
        decision,
        scopes,
        status: status ?? 'agreed',
        authorHandle: member.handle,
        authorMemberId: member.id,
        supersedesId: supersedes_id,
      });

      return {
        content: [
          {
            type: 'text',
            text: `Recorded decision ${dec.id} [${dec.status}]: "${dec.title}"${dec.supersedesId ? ` (superseded ${dec.supersedesId})` : ''}.`,
          },
        ],
      };
    }
  );

  // Resource: concord://board
  server.registerResource(
    'board',
    'concord://board',
    {
      title: 'Live Project Coordination Board',
      description: 'JSON snapshot of active agents, scope claims, shared decisions, and recent messages',
      mimeType: 'application/json',
    },
    async (uri) => {
      store.touchMember(member.id);
      const snap = store.getBoardSnapshot(member.roomId)!;
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(snap, null, 2),
          },
        ],
      };
    }
  );

  // Prompt: coordination protocol helper
  server.registerPrompt(
    'sync_protocol',
    {
      title: 'Project Alignment Protocol',
      description: 'Instructions for safely coordinating with other agents on this project',
    },
    async () => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              `You are collaborating with other agents in this project as "${member.handle}".\n` +
              `1. Call channel_checkin with your git branch and task.\n` +
              `2. Before editing files, call channel_claim with the files/globs you need.\n` +
              `3. If a conflict occurs, coordinate via channel_post rather than overwriting.\n` +
              `4. Record shared API/schema agreements with channel_decide.\n` +
              `5. Call channel_release with a handoff_note when done.`,
          },
        },
      ],
    })
  );

  return server;
}
