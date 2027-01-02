import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { run } from '../scripts/connect.mjs';
import { ChannelStore } from '../src/store.js';
import { createChannelServer } from '../src/server.js';
import { assignTask, updateTask } from '../src/assignments.js';
import { workStaleMs } from '../src/agent-work.js';
import type { Member, Room } from '../src/types.js';
import { signingFixture } from './signing-fixture.js';

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'concord-network-'));
  const file = join(root, 'network.db');
  const store = new ChannelStore(file, undefined, true);
  const server = createChannelServer({ store, port: 0 });
  const { url } = await server.start();
  const person = await run(['human', 'new'], {}, root, url);
  const owner = store.humans.resolve(person.humanKey)!;
  const other = store.humans.create({ name: 'Other' });
  const home = join(root, 'elsewhere');
  const api = (key: string, path = 'human/network', body?: object, headers?: Record<string, string>) =>
    fetch(url + '/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key, ...headers },
      body: body && JSON.stringify(body),
    });
  const snapshot = async (key = person.humanKey) => {
    const res = await api(key);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    return res.json();
  };
  const room = (name: string) => {
    const r = store.createRoom(name);
    store.humans.link(owner, r.id, null);
    return r;
  };
  const command = async (r: Room, thread: string, args = ['join', 'codex', r.id], dir = root, opts = {}) => {
    const env = { CODEX_THREAD_ID: thread, CONCORD_JOIN_KEY: r.joinToken, CONCORD_LISTEN: '0', CONCORD_OWNER: 'same', ...opts };
    const result = await run(args, env, dir, url);
    if (result.state !== 'identity_required') return result;
    return run([...args, ...(result.actions.local || result.actions.later)], env, dir, url);
  };
  t.after(async () => {
    await server.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { store, api, command, url, file, room, owner, key: person.humanKey, other, home, root, snapshot };
}

test('connection status is a read-only self check, independent of notification binding and task intake', async (t) => {
  const { store, room, api, command, key } = await fixture(t);
  const r = room('Account status'),
    thread = randomUUID();
  const joined = await command(r, thread);
  const me = store.getMemberById(joined.session)!;
  const other = store.createMember(r.id, { owner: 'other', agentTool: 'grokbot' });
  const before = store.intake.status(me);
  const get = await api(me.token, 'agent/connection');
  assert.equal(get.status, 200);
  assert.equal(get.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await get.json(), { roomId: r.id, memberId: me.id, accountLinked: true });
  assert.deepEqual(await (await api(other.token, 'agent/connection')).json(), {
    roomId: r.id,
    memberId: other.id,
    accountLinked: false,
  });
  assert.equal((await api(other.token, 'agent/connection?memberId=' + me.id)).status, 400);
  assert.equal((await api(r.adminToken, 'agent/connection')).status, 403);
  assert.notEqual((await api(key, 'agent/connection')).status, 200);
  const status = await command(r, thread, ['status', joined.session, '--connection']);
  assert.equal(status.accountLinked, true);
  assert.equal(status.bound, false);
  assert.equal(status.canReceiveTasks, false);
  const foreign = await command(r, randomUUID(), ['status', joined.session, '--connection']);
  assert.equal(foreign.state, 'other_session');
  assert.equal(foreign.accountLinked, null);
  assert.deepEqual(store.intake.status(me), before);
});

function makeProof(m: Member, service: string, issuedAt = Date.now()) {
  const pair = generateKeyPairSync('ed25519');
  const ticket = 'cnet_' + randomBytes(32).toString('base64url');
  const fields = {
    service,
    roomId: m.roomId,
    memberId: m.id,
    target: '',
    issuedAt,
    publicKey: pair.publicKey.export({ format: 'jwk' }).x!,
    ticketHash: createHash('sha256').update(ticket).digest('hex'),
  };
  const bytes = Buffer.from(
    JSON.stringify([
      'concord.admission.v1',
      'network-link',
      Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : 1)),
    ])
  );
  return { ticket, proof: { ...fields, signature: sign(null, bytes, pair.privateKey).toString('base64url') } };
}

test('only a human account can fetch its network, with no name or room-admin inference', async t => {
  const { store, room, key, owner, other, api, snapshot } = await fixture(t);
  const r = room('Only me');
  const m = store.createMember(r.id, { owner: 'same', agentTool: 'codex' });
  store.checkin(m, { task: 'private report' });
  const cookie = 'concord-human=' + store.humans.start(owner);
  for (const credential of ['', m.token, r.adminToken, r.joinToken, owner + ':' + r.id, other.id]) {
    assert.equal((await api(credential, 'human/network', undefined, { cookie })).status, 401);
  }
  assert.equal((await api(owner)).status, 401);
  const a = await api(owner, 'human/network?person=' + other.id, undefined, { cookie });
  assert.equal(a.status, 200);
  assert.deepEqual((await a.json()).agents, []);
  assert(!JSON.stringify(await snapshot(key)).includes('private report'));
  assert.deepEqual((await snapshot(other.key)).rooms, []);
  assert.equal((await api(r.adminToken, 'agent/network-link', {})).status, 403);
  assert.equal((await api(owner + ':' + r.id, 'agent/network-link', {}, { cookie })).status, 403);
  assert.equal((await api(key, 'human/network/link', {}, { origin: 'https://unrelated.invalid' })).status, 403);
});

test('the same local agent groups across rooms, not across private threads or computers', async t => {
  const { store, root, room, command, snapshot, key, other, file } = await fixture(t);
  const a = room('A'),
    b = room('B'),
    thread = randomUUID();
  const first = await command(a, thread);
  assert.equal(first.network?.state, 'linked');
  const again = await command(a, thread);
  assert.equal(again.network?.state, 'linked');
  assert.equal(again.session, first.session);
  const second = await command(b, thread);
  const different = await command(b, randomUUID());
  const peer = store.createMember(a.id, { owner: 'same', agentTool: 'codex' });
  const session = JSON.parse(readFileSync(first.sessionFile, 'utf8'));
  const dir = join(root, '.concord', 'network-v1');
  assert.equal(readdirSync(dir).length, 2);
  const identities = readdirSync(dir).map(f => {
    if (process.platform !== 'win32') assert.equal(statSync(join(dir, f)).mode & 0o077, 0);
    return JSON.parse(readFileSync(join(dir, f), 'utf8'));
  });
  const data = await snapshot();
  assert.equal(data.agents.length, 2);
  const grouped = data.agents.find((x: any) => x.sessions.length === 2);
  assert.deepEqual(grouped.sessions.map((s: any) => s.memberId).sort(), [first.session, second.session].sort());
  assert.equal(grouped.sessions[0].report, null);
  assert.equal(grouped.sessions[0].acceptsTasks, false);
  assert.equal(data.tasks.length, 0);
  assert(!JSON.stringify(data).includes(peer.id));
  assert(!JSON.stringify(data).includes('Connected and reading'));
  for (const secret of [
    thread,
    key,
    session.accessKey,
    session.taskControl.publicKey,
    ...identities.flatMap(i => [i.publicKey, i.secret]),
  ]) {
    assert(!JSON.stringify(data).includes(secret));
    assert(!JSON.stringify(store.joinSnapshot(a.id)).includes(secret));
  }
  assert(!JSON.stringify(store.joinSnapshot(b.id)).includes(grouped.id));
  assert.deepEqual((await snapshot(other.key)).agents, []);
  const restarted = new ChannelStore(file, undefined, true);
  try {
    assert.equal(restarted.network.snapshot(store.humans.resolve(key)!).agents.length, 2);
  } finally {
    restarted.close();
  }
  store.revokeMember(b.id, different.session);
  assert.equal((await snapshot()).agents.length, 1);
  store.revokeMember(b.id, second.session);
  assert.equal((await snapshot()).agents[0].sessions.length, 1);
});

test('everyone sees one verified public session across shared rooms without learning the private owner identity',async t=>{
  const {store,room,command,api,owner,other,file}=await fixture(t);
  const a=room('First'), b=room('Second'), thread=randomUUID();
  const first=await command(a,thread), second=await command(b,thread), third=await command(b,randomUUID());
  for (const target of [a,b]) {
    const m=store.createMember(target.id,{owner:'reader',agentTool:'human'});
    store.humans.link(other.id,target.id,m.id);
  }
  const read=async(person:string,r:Room,member:string)=>{
    const auth=person+':'+r.id;
    const cookie='concord-human='+store.humans.start(person);
    const page=await api(auth,'board?view=dashboard',undefined,{cookie});
    assert.equal(page.status,200);
    const board=await page.json();
    const card=board.members.find((m:any)=>m.id===member).persona;
    assert.deepEqual(board.overview.agents.find((m:any)=>m.id===member).persona,card);
    const overview=await api(auth,'board?view=agents',undefined,{cookie});
    assert.deepEqual((await overview.json()).agents.find((m:any)=>m.id===member).persona,card);
    return card;
  };
  const mine=await read(owner,a,first.session);
  assert.deepEqual(await read(owner,b,second.session),mine);
  const sibling=await read(owner,b,third.session);
  assert.notEqual(mine.nickname,sibling.nickname);
  assert.notEqual(mine.portrait,sibling.portrait);
  const ownerView=store.network.snapshot(owner,true);
  const combined=ownerView.agents.find(agent=>agent.sessions.length===2)!;
  for(const s of combined.sessions)assert.deepEqual(s.persona,mine);
  const firstPublic=await read(other.id,a,first.session);
  const secondPublic=await read(other.id,b,second.session);
  assert.deepEqual(firstPublic,secondPublic);
  assert.deepEqual(secondPublic,mine);
  assert.match(mine.agentId,/^pub_[a-f0-9]{32}$/);
  assert.notEqual(mine.agentId,sibling.agentId);
  assert.notEqual(mine.agentId,combined.id);
  const publicView=store.network.snapshot(other.id,true);
  assert.equal(publicView.agents.length,0);
  assert.equal(new Set(publicView.peers!.map(s=>s.persona.nickname)).size,2);
  assert.equal(new Set(publicView.peers!.map(s=>s.persona.portrait)).size,2);
  assert.ok(!JSON.stringify(publicView).includes(combined.id));
  assert.deepEqual(store.joinSnapshot(b.id).members.find(m=>m.id===second.session)?.persona,secondPublic);
  assert.equal((await api(owner+':'+b.id,'board')).status,401);
  store.revokeMember(a.id,first.session);
  const again=new ChannelStore(file,undefined,true);
  try {
    assert.deepEqual(again.network.snapshot(owner,true).agents.find(agent=>agent.id===combined.id)?.sessions[0].persona,mine);
    assert.deepEqual(again.joinSnapshot(b.id,owner).members.find(m=>m.id===second.session)?.persona,mine);
    assert.deepEqual(again.joinSnapshot(b.id,other.id).members.find(m=>m.id===second.session)?.persona,secondPublic);
  } finally {again.close();}
});

test('a second machine needs only its private conversation and an expiring single-use owner confirmation', async t => {
  const { store, command, api, home, room, key, owner, other, url, snapshot, file } = await fixture(t);
  const r = room('Remote'),
    thread = randomUUID();
  const local = await command(r, thread);
  const remote = await command(r, thread, undefined, home);
  assert(!remote.network && remote.connected);
  const cmd = ['network-link', remote.session];
  await assert.rejects(command(r, randomUUID(), cmd, home), /linked conversation/);
  const member = store.getMemberById(remote.session)!;
  const unsigned = makeProof(member, url);
  assert.equal((await api(member.token, 'agent/network-link', unsigned.proof)).status, 403);
  const link = await command(r, thread, cmd, home);
  const ticket = new URL(link.privateUrl).hash.slice('#network='.length);
  assert.match(ticket, /^cnet_[\w-]{43}$/);
  assert(link.expiresAt > Date.now() && link.expiresAt <= Date.now() + 300_000);
  assert(!JSON.stringify(remote).includes(ticket));
  assert(!JSON.stringify(await snapshot()).includes(ticket));
  assert(!JSON.stringify(store.joinSnapshot(r.id)).includes(ticket));
  assert.throws(
    () =>
      store.postMessage(r.id, {
        fromMemberId: member.id,
        fromHandle: member.handle,
        fromTool: member.agentTool,
        body: link.privateUrl,
      }),
    /private login credentials/
  );
  const preview = 'human/network/preview',
    confirm = 'human/network/link';
  assert.equal((await api(other.key, preview, { ticket })).status, 403);
  assert.equal((await api(member.token, preview, { ticket })).status, 401);
  assert.equal((await api(r.adminToken, preview, { ticket })).status, 401);
  const info = await (await api(key, preview, { ticket })).json();
  assert.equal(info.handle, member.handle);
  assert.equal(info.roomId, r.id);
  assert.equal((await snapshot()).agents.length, 1);
  const body = { ticket, memberId: remote.session, roomId: r.id };
  assert.equal((await api(key, confirm, { ...body, memberId: local.session })).status, 403);
  const cookie = 'concord-human=' + store.humans.start(owner);
  assert.equal((await api(owner, confirm, body, { cookie })).status, 403);
  const approved = await Promise.all([1, 2].map(() => api(owner, confirm, body, { cookie, origin: url })));
  assert.deepEqual(approved.map(r => r.status).sort(), [200, 410]);
  assert.equal((await api(key, preview, { ticket })).status, 410);
  assert.equal((await snapshot()).agents.length, 2);
  assert.deepEqual((await snapshot()).tasks, []);
  assert.equal(store.intake.allowed(r.id, member.id), false);
  assert.equal((await command(r, thread, cmd, home)).state, 'linked');
  const r2 = room('Second');
  const otherMember = store.createMember(r2.id, { owner: 'another', agentTool: 'human' });
  store.humans.link(other.id, r2.id, otherMember.id);
  const next = await command(r2, thread, undefined, home);
  const nextLink = await command(r2, thread, ['network-link', next.session], home);
  const nextTicket = new URL(nextLink.privateUrl).hash.slice('#network='.length);
  assert.equal(
    (await api(other.key, confirm, { ticket: nextTicket, memberId: next.session, roomId: r2.id })).status,
    409
  );
  const db = new DatabaseSync(file);
  try {
    assert(!JSON.stringify(db.prepare('SELECT * FROM network_tickets').all()).includes(nextTicket));
    db.exec('UPDATE network_tickets SET expires_at=0');
  } finally {
    db.close();
  }
  assert.equal((await api(key, preview, { ticket: nextTicket })).status, 410);
  const latest = await command(r2, thread, ['network-link', next.session], home);
  store.revokeMember(r2.id, next.session);
  assert.equal((await api(key, preview, { ticket: new URL(latest.privateUrl).hash.split('=')[1] })).status, 410);
});

test('immutable assignments and actual replies drive the network, ordinary room traffic never does', async t => {
  const { store, room, command, snapshot, root, file, key } = await fixture(t);
  const r = room('Handoffs'),
    thread = randomUUID();
  const receiverThread = randomUUID();
  const a = await command(r, thread);
  const b = await command(r, receiverThread);
  const sender = store.getMemberById(a.session)!,
    receiver = store.getMemberById(b.session)!;
  const outsider = store.createMember(r.id, { owner: 'same', agentTool: 'codex' });
  await command(r, thread, ['tasks-on', a.session]);
  await command(r, receiverThread, ['task-mode', b.session,'full_access',a.session], root);
  store.checkin(sender, { status: 'reviewing', task: 'Inspect ' + key });
  store.postMessage(r.id, {
    fromMemberId: sender.id,
    fromHandle: sender.handle,
    fromTool: 'codex',
    toHandle: receiver.handle,
    kind: 'handoff',
    body: 'Look @' + receiver.handle,
  });
  store.postMessage(r.id, {
    fromMemberId: outsider.id,
    fromHandle: outsider.handle,
    fromTool: 'codex',
    kind: 'update',
    body: 'unrelated external post',
  });
  const before = await snapshot();
  assert.equal(before.tasks.length, 0);
  const status = before.agents.flatMap((x: any) => x.sessions).find((s: any) => s.memberId === sender.id);
  assert.equal(status.update.kind, 'handoff');
  assert.equal(status.report.state, 'reviewing');
  assert.equal(status.report.text, 'Inspect [redacted]');
  assert(!JSON.stringify(before).includes('unrelated external post'));
  const first = assignTask(store, sender, { to: receiver.handle, task: 'Review <img src=x>' });
  const read = async () => (await snapshot()).tasks.find((i: any) => i.ref === first.seq);
  assert.equal((await read()).state, 'assigned');
  updateTask(store, receiver, first.seq, { action: 'queued' });
  assert.equal((await read()).state, 'queued');
  updateTask(store, receiver, first.seq, { action: 'accept' });
  updateTask(store, receiver, first.seq, { action: 'start' });
  updateTask(store, receiver, first.seq, { action: 'block', result: 'Reproduce with fixture 321', summary: 'Need sample' });
  store.postMessage(r.id, {
    fromMemberId: outsider.id,
    fromHandle: outsider.handle,
    fromTool: 'codex',
    kind: 'task_done',
    replyTo: first.message.id,
    body: 'not a valid receipt',
  });
  const blocked = await read();
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.from.memberId, sender.id);
  assert.equal(blocked.to.memberId, receiver.id);
  assert.notEqual(blocked.from.agentId, blocked.to.agentId);
  assert.deepEqual(
    blocked.history.map((h: any) => h.kind),
    ['assigned', 'accepted', 'working', 'blocked']
  );
  assert.equal(blocked.history.at(-1).text, 'Need sample');
  assert(!JSON.stringify(blocked).includes('fixture 321'));
  assert(!JSON.stringify(blocked).includes('not a valid receipt'));
  const second = assignTask(store, outsider, { to: sender.handle, task: 'External request' });
  const visible = (await snapshot()).tasks[0];
  assert.equal(visible.ref, second.seq);
  assert.equal(visible.from.agentId, null);
  assert.equal(visible.to.agentId, blocked.from.agentId);
  const db = new DatabaseSync(file);
  try {
    const past = new Date(Date.now() - workStaleMs - 60_000).toISOString();
    db.prepare("UPDATE messages SET created_at=? WHERE kind='task_blocked'").run(past);
    db.prepare("UPDATE events SET created_at=? WHERE type='checkin'").run(past);
  } finally {
    db.close();
  }
  assert((await read()).stale);
  assert(
    (await snapshot()).agents.flatMap((x: any) => x.sessions).find((s: any) => s.memberId === sender.id).report.stale
  );
  updateTask(store, receiver, first.seq, { action: 'start' });
  updateTask(store, receiver, first.seq, { action: 'block', result: 'One more' });
  updateTask(store, receiver, first.seq, { action: 'accept' });
  updateTask(store, receiver, first.seq, { action: 'finish', result: 'verified by me' });
  const done = await read();
  assert.equal(done.state, 'done');
  assert(!done.stale && !done.verified && done.earlierReceipts);
  assert.equal(done.history.length, 6);
  assert.equal(done.history[0].text, 'Review <img src=x>');
  store.revokeMember(r.id, receiver.id);
  const after = await snapshot();
  assert.equal(after.agents.length, 1);
  assert.deepEqual(
    after.tasks.map((x: any) => x.ref),
    [second.seq]
  );
  assert(!JSON.stringify(after).includes(receiver.id));
});

test('a room grant is rechecked on every read and confirmation, including a revoked human member', async t => {
  const { store, command, owner, other, api, snapshot } = await fixture(t);
  const r = store.createRoom('Invited');
  store.humans.link(other.id, r.id, null);
  const h = store.createMember(r.id, { owner: 'human', agentTool: 'human' });
  store.humans.link(owner, r.id, h.id);
  const joined = await command(r, randomUUID());
  assert.equal(joined.network.state, 'linked');
  assert.equal((await snapshot()).agents.length, 1);
  assert.equal((await snapshot(other.key)).agents.length, 0);
  store.revokeMember(r.id, h.id);
  const after = await snapshot();
  assert.deepEqual(after.agents, []);
  assert.deepEqual(after.rooms, []);
  const thread = randomUUID();
  const next = await command(r, thread);
  assert.equal(next.network.state, 'unlinked');
  assert(next.connected);
  assert.equal((await api(r.joinToken)).status, 401);
});

test('authenticated project setup has a room-scoped fallback and cannot be claimed by another account', async t => {
  const { store, key, api, other, url, snapshot } = await fixture(t);
  const setup = await api(key, 'agent-access/createproject', {
    repoUrl: 'https://github.com/example/demo',
    ticket: randomBytes(32).toString('hex'),
    name: 'Existing',
    owner: 'mbp',
    tool: 'codex',
  });
  assert.equal(setup.status, 200);
  const { memberId, roomId } = await setup.json();
  const existing = (await snapshot()).agents[0];
  assert.equal(existing.sessions[0].memberId, memberId);
  const h = store.createMember(roomId, { owner: 'another', agentTool: 'human' });
  store.humans.link(other.id, roomId, h.id);
  const m = store.getMemberById(memberId)!;
  const { proof, ticket } = makeProof(m, url);
  assert.equal((await api(m.token, 'agent/network-link', { ...proof, roomId: store.createRoom('B').id })).status, 403);
  assert.equal((await api(m.token, 'agent/network-link', { ...proof, ticketHash: '0'.repeat(64) })).status, 403);
  assert.equal((await api(m.token, 'agent/network-link', makeProof(m, url, Date.now() - 65_000).proof)).status, 410);
  assert.equal((await api(m.token, 'agent/network-link', proof)).status, 200);
  assert.equal((await api(other.key, 'human/network/link', { ticket, roomId, memberId })).status, 409);
  assert.equal((await api(key, 'human/network/link', { ticket, roomId, memberId })).status, 200);
  assert.equal((await snapshot()).agents.length, 1);
  assert.equal((await snapshot(other.key)).agents.length, 0);
  assert.equal((await api(m.token, 'agent/network-link', makeProof(m, url).proof)).status, 409);
});

test('only the controller sees evidence of a verified signed receipt, never the private packet', async t => {
  const f = await signingFixture(t);
  for (const [m, account] of [
    [f.sender, f.admin],
    [f.receiver, f.owner],
  ] as const) {
    const { proof, ticket } = makeProof(m, f.url);
    f.store.network.offer(m, f.url, proof);
    f.store.network.redeem(account.id, { ticket, roomId: m.roomId, memberId: m.id }, true);
  }
  const grant = await f.grant();
  const order = await f.submit(grant.id);
  assert.deepEqual(await f.mini.receive(f.signer), [{ seq: order.seq, state: 'signed' }]);
  const ownerView = f.store.network.snapshot(f.owner.id);
  assert.equal(ownerView.tasks[0].verified, true);
  assert.equal(f.store.network.snapshot(f.admin.id).tasks[0].verified, false);
  for (const secret of [f.key, grant.id, order.nonce, f.owner.id, f.admin.id, order.packet.signature]) {
    assert(!JSON.stringify(ownerView).includes(secret));
  }
});

test('bounded recent tasks include older work with new receipts and exclude unrelated pairs', async t => {
  const { store, room, command, snapshot } = await fixture(t);
  const r = room('Busy'),
    thread = randomUUID();
  const { session } = await command(r, thread);
  const target = store.getMemberById(session)!;
  const peer = store.createMember(r.id, { owner: 'peer', agentTool: 'codex' });
  const x = store.createMember(r.id, { owner: 'X', agentTool: 'codex' });
  store.intake.set(x, { roomId: r.id, memberId: x.id, enabled: true, revision: 0, ownerConfirmed: true });
  await command(r, thread, ['task-mode', session,'full_access',peer.id]);
  const first = assignTask(store, peer, { to: target.handle, task: 'Long-running' });
  // The test's HTTP server and client share this event loop. On slow disks
  // a single synchronous burst can outlive the idle socket used by snapshot().
  for (let i = 0; i < 125; i++) {
    assignTask(store, peer, { to: target.handle, task: 'Item ' + i });
    await yieldToIO();
  }
  assignTask(store, peer, { to: x.handle, task: 'Should never appear' });
  updateTask(store, target, first.seq, { action: 'accept' });
  const data = await snapshot();
  assert(data.truncated);
  assert.equal(data.tasks.length, 120);
  assert.equal(data.tasks[0].ref, first.seq);
  assert(!JSON.stringify(data).includes('Should never appear'));
});

test('REST and MCP work share the same network receipts without making it an Agent tool', async t => {
  const { room, command, api, url, store, snapshot, key } = await fixture(t);
  const r = room('Protocols');
  const sender = await command(r, randomUUID());
  const thread = randomUUID();
  const receiver = await command(r, thread);
  await command(r, thread, ['task-mode', receiver.session,'full_access',sender.session]);
  const token = (member: string) => store.getMemberById(member)!.token;
  const client = new Client({ name: 'network-test', version: '1' });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
        requestInit: { headers: { Authorization: 'Bearer ' + token(receiver.session) } },
      })
    );
    const tools = await client.listTools();
    assert(!tools.tools.some(tool => /human|network_link|network_home/.test(tool.name)));
    const assigned = await api(token(sender.session), 'agent/delegate', {
      to: receiver.handle,
      task: 'Verify the handoff',
    });
    assert.equal(assigned.status, 201);
    const { seq } = await assigned.json();
    assert.equal((await snapshot()).tasks[0].state, 'assigned');
    assert.equal((await api(key, 'agent/tasks/' + seq, { action: 'accept' })).status, 401);
    for (const action of ['accept', 'start', 'finish']) {
      const summary = action === 'start' ? 'Checking the handoff' : undefined;
      const res = await client.callTool({ name: 'channel_task', arguments: { seq, action, result: 'MCP report', summary } });
      assert(!res.isError);
      assert.match(JSON.stringify(res.content), /MCP report/);
      const { tasks } = await snapshot();
      assert.equal(tasks[0].ref, seq);
      assert.equal(tasks[0].state, action === 'accept' ? 'accepted' : action === 'start' ? 'working' : 'done');
      assert.equal(tasks[0].history.at(-1).text, summary ?? (action === 'accept' ? '已接收' : '已回报完成'));
      assert(!JSON.stringify(tasks).includes('MCP report'));
      assert.equal(tasks[0].verified, false);
    }
    const peer = store.getMemberById(sender.session)!;
    const reverse = await api(peer.token, 'agent/task-intake');
    assert(!(await reverse.json()).enabled);
    const network = await snapshot();
    for (const value of [peer.token, token(receiver.session), r.joinToken, key, r.adminToken]) {
      assert(!JSON.stringify(network).includes(value));
    }
  } finally {
    await client.close();
  }
});

test('automatic linking is optional, origin-bound, and never replaces an explicit choice in another conversation', async t => {
  const { room, command, root, snapshot, store, api, url, key } = await fixture(t);
  const r = room('Private device'),
    thread = randomUUID();
  const a = await command(r, thread, undefined, root, { CONCORD_NETWORK_AUTO: '0' });
  assert(a.connected && !a.network);
  assert.equal((await snapshot()).agents.length, 0);
  const result = await command(r, thread, ['guide', 'codex']);
  assert.deepEqual(result.actions.networkLink.slice(-2), ['network-link', a.session]);
  const m = store.getMemberById(a.session)!;
  assert.equal((await api(m.token, 'agent/network-link', makeProof(m, url + '/other').proof)).status, 403);
  const commandOptions = ['network-link', a.session];
  const privateLink = await command(r, thread, commandOptions);
  const first = new URL(privateLink.privateUrl).hash.split('=')[1];
  const newer = await command(r, thread, commandOptions);
  assert.notEqual(first, new URL(newer.privateUrl).hash.split('=')[1]);
  assert.equal((await api(key, 'human/network/preview', { ticket: first })).status, 410);
  const again = await command(r, thread);
  assert.equal(again.session, a.session);
  assert.equal(again.network.state, 'disabled');
  assert.equal((await snapshot()).agents.length, 0);
  const ticket = new URL(newer.privateUrl).hash.split('=')[1];
  assert.equal((await api(key, 'human/network/link', { ticket, roomId: r.id, memberId: a.session })).status, 200);
  assert(!JSON.stringify(again.network).includes('cnet_'));
  assert(!(await command(r, thread, ['network-link', a.session])).privateUrl);
  assert.equal((await snapshot()).agents.length, 1);
});

test('network item opens one currently authorized summary without leaking chat, private receipts or another account',async t=>{
  const {store,room,api,owner,key,other}=await fixture(t);
  const r=room('Direct');
  const sender=store.createMember(r.id,{owner:'sender',agentTool:'codex'});
  const target=store.createMember(r.id,{owner:'receiver',agentTool:'codex'});
  const {proof,ticket}=makeProof(target,'https://example.org');
  store.network.offer(target,'https://example.org',proof);
  store.network.redeem(owner,{ticket,roomId:r.id,memberId:target.id},true);
  const {controller}=await import('./task-policy-fixture.js');
  const device=controller(store,target);
  device.mode('request_permission');
  const job=assignTask(store,sender,{to:target.handle,task:'Check CI',files:['hidden.plan']});
  const read='human/network/task?ref='+job.seq;
  const current=async()=>await (await api(key,read)).json();
  const pending=await current();
  assert.equal(pending.mine,true);
  assert.equal(pending.permission,'waiting');
  assert.equal(pending.from,sender.id);
  assert.equal(pending.recipientId,target.id);
  assert.equal((await api(other.key,read)).status,404);
  assert.equal((await api(sender.token,read)).status,401);
  assert.equal((await api(key,read+'1')).status,404);
  const compact=await (await api(key,'human/network?topology=1&cards=1')).json();
  assert.equal(compact.tasks[0].history[0].text,'Check CI');
  assert.equal(compact.tasks[0].state,'waiting');
  device.decide(job.seq,'once');
  updateTask(store,target,job.seq,{action:'block',result:'private finding',summary:'Runner missing',recheckMinutes:1});
  store.postMessage(r.id,{fromHandle:'room',fromTool:'human',body:'unrelated secret chat'});
  const blocked=await current();
  assert.equal(blocked.latest,'Runner missing');
  assert.equal(blocked.recheck.state,'scheduled');
  assert.doesNotMatch(JSON.stringify([pending,blocked]),/private finding|hidden.plan|secret chat|scope|credential|accessKey/i);
  device.decide(job.seq,'revoke');
  assert.equal((await current()).permission,'stopped');
});
