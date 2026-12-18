import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { ChannelStore } from '../src/store.js';
import { createChannelServer } from '../src/server.js';
import { run } from '../scripts/connect.mjs';

async function setup(t: TestContext) {
  const store = new ChannelStore(':memory:', undefined, true);
  const server = createChannelServer({ store, port: 0 });
  const { url } = await server.start();
  const room = store.createRoom('Existing', 'https://github.com/example/existing');
  const other = store.createRoom('Foreign');
  const agent = store.createMember(room.id, { owner: 'mbp', agentTool: 'codex' });
  const human = store.humans.create({ name: 'Ethan' });
  const stranger = store.humans.create({ name: 'Ethan' });
  const key = () => 'oc_' + randomBytes(16).toString('hex');
  const req = {
    action: 'request',
    roomId: room.id,
    memberId: agent.id,
    accessKey: agent.token,
    id: key(),
    device: 'MBP',
  };
  const post = async (token: string, body: object, owner = false) =>
    fetch(url + (owner ? '/api/room/owner-claim' : '/api/human/owner-claim'), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const review = { action: 'review', id: req.id };
  const approve = (code: string) => ({
    id: req.id,
    roomId: room.id,
    memberId: agent.id,
    account: human.id,
    ownerConfirmed: true,
    action: 'approve',
    code,
  });
  t.after(async () => {
    await server.stop();
    store.close();
  });
  return { store, url, room, agent, other, human, stranger, req, post, review, approve, key };
}

test('cross-device account link keeps the original room and its history and needs both independent proofs', async t => {
  const f = await setup(t);
  const { post, room, agent, other, human, stranger, req, review, approve, store } = f;
  const msg = store.postMessage(room.id, {
    fromHandle: agent.handle,
    fromTool: agent.agentTool,
    fromMemberId: agent.id,
    body: 'Preserve this',
  });
  const before = store.getLatestEventSeq(room.id);
  assert.equal((await post(agent.token, req)).status, 401);
  assert.equal((await post(human.key, { ...req, accessKey: room.adminToken })).status, 400);
  assert.equal((await post(human.key, { ...req, roomId: other.id })).status, 403);
  const issue = await (await post(human.key, req)).json();
  assert.equal(issue.state, 'pending');
  assert.equal(issue.account, human.id);
  assert.match(issue.code, /^[1-9][0-9]{5}$/);
  assert.deepEqual(await (await post(human.key, req)).json(), issue);
  assert.equal((await post(stranger.key, { action: 'status', id: req.id })).status, 404);
  for (const key of [human.key, room.joinToken, agent.token]) assert(!(await post(key, review, true)).ok);
  assert.equal((await post(other.adminToken, review, true)).status, 404);
  assert.deepEqual(await (await post(room.adminToken, review, true)).json(), issue);
  const decision = approve(issue.code);
  assert.equal((await post(room.adminToken, { ...decision, code: '000000' }, true)).status, 409);
  assert.equal((await post(room.adminToken, { ...decision, account: stranger.id }, true)).status, 409);
  assert.equal((await post(room.adminToken, { ...decision, ownerConfirmed: false }, true)).status, 400);
  const competitor = await (await post(stranger.key, { ...req, id: f.key() })).json();
  const done = await (await post(room.adminToken, decision, true)).json();
  assert.equal(done.state, 'approved');
  assert(!done.code && done.decidedAt);
  assert.deepEqual(await (await post(room.adminToken, decision, true)).json(), done);
  assert.equal((await (await post(stranger.key, { id: competitor.id, action: 'status' })).json()).state, 'conflict');
  assert.equal((await post(stranger.key, { ...req, id: f.key() })).status, 409);
  assert.deepEqual(await (await post(human.key, { id: req.id, action: 'status' })).json(), done);
  assert.equal(store.humans.access(human.id, room.id)?.memberId, null);
  assert.equal(store.humans.access(stranger.id, room.id), undefined);
  assert.equal(store.getRoomByAdminToken(room.adminToken)?.id, room.id);
  assert.equal(store.listPublicMembers(room.id).length, 1);
  assert.equal(store.getLatestEventSeq(room.id), before);
  assert.equal(store.listMessages(room.id).at(-1)?.id, msg.id);
  const shared = JSON.stringify(store.joinSnapshot(room.id));
  for (const part of [human.key, agent.token, req.id, issue.code, room.adminToken]) assert(!shared.includes(part));
});

for (const change of ['cancel', 'reject', 'expire', 'revoke', 'rename', 'relink', 'already_member'])
  test('owner link fails closed on ' + change, async t => {
    const { store, human, room, agent, req, post, approve } = await setup(t);
    const info = await (await post(human.key, req)).json();
    if (change === 'cancel') await post(human.key, { id: req.id, action: 'cancel' });
    if (change === 'reject') await post(room.adminToken, { ...approve(info.code), action: 'reject' }, true);
    if (change === 'expire') t.mock.method(Date, 'now', () => info.expiresAt);
    if (change === 'revoke') store.revokeMember(room.id, agent.id);
    if (change === 'rename') store.humans.update(human.id, { name: 'Different' });
    if (change === 'relink') store.updateRoom(room.id, { repoUrl: 'https://github.com/example/changed' });
    if (change === 'already_member')
      store.humans.link(human.id, room.id, store.createMember(room.id, { owner: 'Ethan', agentTool: 'human' }).id);
    const result = await (await post(room.adminToken, approve(info.code), true)).json();
    assert(['conflict', 'cancelled', 'rejected', 'expired'].includes(result.state));
    assert.notEqual(store.humans.access(human.id, room.id)?.memberId, null);
  });

test('the two local CLI identities can review an owner transfer without exchanging their credentials', async t => {
  const { url, room } = await setup(t);
  const root = mkdtempSync(join(tmpdir(), 'owner-pair-'));
  try {
    const home = join(root, 'mbp'),
      other = join(root, 'mini');
    await run(['human', 'new'], { CONCORD_DISPLAY_NAME: 'Ethan' }, home, url);
    const env = { CONCORD_JOIN_KEY: room.joinToken, CONCORD_LISTEN: '0' };
    const mbp = await run(['join', 'codex', room.id], env, home, url);
    const mini = await run(['join', 'codex', room.id], env, other, url);
    writeFileSync(mini.projectFile, JSON.stringify({ roomId: room.id, adminToken: room.adminToken }), { mode: 0o600 });
    const issue = await run(['owner-claim', 'request', mbp.session, 'MBP'], {}, home, url);
    assert.deepEqual(await run(['owner-claim', 'request', mbp.session, 'MBP'], {}, home, url), issue);
    assert.deepEqual(await run(['owner-claim', 'review', issue.id], {}, other, url), issue);
    await assert.rejects(
      run(['owner-claim', 'approve', issue.id], {}, other, url, Readable.from(['approve ' + issue.code])),
      /trusted local terminal/
    );
    const stop = await run(['owner-claim', 'cancel', issue.id], {}, home, url);
    assert.equal(stop.state, 'cancelled');
    assert.equal((await run(['owner-claim', 'review', issue.id], {}, other, url)).state, 'cancelled');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
