import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ChannelStore } from '../src/store.js';
import { createChannelServer } from '../src/server.js';
import type { Room, Member } from '../src/types.js';
import { listenSession, run } from '../scripts/connect.mjs';

const save = (f: string, v: unknown) => writeFileSync(f, JSON.stringify(v) + '\n', { mode: 0o600 });
const read = (f: string) => JSON.parse(readFileSync(f, 'utf8'));
const conversation = () => 'ses_' + randomUUID().replaceAll('-', '');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
async function until(predicate: () => boolean) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > 6000) assert.fail('Listener did not finish restoring the private network');
    await delay(20);
  }
}

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'legacy-network-')),
    mbp = join(root, 'one'),
    mini = join(root, 'two');
  const store = new ChannelStore(':memory:', undefined, true);
  const server = createChannelServer({ store, port: 0 });
  const { url } = await server.start();
  const { humanKey } = await run(['human', 'new'], {}, mbp, url);
  const person = store.humans.resolve(humanKey)!;
  const other = store.humans.create({ name: 'Room admin' });
  const room = (name = 'A') => {
    const r = store.createRoom(name);
    store.humans.link(person, r.id, null);
    return r;
  };
  const a = room(),
    b = room('B'),
    c = room('C');
  const post = (key: string, path: string, body: object, headers = {}) =>
    fetch(url + '/api/' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key, ...headers },
      body: JSON.stringify(body),
    });
  const snapshot = () => store.network.snapshot(person);
  const entries = () => snapshot().agents.flatMap(a => a.sessions);
  // A pre-network, pre-intake session has only a member credential and a
  // listener file. No controller, new registration or live CLI thread.
  const old = (home: string, r: Room, threadId = conversation(), member?: Member) => {
    const m = member || store.createMember(r.id, { owner: 'agent', agentTool: 'opencode' });
    const project = hash(r.id + threadId).slice(0, 24),
      dir = join(home, '.concord', 'hosted', project);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const config = join(dir, m.id + '.listener.json'),
      file = join(dir, m.id + '.json'),
      lock = join(dir, m.id + '.pid');
    const binding = {
      base: url,
      adapter: 'opencode',
      threadId,
      roomId: r.id,
      enabled: true,
      cursor: store.getLatestEventSeq(r.id),
      handle: m.handle,
    };
    save(file, { roomId: r.id, accessKey: m.token });
    save(config, binding);
    const runListener = () => {
      save(lock, { pid: process.pid });
      const active = listenSession(dir, m.id);
      return async () => {
        save(config, { ...binding, enabled: false });
        await active;
      };
    };
    return { m, config, file, lock, binding, dir, runListener };
  };
  const batch = async (home = mini, env = {}, renew = false) =>
    run(['network-recover', ...(renew ? ['--replace'] : [])], env, home, url);
  const ticket = (response: any) => {
    const link = new URL(response.privateUrl);
    assert.equal(link.origin, url);
    assert.equal(link.pathname, '/');
    assert.match(link.hash, /^#network-batch=cnet_[\w-]{43}$/);
    return link.hash.split('=')[1];
  };
  t.after(async () => {
    await server.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { store, url, mbp, mini, person, other, humanKey, a, b, c, old, post, entries, snapshot, batch, ticket };
}

test('old listeners restore without returning to a chat, changing intake, or creating new members or messages', async t => {
  const { mbp, a, b, old, store, snapshot, entries } = await fixture(t);
  const thread = conversation();
  const first = old(mbp, a, thread),
    second = old(mbp, b, thread);
  const before = [a, b].map(r => store.getLatestEventSeq(r.id));
  const tokenFiles = [first, second].map(x => readFileSync(x.file));
  const stops = [first.runListener(), second.runListener()];
  try {
    await until(
      () => entries().length === 2 && [a, b].every(r => store.listPublicMembers(r.id)[0]?.listeningForMentions)
    );
    const home = snapshot();
    assert.equal(home.agents.length, 1);
    assert.equal(home.tasks.length, 0);
    assert.equal(home.agents[0].sessions.length, 2);
    assert(!JSON.stringify(home).includes(thread));
    assert.deepEqual(
      [a, b].map(r => store.getLatestEventSeq(r.id)),
      before
    );
    for (const [i, item] of [first, second].entries()) {
      assert.deepEqual(readFileSync(item.file), tokenFiles[i]);
      assert.deepEqual(read(item.config), item.binding);
      assert(!store.intake.allowed(item.m.roomId, item.m.id));
      assert.equal(store.listPublicMembers(item.m.roomId).length, 1);
    }
  } finally {
    await Promise.all(stops.map(stop => stop()));
  }
});

test('an old account-created project can anchor its other room without a local Human Key', async t => {
  const { mini, a, humanKey, store, post, old, entries, snapshot } = await fixture(t);
  const response = await post(humanKey, 'agent-access/createproject', {
    name: 'Project',
    repoUrl: 'https://github.com/example/repo',
    owner: 'starter',
    tool: 'opencode',
    ticket: randomBytes(32).toString('hex'),
  });
  const { roomId, memberId } = await response.json();
  const thread = conversation();
  const one = old(mini, store.getRoom(roomId)!, thread, store.getMemberById(memberId)!);
  const two = old(mini, a, thread);
  const stop = one.runListener();
  let next;
  try {
    await until(() => snapshot().agents[0]?.id.startsWith('agent_'));
    next = two.runListener();
    await until(() => entries().length === 2);
    assert.equal(snapshot().agents.length, 1);
    assert.equal(
      readdirSync(join(mini, '.concord')).some(f => f.startsWith('human-')),
      false
    );
  } finally {
    await stop();
    await next?.();
  }
});

test('a remote machine without proof stays unlinked. One private batch can select old rooms and exclude siblings', async t => {
  const { mini, a, b, c, old, entries, snapshot, batch, ticket, post, humanKey, store, other } = await fixture(t);
  const thread = conversation(),
    one = old(mini, a, thread),
    two = old(mini, b, thread),
    three = old(mini, c);
  const stop = one.runListener();
  try {
    await until(() => !!store.listPublicMembers(a.id)[0]?.listeningForMentions);
    await delay(80);
    assert.deepEqual(entries(), []);
  } finally {
    await stop();
  }
  // Stop the test worker without withdrawing the owner's original consent.
  save(one.config, one.binding);
  const original = [one, two, three].map(x => read(x.config));
  const result = await batch();
  assert.equal(result.state, 'pending');
  assert.equal(result.count, 3);
  const value = ticket(result);
  for (const secret of [one.m.token, two.m.token, thread, one.file, one.m.id, humanKey]) {
    assert(!JSON.stringify(result).includes(secret));
  }
  const preview = 'human/network/batch-preview',
    apply = 'human/network/batch-link';
  assert.equal((await post(other.key, preview, { ticket: value })).status, 410);
  assert.equal((await post(one.m.token, preview, { ticket: value })).status, 401);
  assert.equal((await post(a.adminToken, preview, { ticket: value })).status, 401);
  const view = await (await post(humanKey, preview, { ticket: value })).json();
  assert.deepEqual(
    view.members.map((m: any) => m.memberId),
    [one.m.id, two.m.id, three.m.id]
  );
  assert(!JSON.stringify(view).includes(value));
  assert(!JSON.stringify(view).includes(thread));
  assert.deepEqual(entries(), []);
  const members = [
    { memberId: one.m.id, roomId: a.id },
    { memberId: three.m.id, roomId: c.id },
  ];
  const auth = { ticket: value, members };
  assert.equal((await post(humanKey, apply, { ticket: value, members: [] })).status, 400);
  assert.equal(
    (await post(humanKey, apply, { ticket: value, members: [{ memberId: one.m.id, roomId: c.id }] })).status,
    410
  );
  const replies = await Promise.all([post(humanKey, apply, auth), post(humanKey, apply, auth)]);
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 410]);
  assert.equal((await replies.find(r => r.ok)!.json()).linked, 2);
  assert.equal((await post(humanKey, preview, { ticket: value })).status, 410);
  assert.equal(snapshot().agents.length, 2);
  assert.deepEqual(
    [one, two, three].map(x => read(x.config)),
    original
  );
  assert.equal(store.intake.allowed(a.id, one.m.id), false);
  assert(!JSON.stringify(store.joinSnapshot(a.id)).includes(value));
  const again = two.runListener();
  try {
    await until(() => !!store.listPublicMembers(b.id)[0]?.listeningForMentions);
    await delay(90);
    assert(!entries().some(x => x.memberId === two.m.id));
  } finally {
    await again();
  }
  save(two.config, two.binding);
  const retry = await batch();
  assert.equal(retry.state, 'linked');
  assert.equal(retry.linked, 2);
  assert.equal(retry.deferred, 1);
  assert.equal(retry.privateUrl, undefined);
  assert.equal((await batch(mini, {}, true)).deferred, 1);
  assert.equal(snapshot().agents.length, 2);
  assert.equal(entries().length, 2);
});

test('room owner and teammate names do not confer ownership, even with a saved room admin key', async t => {
  const { mini, old, a, b, c, entries, batch, ticket, post, humanKey, store } = await fixture(t);
  const good = old(mini, a),
    other = old(mini, b),
    disabled = old(mini, c);
  save(join(good.dir, 'room.json'), { roomId: a.id, adminToken: a.adminToken });
  save(other.file, { ...read(other.file), taskBinding: { ...other.binding, threadId: conversation() } });
  save(disabled.file, { ...read(disabled.file), networkAuto: false });
  const wrong = old(mini, a);
  save(wrong.config, { ...wrong.binding, base: 'https://other.example' });
  const unsafe = old(mini, b);
  save(unsafe.config, { ...unsafe.binding, roomId: c.id });
  const missing = old(mini, c);
  rmSync(missing.config);
  const revoked = old(mini, b);
  store.revokeMember(b.id, revoked.m.id);
  if (process.platform !== 'win32') {
    const copied = old(mini, c);
    rmSync(copied.config);
    symlinkSync(disabled.config, copied.config);
  }
  const stop = good.runListener();
  try {
    await until(() => !!store.listPublicMembers(a.id).find(m => m.id === good.m.id)?.listeningForMentions);
    await delay(85);
    assert.deepEqual(entries(), []);
  } finally {
    await stop();
  }
  save(good.config, good.binding);
  assert.equal((await batch(mini, { CONCORD_NETWORK_AUTO: '0' })).state, 'disabled');
  const result = await batch();
  assert.equal(result.count, 1);
  const view = await (await post(humanKey, 'human/network/batch-preview', { ticket: ticket(result) })).json();
  assert.deepEqual(
    view.members.map((m: any) => m.memberId),
    [good.m.id]
  );
  assert.equal(store.getLatestEventSeq(a.id), wrong.binding.cursor);
  assert.deepEqual(entries(), []);
});

test('a renewed batch invalidates the first, role or membership loss hides affected records and the final commit is exclusive', async t => {
  const { mini, old, a, b, c, entries, batch, ticket, post, humanKey, store, person, other, url } = await fixture(t);
  const one = old(mini, a),
    two = old(mini, b),
    three = old(mini, c);
  const member = store.createMember(a.id, { owner: 'alternative', agentTool: 'human' });
  store.humans.link(other.id, a.id, member.id);
  const wide = store.createRoom('Another workspace');
  store.humans.link(other.id, wide.id, null);
  const guest = store.createMember(wide.id, { owner: 'guest', agentTool: 'human' });
  store.humans.link(person, wide.id, guest.id);
  const four = old(mini, wide);
  const route = 'human/network/batch-preview',
    commit = 'human/network/batch-link';
  const first = ticket(await batch());
  const retried = await batch();
  assert.equal(ticket(retried), first);
  assert.equal(retried.reused, true);
  const second = ticket(await batch(mini, {}, true));
  assert.notEqual(first, second);
  assert.equal((await post(humanKey, route, { ticket: first })).status, 410);
  const otherView = await (await post(other.key, route, { ticket: second })).json();
  assert.deepEqual(
    otherView.members.map((m: any) => m.memberId),
    [one.m.id, four.m.id]
  );
  const cookie = { Cookie: 'concord-human=' + store.humans.start(person) };
  assert.equal((await post(person, route, { ticket: second }, cookie)).status, 403);
  const view = await (await post(person, route, { ticket: second }, { ...cookie, Origin: url })).json();
  assert.equal(view.members.length, 4);
  store.revokeMember(a.id, one.m.id);
  store.revokeMember(wide.id, guest.id);
  const newDevice = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x!;
  store.intake.bind(two.m, newDevice);
  const members = view.members.map(({ roomId, memberId }: any) => ({ roomId, memberId }));
  const applied = await post(humanKey, commit, { ticket: second, members });
  assert.equal(applied.status, 200);
  assert.equal((await applied.json()).linked, 1);
  assert.deepEqual(
    entries().map(s => s.memberId),
    [three.m.id]
  );
  assert.equal((await post(other.key, commit, { ticket: second, members })).status, 410);
});

test('a stale local account or a changed device cannot reassign a verified identity', async t => {
  const { mini, old, a, b, entries, batch, ticket, post, humanKey, store, other, url } = await fixture(t);
  const thread = conversation();
  const one = old(mini, a, thread);
  const initial = await batch();
  const linked = await post(humanKey, 'human/network/batch-link', {
    ticket: ticket(initial),
    members: [{ roomId: a.id, memberId: one.m.id }],
  });
  assert.equal(linked.status, 200);
  const another = store.createMember(b.id, { owner: 'other', agentTool: 'human' });
  store.humans.link(other.id, b.id, another.id);
  const two = old(mini, b, thread);
  const file = join(mini, '.concord', 'human-' + hash(url).slice(0, 24) + '.json');
  save(file, { key: other.key });
  const stop = two.runListener();
  try {
    await until(() => !!store.listPublicMembers(b.id).find(m => m.id === two.m.id)?.listeningForMentions);
    await delay(100);
    assert.equal(entries().length, 1);
    assert.equal(store.network.snapshot(other.id).agents.length, 0);
    assert(!(await batch()).privateUrl);
  } finally {
    await stop();
  }
});

test('a one-member account permit is ephemeral and cannot substitute for a member, an intake key or another room', async t => {
  const { a, b, old, mini, post, humanKey, url, entries, store, person } = await fixture(t);
  const one = old(mini, a),
    two = old(mini, b);
  const pair = generateKeyPairSync('ed25519'),
    device = generateKeyPairSync('ed25519');
  const publicKey = pair.publicKey.export({ format: 'jwk' }).x!;
  store.intake.bind(one.m, device.publicKey.export({ format: 'jwk' }).x!);
  const subject = { memberId: one.m.id, roomId: a.id, publicKey };
  const response = await post(humanKey, 'human/network/permit', subject);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(Object.keys(data), ['permit']);
  assert(!JSON.stringify(data).includes(person));
  assert.equal((await post(one.m.token, 'human/network/permit', subject)).status, 401);
  const path = 'agent/network-resume';
  const signResume = (m: Member, permit: string, withDevice = true, issuedAt = Date.now()) => {
    const fields = { roomId: m.roomId, memberId: m.id, publicKey, permit, issuedAt, service: url };
    const bytes = (purpose: string) =>
      Buffer.from(
        JSON.stringify([
          'concord.admission.v1',
          purpose,
          Object.keys(fields)
            .sort()
            .map(name => [name, fields[name as keyof typeof fields]]),
        ])
      );
    return {
      ...fields,
      signature: sign(null, bytes('network-resume'), pair.privateKey).toString('base64url'),
      ...(withDevice && {
        deviceSignature: sign(null, bytes('network-resume-device'), device.privateKey).toString('base64url'),
      }),
    };
  };
  const packet = signResume(one.m, data.permit);
  assert.equal((await post(one.m.token, path, signResume(one.m, data.permit, false))).status, 403);
  assert.equal((await post(two.m.token, path, signResume(two.m, data.permit))).status, 403);
  assert.equal((await post(one.m.token, path, signResume(one.m, data.permit, true, Date.now() - 61000))).status, 410);
  assert.equal(
    (await post(one.m.token, 'agent/network-recovery', { ...packet, ticketHash: hash('wrong') })).status,
    403
  );
  assert.equal((await post(a.adminToken, path, packet)).status, 403);
  assert.equal(
    (await post(one.m.token, path, { ...packet, publicKey: device.publicKey.export({ format: 'jwk' }).x })).status,
    403
  );
  assert.equal(entries().length, 0);
  assert.equal((await post(one.m.token, path, packet)).status, 200);
  assert.equal((await post(one.m.token, path, packet)).status, 403);
  assert.equal(entries().length, 1);
});

test('a paused or opted-out worker never starts an association and transient failures do not pause message delivery', async t => {
  const { mbp, a, b, c, old, store, entries } = await fixture(t);
  const paused = old(mbp, a);
  save(paused.config, { ...paused.binding, enabled: false });
  const off = old(mbp, b);
  save(off.file, { ...read(off.file), networkAuto: false });
  const broken = old(mbp, c);
  const fetcher = globalThis.fetch;
  const reviews: string[] = [], permits: string[] = [];
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const listening = () =>
    !!store.listPublicMembers(c.id)[0]?.listeningForMentions &&
    !!store.listPublicMembers(b.id)[0]?.listeningForMentions;
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith('/api/agent/network-review')) {
      reviews.push(JSON.parse(String(init?.body)).memberId);
      const response = await fetcher(input, init);
      // Listening and association progress independently. Force the order
      // observed on Windows without sleeping or changing the client.
      await pending;
      return response;
    }
    if (String(input).endsWith('/api/human/network/permit')) {
      permits.push(JSON.parse(String(init?.body)).memberId);
      throw new Error('temporary offline');
    }
    return fetcher(input, init);
  };
  const stops = [paused.runListener(), off.runListener(), broken.runListener()];
  try {
    await until(() => reviews.length > 0 && listening());
    assert.equal(permits.length, 0);
    release();
    await until(() => permits.length > 0 && listening());
    assert.equal(read(broken.config).enabled, true);
    assert.equal(read(paused.config).enabled, false);
    assert.equal(read(off.file).networkAuto, false);
    assert.equal(entries().length, 0);
  } finally {
    release();
    try { await Promise.all(stops.map(stop => stop())); }
    finally { globalThis.fetch = fetcher; }
  }
  assert.deepEqual(reviews, [broken.m.id]);
  assert.deepEqual(permits, [broken.m.id]);
});

test('a removed original member cannot silently authorize a sibling without another live owner proof', async t => {
  const { mini, a, b, old, entries, batch, ticket, post, humanKey, store } = await fixture(t);
  const thread = conversation();
  const one = old(mini, a, thread);
  const origin = ticket(await batch());
  const confirm = await post(humanKey, 'human/network/batch-link', {
    ticket: origin,
    members: [{ memberId: one.m.id, roomId: a.id }],
  });
  assert.equal(confirm.status, 200);
  store.revokeMember(a.id, one.m.id);
  const two = old(mini, b, thread);
  let done = false;
  const original = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    const result = await original(input, options);
    if (String(input).endsWith('/api/agent/network-resume')) done = true;
    return result;
  };
  const stop = two.runListener();
  try {
    await until(() => done);
    assert.deepEqual(entries(), []);
  } finally {
    globalThis.fetch = original;
    await stop();
  }
});

test('pausing while an account proof is in flight prevents the auto-link commit', async t => {
  const { mbp, a, old, entries } = await fixture(t);
  const one = old(mbp, a);
  const original = globalThis.fetch;
  let attempts = 0,
    activated = false;
  globalThis.fetch = async (input, options) => {
    if (String(input).endsWith('/api/agent/network-resume')) attempts++;
    const result = await original(input, options);
    if (String(input).endsWith('/api/human/network/permit')) {
      save(one.config, { ...one.binding, enabled: false });
      activated = true;
    }
    return result;
  };
  const stop = one.runListener();
  try {
    await until(() => activated);
  } finally {
    globalThis.fetch = original;
    await stop();
  }
  assert.equal(attempts, 0);
  assert.deepEqual(entries(), []);
});

test('batch expiration is enforced by the server and leaves intake and room grants alone', async t => {
  const { mini, a, old, batch, ticket, post, humanKey, store, entries, person } = await fixture(t);
  const first = old(mini, a);
  const initial = store.humans.rooms(person);
  const link = await batch();
  const value = ticket(link);
  const now = Date.now;
  try {
    Date.now = () => link.expiresAt;
    assert.throws(() => store.network.recover(person, { ticket: value }, false), /link_unavailable/);
    assert.throws(
      () => store.network.recover(person, { ticket: value, members: [{ memberId: first.m.id, roomId: a.id }] }, true),
      /link_unavailable/
    );
  } finally {
    Date.now = now;
  }
  assert.deepEqual(store.humans.rooms(person), initial);
  assert.equal(store.intake.allowed(a.id, first.m.id), false);
  assert.equal(entries().length, 0);
  assert.equal((await post(humanKey, 'human/network/preview', { ticket: value })).status, 410);
  await assert.rejects(run(['network-recover', first.m.id], {}, mini), /without arguments/);
  assert(!existsSync(first.lock));
});

const webMode = (f: Awaited<ReturnType<typeof fixture>>, member: Member, who = f.person) => {
  const subject = { roomId: member.roomId, memberId: member.id };
  const token = f.store.humans.start(who);
  const headers = { cookie: 'concord-human=' + token, origin: f.url };
  const call = (action: string, body = {}, override = {}) =>
    f.post(who, 'human/network/task-mode/' + action, { ...subject, ...body }, { ...headers, ...override });
  const readMode = async () => {
    const res = await call('read');
    assert.equal(res.status, 200);
    return res.json();
  };
  return { call, readMode, subject, headers, token };
};

test('web controls require a live account session, exact ownership, origin and a room grant', async t => {
  const f = await fixture(t);
  const { store, mbp, a, b, person, other, old, entries, post, humanKey, url } = f;
  const linked = old(mbp, a),
    lookalike = old(mbp, b);
  const external = store.createMember(a.id, { owner: 'same', agentTool: 'codex' });
  store.checkin(external, { task: 'public report from this room' });
  store.postMessage(a.id, {
    fromMemberId: external.id,
    fromTool: external.agentTool,
    fromHandle: external.handle,
    body: 'unrelated chat is not a public task',
  });
  const stop = linked.runListener();
  try {
    await until(() => entries().length === 1);
    const { readMode, call, subject, headers, token } = webMode(f, linked.m);
    const path = 'human/network/task-mode/read';
    for (const credential of [humanKey, a.adminToken, a.joinToken, linked.m.token, person + ':' + a.id]) {
      assert.notEqual((await post(credential, path, subject, headers)).status, 200);
    }
    assert.equal((await call('read', {}, { origin: 'https://other.invalid' })).status, 403);
    assert.equal((await call('read', {}, { origin: '' })).status, 403);
    assert.equal((await call('read', { memberId: external.id })).status, 403);
    assert.equal((await call('read', { roomId: b.id })).status, 403);
    assert.equal((await webMode(f, lookalike.m).call('read')).status, 403);
    assert.equal((await readMode()).mode, 'chat_only');
    const me = await fetch(url + '/api/board', {
      headers: { ...headers, Authorization: 'Bearer ' + person + ':' + a.id },
    });
    assert.deepEqual((await me.json()).myTaskModes, [{ memberId: linked.m.id, pendingMode: null }]);
    const admin = await fetch(url + '/api/board', { headers: { Authorization: 'Bearer ' + a.adminToken } });
    assert.equal((await admin.json()).myTaskModes, undefined);
    const snap = store.network.snapshot(person, true);
    assert.equal(snap.agents.length, 1);
    assert.equal(snap.peers?.find(p => p.memberId === external.id)?.handle, external.handle);
    assert.equal(snap.peers?.find(p => p.memberId === external.id)?.report?.text, 'public report from this room');
    assert(!JSON.stringify(snap).includes('unrelated chat'));
    assert(!JSON.stringify(snap).includes(linked.binding.threadId));
    const sameName = store.createMember(a.id, { owner: 'Peer', agentTool: 'human' });
    store.humans.link(other.id, a.id, sameName.id);
    assert.equal((await webMode(f, linked.m, other.id).call('read')).status, 403);
    store.humans.logout(token);
    assert.equal((await call('read')).status, 401);
    store.revokeMember(a.id, external.id);
    assert(!store.network.snapshot(person, true).peers?.some(m => m.memberId === external.id));
    store.revokeMember(a.id, linked.m.id);
    assert.equal((await webMode(f, linked.m).call('read')).status, 403);
  } finally {
    await stop();
  }
});

test('same session in two rooms stays one Agent but policy is per room and confirmed by the original listener', async t => {
  const f = await fixture(t);
  const { a, b, mbp, old, entries, store, snapshot } = f;
  const first = old(mbp, a),
    second = old(mbp, b, first.binding.threadId);
  const sender = store.createMember(a.id, { owner: 'sender', agentTool: 'codex' });
  const left = webMode(f, first.m),
    right = webMode(f, second.m);
  const stops = [first.runListener(), second.runListener()];
  try {
    await until(() => entries().length === 2);
    assert.equal(snapshot().agents.length, 1);
    const request = { revision: 0, mode: 'request_permission', trusted: [] };
    const saveResponse = await left.call('save', request);
    assert.equal(saveResponse.status, 200);
    assert.equal((await saveResponse.json()).pending, true);
    await until(() => store.intake.status(first.m).enabled);
    assert.equal(store.intake.status(first.m).deviceBound, true);
    assert.equal((await left.readMode()).pending, false);
    assert.equal((await right.readMode()).mode, 'chat_only');
    const choice = join(first.dir, first.m.id + '.intake.json');
    await until(() => existsSync(choice) && read(choice).enabled);
    assert.equal(read(choice).mode, 'request_permission');
    assert.equal((await left.call('save', request)).status, 409);
    const full = { revision: 1, mode: 'full_access', trusted: [sender.id] };
    assert.equal((await left.call('save', full)).status, 409);
    const review = await (await left.call('review', full)).json();
    assert.equal(review.selected[0].id, sender.id);
    const yes = await left.call('save', { ...full, confirmation: review.confirmation });
    assert.equal(yes.status, 200);
    await until(
      () => store.intake.policy(a.id, first.m.id).mode === 'full_access' && read(choice).mode === 'full_access'
    );
    const later = store.createMember(a.id, { owner: 'another', agentTool: 'codex' });
    store.intake.requireOpen(a.id, first.m.id, sender.id);
    assert.throws(() => store.intake.requireOpen(a.id, first.m.id, later.id), /sender_not_trusted/);
    assert.equal((await left.call('save', { ...full, confirmation: review.confirmation })).status, 409);
    await stops.shift()!();
    const stop = await left.call('save', { revision: 2, mode: 'chat_only', trusted: [] });
    assert.equal(stop.status, 200);
    assert.equal((await stop.json()).pending, true);
    assert.throws(() => store.intake.requireOpen(a.id, first.m.id, sender.id), /not_accepting_tasks/);
    assert.equal(read(first.config).enabled, false);
    assert.equal((await left.readMode()).pending, true);
    save(first.config, first.binding);
    stops.push(first.runListener());
    await until(() => !store.intake.pending(first.m) && !read(choice).webReceipt);
    assert.equal(read(choice).mode, 'chat_only');
    assert.equal(store.intake.status(first.m).enabled, false);
    assert.equal(store.intake.status(second.m).revision, 0);
  } finally {
    await Promise.all(stops.map(s => s()));
  }
});

test('full access binds confirmation to this browser, reviewed identities and unrevoked senders', async t => {
  const f = await fixture(t);
  const { store, a, b, mbp, entries, old, post } = f;
  const m = old(mbp, a),
    session = webMode(f, m.m),
    other = webMode(f, m.m);
  const first = store.createMember(a.id, { owner: 'one', agentTool: 'agy' });
  const second = store.createMember(a.id, { owner: 'two', agentTool: 'codex' });
  const stranger = store.createMember(b.id, { owner: 'one', agentTool: 'agy' });
  const human = store.createMember(a.id, { owner: 'A Person', agentTool: 'human' });
  const stop = m.runListener();
  await until(() => entries().length === 1);
  await stop();
  const full = { revision: 0, mode: 'full_access', trusted: [first.id] };
  for (const trusted of [[], [first.id, first.id], [m.m.id], [stranger.id], [human.id]]) {
    assert.equal((await session.call('review', { ...full, trusted })).status, 400);
  }
  const review = await (await session.call('review', full)).json();
  const approved = { ...full, confirmation: review.confirmation };
  assert.equal((await other.call('save', approved)).status, 409);
  assert.equal((await session.call('save', { ...approved, trusted: [second.id] })).status, 409);
  assert.equal((await session.call('save', approved)).status, 200);
  assert.equal((await session.readMode()).pending, true);
  assert.throws(() => store.intake.requireOpen(a.id, m.m.id, first.id), /not_accepting_tasks/);
  const fail = await post(m.m.token, 'agent/task-intake/ack', {
    ...full,
    ...session.subject,
    revision: 1,
    trusted: first.id,
    enabled: true,
    publicKey: generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x,
    signature: 'A'.repeat(86),
  });
  assert.equal(fail.status, 403);
  store.revokeMember(a.id, first.id);
  const stop2 = (() => {
    save(m.config, m.binding);
    return m.runListener();
  })();
  try {
    await until(() => store.isListening(m.m.id));
    assert.equal(store.intake.status(m.m).enabled, false);
    assert.equal((await session.call('review', { ...full, revision: 1 })).status, 400);
    assert.equal((await session.call('save', { mode: 'chat_only', trusted: [], revision: 1 })).status, 200);
    await until(() => !store.intake.pending(m.m));
  } finally {
    await stop2();
  }
});

test('a local task opt-out prevents a web upgrade while messages still reach the listener', async t => {
  const f = await fixture(t);
  const { store, a, mbp, entries, old } = f;
  const m = old(mbp, a);
  save(m.file, { ...read(m.file), tasksDisabled: true });
  const stop = m.runListener();
  try {
    await until(() => entries().length === 1);
    const w = webMode(f, m.m);
    const request = await w.call('save', { mode: 'request_permission', trusted: [], revision: 0 });
    assert.equal(request.status, 200);
    const cursor = join(m.dir, m.m.id + '.cursor.json');
    await until(() => read(cursor).cursor >= store.getLatestEventSeq(a.id) && store.isListening(m.m.id));
    assert.equal(store.intake.status(m.m).enabled, false);
    assert.equal((await w.readMode()).pending, true);
    assert.equal(read(m.config).enabled, true);
  } finally {
    await stop();
  }
});

test('room-wide browser review covers the roster, future members and signed device exclusions', async t => {
  const f = await fixture(t);
  const { a, store, old, mbp, entries } = f;
  const sender = store.createMember(a.id, { owner: 'Sender', agentTool: 'codex' });
  const blocked = store.createMember(a.id, { owner: 'Excluded', agentTool: 'agy' });
  const target = old(mbp, a);
  const stop = target.runListener();
  const ui = webMode(f, target.m);
  try {
    await until(() => entries().length === 1);
    const draft = { revision: 0, mode: 'full_access', trusted: [], excluded: [blocked.id] };
    const review = await (await ui.call('review', draft)).json();
    assert.equal(review.includesFuture, true);
    assert.deepEqual(
      review.selected.map((s: any) => s.id),
      [sender.id]
    );
    assert.equal(review.excluded[0].id, blocked.id);
    assert.equal((await ui.call('save', { ...draft, excluded: [], confirmation: review.confirmation })).status, 409);
    const recent = store.createMember(a.id, { owner: 'Joined', agentTool: 'dsh' });
    assert.equal((await ui.call('save', { ...draft, confirmation: review.confirmation })).status, 409);
    const approved = await (await ui.call('review', draft)).json();
    assert.equal((await ui.call('save', { ...draft, confirmation: approved.confirmation })).status, 200);
    await until(() => store.intake.status(target.m).enabled);
    const file = join(target.dir, target.m.id + '.intake.json');
    await until(() => existsSync(file) && read(file).enabled);
    assert.deepEqual(read(file).excluded, [blocked.id]);
    assert.deepEqual((await ui.readMode()).excluded, [blocked.id]);
    store.intake.requireOpen(a.id, target.m.id, recent.id);
    assert.throws(() => store.intake.requireOpen(a.id, target.m.id, blocked.id), /sender_not_trusted/);
    const future = store.createMember(a.id, { owner: 'Future', agentTool: 'codex' });
    store.intake.requireOpen(a.id, target.m.id, future.id);
    const clear = { ...draft, revision: 1, excluded: [] };
    const reset = await (await ui.call('review', clear)).json();
    assert.equal((await ui.call('save', { ...clear, confirmation: reset.confirmation })).status, 200);
    await until(() => store.intake.status(target.m).enabled && store.intake.status(target.m).revision === 2);
    store.intake.requireOpen(a.id, target.m.id, blocked.id);
  } finally {
    await stop();
  }
});

test('a lost successful link is read back using the original member and never resubmitted', async t => {
  const { mbp, a, old, batch, entries, store } = await fixture(t);
  const previous = old(mbp, a);
  const info = read(previous.file);
  const choices = store.intake.status(previous.m);
  const seq = store.getLatestEventSeq(a.id);
  const fetcher = globalThis.fetch;
  const requests: string[] = [];
  let suppress = true;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    requests.push(path);
    const result = await fetcher(url, init);
    if (suppress && path.endsWith('network-resume')) {
      suppress = false;
      assert.equal(result.status, 200);
      await result.text();
      throw Error('response lost');
    }
    return result;
  });
  assert.equal((await batch(mbp)).state, 'retry_later');
  assert.equal(entries().length, 1);
  requests.length = 0;
  const restored = await batch(mbp);
  assert.equal(restored.state, 'linked');
  assert.equal(restored.linked, 1);
  assert.deepEqual(requests, ['/api/agent/network-review']);
  assert.equal(store.getLatestEventSeq(a.id), seq);
  assert.deepEqual(read(previous.file), info);
  assert.deepEqual(store.intake.status(previous.m), choices);
  assert.deepEqual(read(previous.config), previous.binding);
});

test('losing the batch response reuses the original review, and cancellation survives new requests', async t => {
  const { mini, a, b, old, batch, ticket, post, humanKey, entries } = await fixture(t);
  old(mini, a);
  const paused = old(mini, b);
  save(paused.config, { ...paused.binding, enabled: false });
  const requests: string[] = [];
  const fetcher = globalThis.fetch;
  let first = true;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    requests.push(path);
    const result = await fetcher(url, init);
    if (first && path.endsWith('network-recovery')) {
      first = false;
      await result.text();
      throw Error('lost');
    }
    return result;
  });
  assert.equal((await batch()).state, 'retry_later');
  requests.length = 0;
  const pending = await batch();
  assert.equal(pending.count, 1);
  assert.equal(pending.reasons.paused, 1);
  assert.deepEqual(requests, ['/api/agent/network-review']);
  const body = { ticket: ticket(pending) };
  assert.equal((await post(humanKey, 'human/network/batch-cancel', body)).status, 200);
  assert.equal((await post(humanKey, 'human/network/batch-preview', body)).status, 410);
  assert.equal((await batch()).state, 'deferred');
  assert.equal((await batch(mini, {}, true)).state, 'deferred');
  assert.equal(read(paused.config).enabled, false);
  assert.deepEqual(entries(), []);
});

test('an old link cannot be re-used for a changed binding or a newly paused member', async t => {
  const { mini, a, b, old, batch, ticket, post, humanKey, entries } = await fixture(t);
  const first = old(mini, a), second = old(mini, b);
  const original = ticket(await batch());
  save(first.config, { ...first.binding, enabled: false });
  const changed = await batch();
  assert.equal(changed.state, 'selection_changed');
  assert.equal(changed.privateUrl, undefined);
  const path = 'human/network/batch-preview';
  assert.equal((await post(humanKey, path, { ticket: original })).status, 410);
  const next = await batch(mini, {}, true);
  assert.equal(next.count, 1);
  const preview = await (await post(humanKey, path, { ticket: ticket(next) })).json();
  assert.deepEqual(preview.members.map((m: Member) => m.memberId), [second.m.id]);
  save(second.config, { ...second.binding, threadId: conversation() });
  assert.equal((await batch()).state, 'selection_changed');
  assert.equal((await post(humanKey, path, { ticket: ticket(next) })).status, 410);
  assert.deepEqual(entries(), []);
});
