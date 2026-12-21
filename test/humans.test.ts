import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { run } from '../scripts/connect.mjs';
import { createChannelServer } from '../src/server.js';
import { ChannelStore } from '../src/store.js';

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'concord-human-'));
  const store = new ChannelStore(':memory:', undefined, true);
  const server = createChannelServer({ store, port: 0 });
  const { url } = await server.start();
  t.after(async () => {
    await server.stop();
    store.close();
    rmSync(dir, { force: true, recursive: true });
  });
  function request(path: string, key = '', body?: object, cookie = '', method = body ? 'POST' : 'GET') {
    return fetch(url + '/api/' + path, { method, body: body && JSON.stringify(body),
      headers: { Origin: url, 'Content-Type': 'application/json', Cookie: cookie,
        ...(key && { Authorization: 'Bearer ' + key }) } });
  }
  async function account(name: string) {
    const result = await request('human/create', '', { name });
    assert.equal(result.status, 201);
    const cookie = result.headers.get('set-cookie')!.split(';')[0];
    const { id, humanKey } = await result.json();
    const room = (roomId: string) => id + ':' + roomId;
    return { id, humanKey, cookie, room,
      call: (path: string, body?: object, method?: string) => request(path, id, body, cookie, method),
      board: (roomId: string) => request('board', room(roomId), undefined, cookie) };
  }
  return { dir, store, url, request, account };
}

test('first connect asks and waits, then creates or imports a human key without leaking it on reconnect', async t => {
  const { dir, url, store } = await setup(t);
  const connect = (home: string) => run(['connect', 'codex', '--private'], {}, home, url);
  for (let i = 0; i < 2; i++) {
    const pending = await connect(dir);
    assert.equal(pending.needsHumanCredential, true);
    assert.match(pending.question, /有.*人类凭证/);
    assert.equal(pending.connected, false);
    assert.equal(store.listRooms().length, 0);
  }
  const first = await run(['human', 'new'], { CONCORD_DISPLAY_NAME: 'Mira' }, dir, url);
  assert.match(first.humanKey, /^chuman_[\w-]{43}$/);
  const folder = join(dir, '.concord');
  const file = join(folder, readdirSync(folder).find(name => name.startsWith('human-'))!);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  const result = await connect(dir);
  assert.equal(result.board.profiles.owner.name, 'Mira');
  const again = await connect(dir);
  assert.equal(again.roomId, result.roomId);
  assert.ok(!JSON.stringify([result, again]).includes(first.humanKey));
  await assert.rejects(run(['human', 'new'], {}, dir, url), /already saved/);
  const peer = join(dir, 'peer');
  const use = (key: string) => run(['human', 'use'], {}, peer, url, Readable.from([key]));
  await assert.rejects(use('chuman_' + 'a'.repeat(43)), /401/);
  assert.equal((await connect(peer)).needsHumanCredential, true);
  const verified = await use(first.humanKey);
  assert.deepEqual(verified.rooms.map((r: any) => r.id), [result.roomId]);
  assert.ok(!JSON.stringify(verified).includes(first.humanKey));
  const next = await connect(peer);
  assert.notEqual(next.roomId, result.roomId);
  assert.equal(store.humans.rooms(store.humans.resolve(first.humanKey)!).length, 2);
  const links = await run(['links', next.session], {}, peer, url);
  assert.equal(links.cloudLoginUrl, url + '/#login');
  assert.ok(!JSON.stringify(links).includes(first.humanKey));
  const savedRoom = JSON.parse(readFileSync(next.projectFile, 'utf8'));
  assert.ok(savedRoom.adminToken && !savedRoom.humanKey);
});

test('one profile spans owned and joined rooms while grants stay local and revocations take effect immediately', async t => {
  const { store, account, request, url } = await setup(t);
  const a = await account('Alex'), b = await account('Alex');
  const make = async (person: typeof a) => {
    const result = await (await person.call('rooms', { name: 'Same name' })).json();
    assert.ok(!result.room.adminToken);
    return store.getRoom(result.room.id)!;
  };
  const one = await make(a), two = await make(a), third = await make(b);
  assert.equal((await b.board(one.id)).status, 401);
  assert.equal((await request('board', a.room(one.id), undefined, b.cookie)).status, 401);
  assert.equal((await request('board', a.humanKey)).status, 401);
  assert.equal((await request('human', one.adminToken)).status, 401);
  assert.equal((await request('human', '', undefined, a.cookie)).status, 401);
  assert.equal((await request('human', a.id)).status, 401);
  assert.equal((await request('human', a.room(one.id), undefined, a.cookie)).status, 401);
  assert.equal((await fetch(url + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + a.humanKey } })).status, 401);
  assert.equal((await a.call('human/bind', { adminToken: third.adminToken })).status, 409);
  const invite = { invite: third.joinToken };
  assert.equal((await a.call('human/join', invite)).status, 200);
  assert.equal((await a.call('human/join', invite)).status, 200);
  assert.equal(store.listPublicMembers(third.id).length, 1);
  const member = store.listPublicMembers(third.id)[0];
  const profile = { name: '林', avatar: '🌳', bio: 'Hello' };
  assert.equal((await a.call('human', profile, 'PATCH')).status, 200);
  for (const r of [one, two, third]) {
    const board = await (await a.board(r.id)).json();
    assert.deepEqual(board.profiles[r === third ? member.id : 'owner'], profile);
    assert.equal(board.role, r === third ? 'member' : 'admin');
    assert.ok(!JSON.stringify(board).includes(a.id));
    assert.ok(!JSON.stringify(board).includes(a.humanKey));
    assert.ok(!JSON.stringify(board).includes(r.adminToken));
  }
  assert.equal((await a.call('human', { bio: a.humanKey }, 'PATCH')).status, 400);
  for (const r of [one, third]) for (const action of ['messages','tasks','decisions','agent/assign','agent/proposals']) {
    assert.equal((await request(action, a.room(r.id), {fromHandle:'fake',body:'hi'},a.cookie)).status,403);
  }
  assert.equal((await request('room/owner-login', a.room(one.id), { roomId: one.id }, a.cookie)).status, 403);
  assert.equal((await request('room/rotate-join-key', a.room(third.id), {}, a.cookie)).status, 403);
  assert.equal((await request('agent/checkin', a.room(third.id), { task: 'agent' }, a.cookie)).status, 403);
  assert.ok(store.revokeMember(third.id, member.id));
  assert.equal((await a.board(third.id)).status, 401);
  assert.equal((await (await a.call('human')).json()).rooms.length, 2);
  assert.equal((await (await b.call('human')).json()).rooms.length, 1);
  assert.equal((await a.call('human/logout', {})).status, 200);
  assert.equal((await a.board(one.id)).status, 401);
  const again = await request('human/login', a.humanKey, {});
  assert.equal(again.status, 200);
  const data = await again.json();
  assert.equal(data.humanKey, undefined);
  assert.deepEqual(data.profile, profile);
  assert.equal(data.rooms.length, 2);
});

test('legacy rooms require original owner proof and a shortcut never grants access to the other rooms', async t => {
  const { store, account, request } = await setup(t);
  const a = await account('Person');
  const prior = store.createRoom('Existing');
  const other = store.createRoom('Other');
  assert.equal((await a.call('human/bind', { adminToken: prior.joinToken })).status, 403);
  assert.equal((await a.call('human/bind', { adminToken: prior.adminToken })).status, 200);
  assert.equal((await (await a.board(prior.id)).json()).role, 'admin');
  const result = await request('owner-login/redeem', '', { ticket: store.issueOwnerLogin(prior.id).ticket });
  const cookie = result.headers.get('set-cookie')!.split(';')[0];
  const short = 'browser_' + prior.id;
  assert.equal((await request('board', short, undefined, cookie)).status, 200);
  assert.equal((await request('board', 'browser_' + other.id, undefined, cookie)).status, 401);
  assert.equal((await request('human', short, undefined, cookie)).status, 401);
  assert.equal((await request('rooms', short, { name: 'unrelated' }, cookie)).status, 403);
  assert.equal((await request('human', a.id, undefined, cookie)).status, 401);
  assert.equal((await request('human/bind', short, { adminToken: other.adminToken }, cookie)).status, 401);
});

test('room switcher shows only authorized activity metadata and reflects revocation', async t=>{
  const {store,account,request}=await setup(t);
  const a=await account('Alex'), b=await account('Sam');
  const r=store.createRoom('Shared'), privateRoom=store.createRoom('Private');
  store.humans.link(b.id,r.id,null);
  store.humans.link(b.id,privateRoom.id,null);
  const member=store.createMember(r.id,{owner:'Alex',agentTool:'human'});
  store.humans.link(a.id,r.id,member.id);
  const latest=store.postMessage(r.id,{fromHandle:'Sam',fromTool:'human',body:'only in chat'});
  const index=async()=> (await a.call('human/rooms')).json();
  const rows=await index();
  assert.equal(rows.rooms.length,1);
  assert.equal(rows.rooms[0].lastSeq,latest.seq);
  assert.equal(rows.rooms[0].lastAt,latest.createdAt);
  assert.doesNotMatch(JSON.stringify(rows),/Private|only in chat|Sam|cc_|cjoin_|cadm_/);
  assert.equal((await request('human/rooms',r.adminToken)).status,401);
  assert.equal((await request('human/rooms',member.token)).status,401);
  assert.equal((await request('human/rooms',a.id,undefined,b.cookie)).status,401);
  assert.ok(store.revokeMember(r.id,member.id));
  assert.deepEqual((await index()).rooms,[]);
});
