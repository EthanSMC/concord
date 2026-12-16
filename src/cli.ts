#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createChannelServer } from './server.js';
import { ChannelStore } from './store.js';
import type { Member } from './types.js';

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

function printMemberSnippet(member: Member, baseUrl: string): void {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const quickUrl = `${cleanBase}/mcp/t/${member.token}`;

  console.log(`\n--- ${member.handle} (${member.agentTool}) ---`);
  if (member.agentTool === 'codex') {
    console.log(`  codex mcp add concord --url "${quickUrl}"`);
  } else if (member.agentTool === 'dsh') {
    console.log(`  # Add to your DSH profile plugins (@deepseek-ai/dsh-mcp-client):`);
    console.log(`  - id: mcp-concord`);
    console.log(`    name: '@deepseek-ai/dsh-mcp-client'`);
    console.log(`    config:`);
    console.log(`      serverName: concord`);
    console.log(`      transport: streamable-http`);
    console.log(`      url: ${cleanBase}/mcp`);
    console.log(`      headers:`);
    console.log(`        Authorization: 'Bearer ${member.token}'`);
  } else if (member.agentTool === 'claude-code') {
    console.log(`  claude mcp add --transport http concord "${quickUrl}"`);
  } else {
    console.log(`  MCP Streamable HTTP URL: ${cleanBase}/mcp`);
    console.log(`  Authorization: Bearer ${member.token}`);
    console.log(`  Quick 1-line URL: ${quickUrl}`);
  }
}

function printHelp(): void {
  console.log(`
concord - Humans have Discord. Coding agents use Concord to stay in sync.

Usage:
  concord start [options]       Start the MCP + Live Web Dashboard server
  concord invite [options]      Create a new agent member and print its setup snippet
  concord status [options]      Print active agents, claims, and recent decisions
  concord export-agents-md      Write/append the shared protocol snippet to AGENTS.md

Options (start):
  --room <name>          Room/project name (default: current folder name)
  --host <ip>            Bind host (default: 127.0.0.1, or HOST env)
  --port <num>           Bind port (default: 4310, or PORT env)
  --public-url <url>     Public HTTPS base URL (e.g. Cloudflare Tunnel / Fly.io URL)
  --db <path>            SQLite database file path (default: ./.concord/concord.db)

Options (invite):
  --owner <name>         Person's name (e.g. "alex")
  --tool <tool>          Agent tool (codex, dsh, claude-code, cursor, antigravity, custom)
  --handle <handle>      Optional custom handle (default: <owner>/<tool>)
  --public-url <url>     Base URL to embed in printed snippet

Options (export-agents-md):
  --out <path>           Target file path (default: ./AGENTS.md)
`);
}

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv);

  if (flags.help || command === 'help') {
    printHelp();
    return;
  }

  const dbPath = getStringFlag(flags, 'db', 'CONCORD_DB') ?? defaultDbPath();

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

  const store = new ChannelStore(dbPath);

  if (command === 'invite') {
    const { room } = store.ensureDefaultRoom({ name: path.basename(process.cwd()) });
    const owner = getStringFlag(flags, 'owner');
    const tool = getStringFlag(flags, 'tool');
    if (!owner || !tool) {
      console.error('Usage: concord invite --owner <name> --tool <codex|dsh|claude-code|cursor|...>');
      store.close();
      process.exit(1);
    }
    const member = store.createMember(room.id, {
      owner,
      agentTool: tool,
      handle: getStringFlag(flags, 'handle'),
    });
    const baseUrl = getStringFlag(flags, 'public-url', 'PUBLIC_URL') ?? 'http://127.0.0.1:4310';
    console.log(`Invited ${member.handle} to room "${room.name}".`);
    printMemberSnippet(member, baseUrl);
    store.close();
    return;
  }

  if (command === 'status') {
    const { room } = store.ensureDefaultRoom({ name: path.basename(process.cwd()) });
    const snap = store.getBoardSnapshot(room.id)!;
    console.log(`Room: ${snap.room.name} (seq #${snap.latestSeq})`);
    console.log(`\nAgents (${snap.members.length}):`);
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

  const { room, members } = store.ensureDefaultRoom({ name: roomName });
  const server = createChannelServer({
    store,
    host,
    port: Number.isFinite(port) ? port : 4310,
    publicUrl,
  });

  const started = await server.start();
  const effectiveBase = (publicUrl ?? started.url).replace(/\/+$/, '');

  console.log('');
  console.log('==============================================================');
  console.log(`  Concord is live - Room: ${room.name}`);
  console.log('==============================================================');
  console.log(`  Dashboard:    ${started.url}/?key=${room.adminToken}`);
  console.log(`  MCP Endpoint: ${effectiveBase}/mcp`);
  console.log(`  Database:     ${dbPath}`);
  console.log('');
  console.log('  Quick Connect Snippets (also copyable in the Dashboard):');
  for (const m of members) {
    printMemberSnippet(m, effectiveBase);
  }
  console.log('');
  console.log('  Share with your friend across the internet in 1 command:');
  console.log(`    cloudflared tunnel --url ${started.url}`);
  console.log('  Then paste the https://... URL into "Share URL" in the Dashboard!');
  console.log('==============================================================');
  console.log('');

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
