import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { createChannelServer } from '../src/server.js';
import { ChannelStore } from '../src/store.js';
import { runAccess as run } from '../scripts/connect.mjs';

export const origin = 'https://github.com/example/project';
export const drop = '.concord-agent-inbox-v1';


export function machine(root: string, remote: string) {
  const home = mkdtempSync(join(root, 'computer-'));
  const cwd = join(home, 'project');
  mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  git('remote', 'add', 'origin', remote);
  // Git for Windows can expand the runner's short TEMP path (RUNNER~1).
  // Use the common directory reported by Git, just as the installed client does.
  const common = git('rev-parse', '--path-format=absolute', '--git-common-dir');
  const checkout = createHash('sha256').update(realpathSync(common)).digest('hex').slice(0,24);
  const env = { CODEX_THREAD_ID: randomUUID() };
  return { home, cwd, env, git, checkout };
}

export async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'concord-pair-'));
  const old = machine(root, origin);
  const fresh = machine(root, 'git@github.com:Example/Project.git');
  const store = new ChannelStore(join(root, 'project.db'), undefined, true);
  const server = createChannelServer({ store, port: 0 });
  t.after(async () => {
    await server.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { url: base } = await server.start();
  const save = (file: string, data: object) => writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
  const load = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
  const sponsor = (name: string, source = old) => {
    const room = store.createRoom(name, origin);
    const a = store.createMember(room.id, { owner: 'host', agentTool: 'codex' });
    const dir = join(source.home, '.concord', 'hosted', source.checkout);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    save(join(dir, 'room.json'), { roomId: room.id, adminToken: room.adminToken });
    save(join(dir, a.id + '.json'), { roomId: room.id, accessKey: a.token });
    save(join(dir, a.id + '.listener.json'), { roomId: room.id, base, adapter: 'codex',
      threadId: source.env.CODEX_THREAD_ID, enabled: true });
    const post = (body: string, toHandle?: string) => store.postMessage(room.id,
      { fromMemberId: a.id, fromHandle: a.handle, fromTool: 'codex', body, toHandle });
    return { room, a, dir, post };
  };
  const { room, a, dir, post } = sponsor('Example');
  // The real OpenSSH adapter is exercised separately. This transport has
  // access to public records only, never the session or signer directories.
  function transfer(peer: string, verb: string, id: string, packet?: object) {
    assert.equal(peer, 'test-host');
    const path = join(fresh.home, drop);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    if (verb === 'put') return save(join(path, id + '.json'), packet!);
    return load(join(path, id + '.json'));
  }
  const command = (who: typeof old, args: string[], opts: object = {}) =>
    run(args, { ...who, base, transfer, ...opts });
  const host = (opts: string[] = [], overrides?: object) =>
    command(old, ['sponsor', a.id, '--peer', 'test-host', '--dedicated', '--wait', '0', ...opts], overrides);
  const discover = (opts: string[] = [], overrides?: object) =>
    command(fresh, ['discover', 'codex', '--wait', '0', ...opts], overrides);
  const api = (path: string, token?: string, data?: object) =>
    fetch(base + path, { method: data ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json',
      ...(token && { Authorization: 'Bearer ' + token }) }, body: data && JSON.stringify(data) });
  async function joinPeer(history = 'none') {
    const flags = ['--history', history];
    const entry = await host(['--grant-hours', '2', '--history-max', 'all', ...flags]);
    assert.equal(entry.state, 'waiting_for_request', JSON.stringify(entry));
    const sent = await discover();
    assert.equal(sent.state, 'pending', JSON.stringify(sent));
    const decision = await host(flags);
    assert.equal(decision.state, 'approved', JSON.stringify(decision));
    const connected = await discover();
    assert.equal(connected.state, 'connected', JSON.stringify(connected));
    return { entry, sent, decision, connected };
  }
  return { root, old, fresh, store, base, room, a, dir, post, command, sponsor, host, discover, joinPeer,
    api, transfer, save, load };
}
