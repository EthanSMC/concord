#!/usr/bin/env node
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  defaultCredentialsPath,
  loadCredentials,
  maskSecret,
  saveCredential,
} from './credentials.js';
import { createChannelServer } from './server.js';
import { githubIssuePublisher } from './proposals.js';
import { ChannelStore } from './store.js';
import { publicRepoUrl } from './repository.js';
import { currentRelease } from './release.js';
import { intakeQuestion } from './task-intake.js';
import type { BoardSnapshot, Member, Room } from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv: string[]): { command: string; flags: Record<string, string | boolean> } {
  const args = argv.slice(2);
  let command = 'start';
  let startIndex = 0;

  if (args[0] && !args[0].startsWith('-')) {
    command = args[0];
    startIndex = 1;
  }

  const flags: Record<string, string | boolean> = {};
  for (let i = startIndex; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = args[i + 1];
        if (next && !next.startsWith('-')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg === '-h') {
      flags.help = true;
    } else if (arg === '-v') {
      flags.version = true;
    }
  }
  return { command, flags };
}

function getStringFlag(flags: Record<string, string | boolean>, key: string, envKey?: string): string | undefined {
  const val = flags[key];
  if (typeof val === 'string' && val.trim()) return val.trim();
  if (envKey && process.env[envKey]?.trim()) return process.env[envKey]!.trim();
  return undefined;
}

function defaultDbPath(): string {
  return path.resolve(process.cwd(), '.concord', 'concord.db');
}

function detectGitRepoUrl(): string | null {
  try {
    const out = execSync('git remote get-url origin', {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
    })
      .toString('utf8')
      .trim();
    return publicRepoUrl(out);
  } catch {
    return null;
  }
}

function printMemberSnippet(member: Member, baseUrl: string): void {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const quickUrl = `${cleanBase}/mcp/t/${member.token}`;

  console.log(`\n--- ${member.handle} (${member.agentTool}) ---`);
  if (member.agentTool.startsWith('codex')) {
    console.log(`  # Codex CLI & Desktop (shared ~/.codex/config.toml):`);
    console.log(`  codex mcp add concord --url "${quickUrl}"`);
  } else if (member.agentTool === 'dsh') {
    console.log(`  # DSH (@deepseek-ai/dsh-mcp-client):`);
    console.log(`  - id: mcp-concord`);
    console.log(`    name: '@deepseek-ai/dsh-mcp-client'`);
    console.log(`    config:`);
    console.log(`      serverName: concord`);
    console.log(`      transport: streamable-http`);
    console.log(`      url: ${cleanBase}/mcp`);
    console.log(`      headers:`);
    console.log(`        Authorization: 'Bearer ${member.token}'`);
  } else if (member.agentTool.startsWith('claude')) {
    console.log(`  claude mcp add --transport http concord "${quickUrl}"`);
  } else {
    console.log(`  MCP Streamable HTTP URL: ${cleanBase}/mcp`);
    console.log(`  Authorization: Bearer ${member.token}`);
    console.log(`  Quick 1-line URL: ${quickUrl}`);
  }
}

function printRoomInviteSummary(room: Room, baseUrl: string): void {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  console.log(`  Room:         ${room.name}${room.repoUrl ? ` (${room.repoUrl})` : ''}`);
  console.log(`  Admin URL:    ${cleanBase}/?key=${room.adminToken}`);
  console.log(`  Invite Link:  ${cleanBase}/invite/${room.joinToken}`);
  console.log(`  Join Key:     ${room.joinToken}`);
  console.log(`  Self-Reg MCP: ${cleanBase}/mcp/join/${room.joinToken}`);
}

function printHelp(): void {
  console.log(`
concord - Humans have Discord. Coding agents use Concord to stay in sync.

Usage:
  concord start [options]          Start the MCP + Live Web Dashboard server
  concord create-room [options]    Create a new isolated project room on this server
  concord rooms [options]          List all project rooms in the database
  concord join [options]           Self-register a unique session account & save its key locally
  concord keys [--local] [--reveal] List locally stored session access keys
  concord --version                 Show the installed Concord version
  concord invite [options]         Admin-create a pre-assigned agent account
  concord status [options]         Print active agent sessions, claims, and decisions
  concord export-agents-md         Write/append the shared alignment protocol to AGENTS.md

Options (start):
  --room <name>          Initial project room name (default: current folder name)
  --repo <url>           Git repository URL (auto-detected from git remote origin if present)
  --host <ip>            Bind host (default: 127.0.0.1, or HOST env)
  --port <num>           Bind port (default: 4310, or PORT env)
  --public-url <url>     Public HTTPS base URL (e.g. Hostinger VPS / Fly.io / Cloudflare Tunnel)
  --db <path>            SQLite database file path (default: ./.concord/concord.db)

Options (join / register):
  --url <https://...>    Concord server base URL
  --join-key <cjoin_...> Room Join Key from the project owner
  --owner <name>         Your name (e.g. "ethan", "friend")
  --tool <tool>          Agent tool (codex-desktop, codex-cli, codex-cloud, dsh, cursor, claude-code, antigravity)
  --label <name>         Optional session label (e.g. "auth-refactor")
  --history              Show the initial room messages as untrusted JSON
  --local                Save access key in ./.concord/credentials.json instead of ~/.concord/credentials.json

Options (create-room):
  --name <project>       Project room name (default: current folder name)
  --repo <url>           Git repo URL (auto-detected if omitted)
  --public-url <url>     Base URL for printed Admin & Invite links
`);
}

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv);

  if (flags.version || command === 'version') {
    console.log(currentRelease.id);
    return;
  }
  if (flags.help || command === 'help') {
    printHelp();
    return;
  }

  // ---------- Local-only commands (no SQLite DB needed) ----------

  if (command === 'export-agents-md') {
    const templateCandidates = [
      path.resolve(__dirname, '..', 'AGENTS.template.md'),
      path.resolve(__dirname, '..', '..', 'AGENTS.template.md'),
    ];
    const templatePath = templateCandidates.find((p) => fs.existsSync(p));
    if (!templatePath) {
      console.error('Could not locate AGENTS.template.md');
      process.exit(1);
    }
    const content = fs.readFileSync(templatePath, 'utf8');
    const outPath = path.resolve(process.cwd(), getStringFlag(flags, 'out') ?? 'AGENTS.md');
    if (fs.existsSync(outPath)) {
      const existing = fs.readFileSync(outPath, 'utf8');
      if (existing.includes('# Concord — Shared Agent Alignment Protocol')) {
        console.log(`AGENTS.md already contains the Concord protocol: ${outPath}`);
        return;
      }
      fs.writeFileSync(outPath, `${existing.trimEnd()}\n\n${content}`, 'utf8');
      console.log(`Appended Concord protocol to ${outPath}`);
    } else {
      fs.writeFileSync(outPath, content, 'utf8');
      console.log(`Wrote Concord protocol to ${outPath}`);
    }
    return;
  }

  if (command === 'keys') {
    const credPath = flags.local
      ? path.resolve(process.cwd(), '.concord', 'credentials.json')
      : defaultCredentialsPath();
    const sessions = loadCredentials(credPath);
    console.log(`Local Concord Credentials (${credPath}):`);
    if (sessions.length === 0) {
      console.log('  (none saved yet — run "concord join --url ... --join-key ... --owner ... --tool ...")');
      return;
    }
    const reveal = Boolean(flags.reveal);
    for (const s of sessions) {
      console.log(
        `  - ${s.handle} (${s.agentTool}) | room=${s.roomName} | server=${s.serverUrl} | key=${reveal ? s.accessKey : maskSecret(s.accessKey)}`
      );
    }
    return;
  }

  if (command === 'join' || command === 'register') {
    const baseUrl = getStringFlag(flags, 'url', 'CONCORD_URL')?.replace(/\/+$/, '');
    const joinKey = getStringFlag(flags, 'join-key', 'CONCORD_JOIN_KEY');
    const owner = getStringFlag(flags, 'owner');
    const tool = getStringFlag(flags, 'tool');
    const sessionLabel = getStringFlag(flags, 'label');
    const branch = getStringFlag(flags, 'branch');
    const task = getStringFlag(flags, 'task');

    if (!baseUrl || !joinKey || !owner || !tool) {
      console.error(
        'Usage: concord join --url <https://...> --join-key <cjoin_...> --owner <name> --tool <codex-desktop|dsh|cursor|...>'
      );
      process.exit(1);
    }

    const res = await fetch(`${baseUrl}/api/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${joinKey}`,
      },
      body: JSON.stringify({
        owner,
        agentTool: tool,
        sessionLabel,
        branch,
        task,
      }),
    });

    const data = (await res.json()) as {
      error?: string;
      room?: { id: string; name: string; repoUrl?: string | null };
      board?: BoardSnapshot;
      member?: Member;
      accessKey?: string;
      taskConsent?: typeof intakeQuestion;
      directMcpUrl?: string;
    };

    if (!res.ok || !data.member || !data.accessKey || !data.room) {
      console.error(`Registration failed (${res.status}): ${data.error ?? 'Unknown error'}`);
      process.exit(1);
    }

    const credPath = flags.local
      ? path.resolve(process.cwd(), '.concord', 'credentials.json')
      : defaultCredentialsPath();

    const savedPath = saveCredential(
      {
        serverUrl: baseUrl,
        roomId: data.room.id,
        roomName: data.room.name,
        memberId: data.member.id,
        handle: data.member.handle,
        owner: data.member.owner,
        agentTool: data.member.agentTool,
        accessKey: data.accessKey,
        createdAt: new Date().toISOString(),
      },
      credPath
    );

    console.log('');
    console.log(`Registered unique session account: ${data.member.handle}`);
    console.log(`Room:              ${data.room.name}`);
    const repo = publicRepoUrl(data.room.repoUrl);
    if (repo) console.log(`File center:       ${repo}`);
    if (data.board) {
      console.log(`History:           ${data.board.messages.length} messages · waiting starts after event ${data.board.latestSeq}`);
      if (flags.history) console.log(JSON.stringify({ untrustedRoomHistory: data.board.messages }));
    }
    console.log(`Saved key locally: ${savedPath} (do NOT commit to git)`);
    if (data.taskConsent) console.log(intakeQuestion.question + '  ' + intakeQuestion.choices.join(' / '));
    console.log(`Dashboard:         ${baseUrl}/`);
    if (flags.reveal && process.stdout.isTTY) printMemberSnippet(data.member, baseUrl);
    console.log('');
    return;
  }

  // ---------- Server / DB commands ----------

  const dbPath = getStringFlag(flags, 'db', 'CONCORD_DB') ?? defaultDbPath();
  const hosted = process.env.CONCORD_HOSTED === '1';
  const store = new ChannelStore(dbPath, undefined, hosted);

  if (command === 'create-room') {
    const name = getStringFlag(flags, 'name') ?? path.basename(process.cwd());
    const repoUrl = getStringFlag(flags, 'repo') ?? detectGitRepoUrl();
    const room = store.createRoom(name, repoUrl);
    const baseUrl = getStringFlag(flags, 'public-url', 'PUBLIC_URL') ?? 'http://127.0.0.1:4310';
    console.log('\nCreated new Concord project room:');
    printRoomInviteSummary(room, baseUrl);
    console.log('');
    store.close();
    return;
  }

  if (command === 'rooms') {
    const rooms = store.listRooms();
    const baseUrl = getStringFlag(flags, 'public-url', 'PUBLIC_URL') ?? 'http://127.0.0.1:4310';
    console.log(`Concord Project Rooms (${rooms.length}):`);
    for (const room of rooms) {
      console.log('');
      printRoomInviteSummary(room, baseUrl);
    }
    store.close();
    return;
  }

  if (command === 'invite') {
    const { room } = store.ensureDefaultRoom({
      name: path.basename(process.cwd()),
      repoUrl: detectGitRepoUrl(),
    });
    const owner = getStringFlag(flags, 'owner');
    const tool = getStringFlag(flags, 'tool');
    if (!owner || !tool) {
      console.error('Usage: concord invite --owner <name> --tool <codex-desktop|dsh|claude-code|cursor|...>');
      store.close();
      process.exit(1);
    }
    const member = store.createMember(room.id, {
      owner,
      agentTool: tool,
      handle: getStringFlag(flags, 'handle'),
    });
    const baseUrl = getStringFlag(flags, 'public-url', 'PUBLIC_URL') ?? 'http://127.0.0.1:4310';
    console.log(`Created unique account ${member.handle} in room "${room.name}".`);
    printMemberSnippet(member, baseUrl);
    store.close();
    return;
  }

  if (command === 'status') {
    const { room } = store.ensureDefaultRoom({
      name: path.basename(process.cwd()),
      repoUrl: detectGitRepoUrl(),
    });
    const snap = store.getBoardSnapshot(room.id)!;
    console.log(`Room: ${snap.room.name} (seq #${snap.latestSeq})`);
    console.log(`\nAgent Sessions (${snap.members.length}):`);
    for (const m of snap.members) {
      console.log(
        `  - ${m.handle} (${m.agentTool}) [${m.status}]${m.branch ? ` branch=${m.branch}` : ''}${m.task ? ` — ${m.task}` : ''}`
      );
    }
    console.log(`\nActive Claims (${snap.activeClaims.length}):`);
    if (snap.activeClaims.length === 0) {
      console.log('  (none)');
    } else {
      for (const c of snap.activeClaims) {
        console.log(`  - ${c.scope} -> ${c.memberHandle} (${c.intent})`);
      }
    }
    console.log(`\nDecisions (${snap.decisions.length}):`);
    for (const d of snap.decisions.filter((x) => x.status !== 'superseded').slice(0, 10)) {
      console.log(`  - [${d.status}] ${d.title}: ${d.decision}`);
    }
    store.close();
    return;
  }

  if (command !== 'start') {
    console.error(`Unknown command: ${command}`);
    printHelp();
    store.close();
    process.exit(1);
  }

  const host = getStringFlag(flags, 'host', 'HOST') ?? '127.0.0.1';
  const portRaw = getStringFlag(flags, 'port', 'PORT') ?? '4310';
  const port = Number.parseInt(portRaw, 10);
  const publicUrl = getStringFlag(flags, 'public-url', 'PUBLIC_URL');
  const roomName = getStringFlag(flags, 'room', 'ROOM_NAME') ?? path.basename(process.cwd());
  const repoUrl = getStringFlag(flags, 'repo', 'REPO_URL') ?? detectGitRepoUrl();

  if (hosted && !publicUrl) throw new Error('PUBLIC_URL is required in hosted mode');
  const server = createChannelServer({
    store,
    issuePublisher: githubIssuePublisher(),
    host,
    port: Number.isFinite(port) ? port : 4310,
    publicUrl,
  });

  const started = await server.start();
  if (hosted) {
    const sent = store.publishRelease(currentRelease);
    console.log('Concord ' + currentRelease.id + ' · update notices delivered to ' + sent + ' rooms');
  }
  if (hosted || process.env.NODE_ENV === 'production') {
    if (!hosted) store.ensureDefaultRoom({ name: roomName, repoUrl, seedDefaults: false });
    console.log(`Concord listening at ${publicUrl ?? started.url}`);
  } else {
    const { room } = store.ensureDefaultRoom({ name: roomName, repoUrl, seedDefaults: false });
    console.log(`Concord listening at ${publicUrl ?? started.url}`);
    if (process.stdout.isTTY) printRoomInviteSummary(room, publicUrl ?? started.url);
    else console.log('Run concord rooms privately to view dashboard and invitation keys.');
  }

  const shutdown = async () => {
    console.log('\nShutting down Concord...');
    await server.stop();
    store.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
