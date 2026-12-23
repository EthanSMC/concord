import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { run } from '../scripts/connect.mjs';
import { createChannelServer } from '../src/server.js';
import { ChannelStore } from '../src/store.js';

async function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'concord-confirm-'));
  const store = new ChannelStore(':memory:', undefined, true);
  const server = createChannelServer({ store, port: 0 });
  const { url } = await server.start();
  t.after(async () => {
    await server.stop();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const local = await run(['human','new'], { CONCORD_DISPLAY_NAME: 'Alex' }, home, url);
  const alice = store.humans.resolve(local.humanKey)!;
  const bob = store.humans.create({ name: 'Bob' });
  const room = store.createRoom('Team');
  store.humans.link(alice, room.id, null);
  const otherMember = store.createMember(room.id, { owner: 'Bob', agentTool: 'human' });
  store.humans.link(bob.id, room.id, otherMember.id);
  const folder = join(home,'.concord');
  const account = join(folder, readdirSync(folder).find(name => name.startsWith('human-'))!);
  const members = () => store.listPublicMembers(room.id).filter(m => m.agentTool !== 'human');
  const invoke = (thread: string, args: string[], text = '', explicit = false) => run(args,
    { CODEX_THREAD_ID: thread, CONCORD_LISTEN: '0', ...(explicit && { CONCORD_JOIN_KEY: room.joinToken }) },
    home, url, Readable.from([text]));
  const enter = (thread: string, flags: string[] = [], text = '') =>
    invoke(thread, ['join','codex',room.id,...flags], text, true);
  const owned = (person: string) => store.network.snapshot(person).agents.flatMap(a => a.sessions.map(s => s.memberId));
  return { home, store, room, account, alice, bob, local, members, invoke, enter, owned };
}

test('a private prompt precedes registration, verifies the exact account, room and thread, and resumes one member', async t => {
  const { enter, invoke, members, account, bob, local, alice, room, owned } = await setup(t);
  const first = randomUUID(), second = randomUUID();
  const prompt = await enter(first);
  assert.equal(prompt.state, 'identity_required');
  assert.equal(prompt.connected, false);
  assert.equal(prompt.roomName, room.name);
  assert.equal(prompt.localAccount, 'Alex');
  assert.deepEqual(prompt.choices, ['local','once','later','cancel']);
  assert.equal((await enter(first, prompt.actions.cancel)).state, 'cancelled');
  assert.equal((await enter(second, prompt.actions.local)).state, 'identity_required');
  assert.equal(members().length, 0);
  for (const secret of [first, local.humanKey, room.joinToken, alice]) assert.ok(!JSON.stringify(prompt).includes(secret));
  writeFileSync(account, JSON.stringify({key:bob.key}));
  const changed = await enter(first, prompt.actions.local);
  assert.equal(changed.state, 'identity_required');
  assert.equal(changed.localAccount, 'Bob');
  assert.equal(members().length, 0);
  writeFileSync(account, JSON.stringify({key:local.humanKey}));
  const joined = await enter(first, prompt.actions.local);
  assert.equal(joined.network.state, 'linked');
  assert.equal((await invoke(first,['connect','codex'])).session, joined.session);
  assert.deepEqual(owned(alice), [joined.session]);
  const guide = await invoke(second,['guide','codex']);
  assert.equal(guide.state, 'other_session');
  const preview = guide.actions.previewJoin.slice(2);
  const next = await invoke(second,preview);
  assert.equal(next.state,'identity_required');
  assert.equal(members().length,1);
  const additional = await invoke(second,[...preview, ...next.actions.local]);
  assert.notEqual(joined.session,additional.session);
  assert.equal(owned(alice).length,2);
  assert.equal(members().length,2);
});

test('a slow Git origin cannot hide a joined session, prevent linking or interrupt board reads', async t => {
  const { enter, invoke, members, store, room, alice, owned } = await setup(t);
  store.updateRoom(room.id, {repoUrl:'https://github.com/example/project'});
  const thread = randomUUID();
  const preview = await enter(thread);
  const real = childProcess.execFileSync;
  let mode = 'timeout', slowCalls = 0;
  const fake = t.mock.method(childProcess, 'execFileSync', (program: string, args: string[], options: object) => {
    if (program === 'git') {
      if (args.join(' ') === 'config --get remote.origin.url') {
        if (mode === 'matches') return 'git@github.com:example/Project.git\n';
        if (mode === 'different') return 'https://github.com/example/other\n';
        if (mode === 'missing') throw Object.assign(new Error('no configured origin'), {status:1});
        throw Object.assign(new Error('slow checkout'), {code:'ETIMEDOUT'});
      }
      if (args.join(' ') === 'remote get-url origin') {
        slowCalls++;
        throw Object.assign(new Error('unavailable'), {code:'ETIMEDOUT'});
      }
    }
    return real(program, args, options);
  });
  try {
    syncBuiltinESMExports();
    const joined = await enter(thread, preview.actions.local);
    assert(joined.connected);
    assert.equal(joined.fileCenter.checkout,'unknown');
    assert.equal(joined.network.state,'linked');
    assert.deepEqual(owned(alice),[joined.session]);
    const board = () => invoke(thread, ['board',joined.session]);
    assert.equal((await board()).fileCenter.checkout,'unknown');
    mode='matches';
    assert.equal((await board()).fileCenter.checkout,'matches');
    mode='different';
    assert.equal((await board()).fileCenter.checkout,'different');
    assert.equal(slowCalls,0);
    mode='missing';
    assert.equal((await board()).fileCenter.checkout,'unknown');
    assert.equal(slowCalls,1);
    assert.equal((await enter(thread)).session,joined.session);
    assert.equal(members().length,1);
  } finally {
    fake.mock.restore();
    syncBuiltinESMExports();
  }
});

test('an alternate key is ephemeral and a later choice stays unlinked until explicit single-session linking', async t => {
  const { store, enter, invoke, members, account, bob, local, alice, room, owned, home } = await setup(t);
  const one = randomUUID(), two = randomUUID();
  const prompt = await enter(one);
  const saved = readFileSync(account,'utf8');
  await assert.rejects(enter(one,prompt.actions.once,'invalid'), /human key/i);
  await assert.rejects(enter(one, [...prompt.actions.once, bob.key]), /identity choices/);
  assert.equal(members().length,0);
  const result = await enter(one,prompt.actions.once,bob.key + '\n');
  assert.equal(result.network.state,'linked');
  assert.equal(readFileSync(account,'utf8'),saved);
  assert.deepEqual(owned(bob.id), [result.session]);
  assert.deepEqual(owned(alice), []);
  const later = await enter(two, (await enter(two)).actions.later);
  assert.equal(later.identity,'later');
  assert.equal(later.connected,true);
  assert.equal(members().length,2);
  for(const [thread, session] of [[one,result.session],[two,later.session]]) {
    assert.equal((await invoke(thread,['connect','codex'])).session,session);
    assert.equal((await invoke(thread,['guide','codex'])).taskMode,'chat_only');
  }
  assert.deepEqual(owned(alice), []);
  assert.equal((await invoke(two,['network-recover'])).state, 'no_eligible_sessions');
  for(const file of readdirSync(home, {recursive:true,encoding:'utf8'}).filter(f => f.endsWith('.json'))) {
    assert.ok(!readFileSync(join(home,file),'utf8').includes(bob.key));
  }
  assert.ok(!JSON.stringify(result).includes(bob.key));
  assert.doesNotMatch(JSON.stringify(store.joinSnapshot(room.id)),/chuman_|cnet_/);
  const link = await invoke(two,['network-link',later.session]);
  const ticket = new URL(link.privateUrl).hash.slice('#network='.length);
  store.network.redeem(alice,{ticket,roomId:room.id,memberId:later.session},true);
  assert.deepEqual(owned(alice),[later.session]);
  assert.deepEqual(owned(bob.id),[result.session]);
  assert.equal(readFileSync(account,'utf8'),saved);
  assert.ok(!JSON.stringify(later).includes(local.humanKey));
});

test('changing the saved group or the conversation requires a fresh decision for all three options', async t => {
  const { store, enter, invoke, members, room } = await setup(t);
  const first = randomUUID(), second = randomUUID(), third = randomUUID();
  const joined = await enter(first, (await enter(first)).actions.later);
  const preview = ['connect', 'codex', '--existing'];
  assert.equal((await invoke(first, preview)).state, 'already_connected');
  const { actions } = await invoke(second, preview);
  for (const flags of [actions.local, actions.once, actions.later]) {
    assert.equal((await invoke(third, [...preview, ...flags])).state, 'identity_required');
  }
  const other = store.createRoom(room.name);
  writeFileSync(joined.projectFile, JSON.stringify({ roomId: other.id, joinToken: other.joinToken }));
  for (const flags of [actions.local, actions.once, actions.later]) {
    const renewed = await invoke(second, [...preview, ...flags]);
    assert.equal(renewed.state, 'identity_required');
    assert.equal(renewed.roomId, other.id);
  }
  assert.equal(members().length, 1);
  assert.equal(store.listPublicMembers(other.id).length, 0);
});

test('no saved account offers a one-time key or deferred linking, and a missing project never creates a room', async t => {
  const { store, enter, invoke, members, account, bob, owned } = await setup(t);
  const thread = randomUUID();
  assert.equal((await invoke(thread,['connect','codex','--existing'])).state,'saved_room_required');
  rmSync(account);
  const prompt = await enter(thread);
  assert.equal(prompt.localAccount,null);
  assert.deepEqual(prompt.choices,['once','later','cancel']);
  assert.equal(members().length,0);
  const linked = await enter(thread,prompt.actions.once,bob.key);
  assert.equal(linked.network.state,'linked');
  assert.deepEqual(owned(bob.id),[linked.session]);
  assert.throws(()=>readFileSync(account),/ENOENT/);
  assert.equal(store.listRooms().length,1);
});
