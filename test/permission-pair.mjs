// Two-computer release check. No production account, credentials, executor,
// release keys, arbitrary commands or external network addresses are used.
// Host: node --import tsx test/permission-pair.mjs host <directory> <run>
// Peer: node test/permission-pair.mjs mini <directory> <run>
import assert from 'node:assert/strict';
import { createHash, createHmac, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
const [, , role, directory, runId] = process.argv;
assert(['host', 'mini'].includes(role) && /^[a-zA-Z0-9-]{8,40}$/.test(runId));
const root = resolve(directory);
assert(lstatSync(root).isDirectory());
const hash = s => createHash('sha256').update(s).digest('hex');
const nonce = name => {
  const f = join(root, name + '-nonce.bin');
  assert(lstatSync(f).isFile() && lstatSync(f).size === 32);
  return readFileSync(f);
};
const channel = createHash('sha256').update(nonce('mbp')).update(nonce('mini')).update(runId).digest();
const prefix = hash(readFileSync(new URL('./permission-pair.mjs', import.meta.url))) + ':' + runId;
const envelope = (name, payload) =>
  createHmac('sha256', channel)
    .update(JSON.stringify([prefix, name, payload]))
    .digest('hex');
const path = name => join(root, runId + '-' + name + '.json');
const deadline = Date.now() + 45 * 60000;
function send(name, data) {
  const f = path(name),
    temp = f + '.' + randomBytes(8).toString('hex');
  assert(!existsSync(f));
  const raw = JSON.stringify({ data, proof: envelope(name, data) });
  assert(
    !/(?:cadm|cjoin|chuman|cc|clogin|cnet|cbrowser)_[A-Za-z0-9_-]{12,}|BEGIN .*PRIVATE KEY|accessKey|adminToken|joinToken/.test(
      raw
    )
  );
  writeFileSync(temp, raw, { mode: 0o600, flag: 'wx' });
  renameSync(temp, f);
  console.log('Sent', name);
}
async function receive(name) {
  const f = path(name);
  while (Date.now() < deadline) {
    if (existsSync(f)) {
      const st = lstatSync(f);
      assert(st.isFile() && st.size < 32000);
      const { data, proof } = JSON.parse(readFileSync(f, 'utf8'));
      assert.equal(envelope(name, data), proof);
      console.log('Verified', name);
      return data;
    }
    await wait(1200);
  }
  throw new Error('Timed out awaiting ' + name);
}
const bytes = (kind, fields) =>
  Buffer.from(
    JSON.stringify([
      'concord.admission.v1',
      kind,
      Object.keys(fields)
        .sort()
        .map(k => [k, fields[k]]),
    ])
  );
const proofText = (challenge, seq) => Buffer.from(JSON.stringify(['concord-test-only', prefix, challenge, seq]));

async function peer() {
  // These two keys have no connection to the machine's real configuration.
  const device = generateKeyPairSync('ed25519'),
    artifact = generateKeyPairSync('ed25519');
  const publicKey = device.publicKey.export({ format: 'jwk' }).x;
  const signed = (purpose, fields) => ({
    ...fields,
    signature: sign(null, bytes(purpose, fields), device.privateKey).toString('base64url'),
  });
  send('hello', { publicKey, testKey: artifact.publicKey.export({ format: 'jwk' }).x });
  const { roomId, memberId, mbpId, chat } = await receive('context');
  assert.match(roomId, /^room_[a-f0-9]{12}$/);
  for (const id of [memberId, mbpId]) assert.match(id, /^mem_[a-f0-9]{12}$/);
  assert.equal(chat, 'chat_only');
  const settings = (mode, revision) => ({
    ...signed('task-intake', {
      roomId,
      memberId,
      ownerConfirmed: true,
      mode,
      enabled: mode !== 'chat_only',
      trusted: mode === 'full_access' ? mbpId : '',
      revision,
    }),
    publicKey,
  });
  send('request-mode', settings('request_permission', 0));
  const pending = await receive('question');
  assert.equal(pending.state, 'waiting');
  assert.equal(pending.goal, 'Check test room #' + runId);
  assert.equal(pending.from, mbpId);
  assert.match(pending.scope, /^[a-f0-9]{64}$/);
  assert(Number.isSafeInteger(pending.seq) && pending.seq > 0);
  const decide = (action, version, minutes) =>
    signed('task-decision', {
      roomId,
      memberId,
      ownerConfirmed: true,
      seq: pending.seq,
      scope: pending.scope,
      action,
      version,
      minutes,
      revision: 1,
    });
  send('grant', decide('allow', 0, 30));
  const result = await receive('granted');
  assert.equal(result.first, pending.seq);
  assert.equal(result.repeat, 'allowed');
  assert.equal(result.changed, 'waiting');
  assert.equal(result.replay, pending.seq);
  send('change', { revoke: decide('revoke', 1, 0), full: settings('full_access', 1) });
  const job = await receive('test-sign');
  assert.equal(job.mode, 'full_access');
  assert.equal(job.from, mbpId);
  assert.equal(job.revoked, 'stopped');
  assert.equal(job.otherDenied, true);
  assert.equal(job.execute, true);
  assert.equal(job.goal, 'Sign a temporary test message #' + runId);
  assert.match(job.challenge, /^[0-9a-f]{64}$/);
  assert(Number.isSafeInteger(job.seq) && job.seq > pending.seq);
  const signature = sign(null, proofText(job.challenge, job.seq), artifact.privateKey).toString('base64url');
  send('signed', { signature, close: settings('chat_only', 2) });
  const final = await receive('complete');
  for (const key of ['signatureVerified', 'observerRead', 'observerDenied', 'retrySafe', 'chatOnly', 'stopped'])
    assert.equal(final[key], true);
  send('ack', { verified: true, receiptHash: hash(JSON.stringify(final)) });
  console.log('PASS mini', final);
}

async function host() {
  const { ChannelStore } = await import('../src/store.js');
  const { createChannelServer } = await import('../src/server.js');
  const store = new ChannelStore(':memory:', undefined, true);
  const server = createChannelServer({ store, port: 0 });
  const { url } = await server.start();
  assert.equal(new URL(url).hostname, '127.0.0.1');
  const call = async (m, path, body, expect = 200) => {
    const r = await fetch(url + '/api/agent/' + path, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      headers: { Authorization: 'Bearer ' + m.token, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    assert.equal(r.status, expect, path + ' status ' + r.status);
    return r.json();
  };
  try {
    const { publicKey, testKey } = await receive('hello');
    const room = store.createRoom('Local release QA');
    const make = owner => store.createMember(room.id, { owner, agentTool: 'codex' });
    const a = make('mbp'),
      b = make('mini'),
      c = make('observer');
    store.intake.bind(b, publicKey);
    const sendTask = (requestId, task, actor = a, status = 201) =>
      call(actor, 'delegate', { requestId, task, to: b.handle, recipientId: b.id }, status);
    const task = (seq, action, extra = {}, status = 200) => call(b, 'tasks/' + seq, { action, ...extra }, status);
    const read = seq => call(b, 'tasks/' + seq);
    const mode = async settings => (await call(b, 'task-intake', settings)).mode;
    const check = 'Check test room #' + runId;
    await sendTask('off', check, a, 409);
    await fetch(url + '/api/messages', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + a.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ toHandle: b.handle, body: 'Public note to mini' }),
    }).then(r => assert(r.ok));
    send('context', { roomId: room.id, memberId: b.id, mbpId: a.id, chat: (await call(b, 'task-intake')).mode });
    assert.equal(await mode(await receive('request-mode')), 'request_permission');
    const first = await sendTask('first', check);
    const pending = await read(first.seq);
    await task(first.seq, 'start', {}, 403);
    send('question', {
      state: pending.permission.state,
      goal: pending.message.body,
      seq: first.seq,
      from: pending.message.fromMemberId,
      scope: pending.permission.scope,
    });
    const grant = await receive('grant');
    assert.equal((await call(b, 'task-decision', grant)).state, 'allowed');
    await task(first.seq, 'start');
    await task(first.seq, 'finish', { result: 'Test ownership checked', summary: 'Test ownership checked' });
    const repeat = await sendTask('second', check),
      changed = await sendTask('changed', check + ' modified');
    send('granted', {
      first: first.seq,
      repeat: repeat.receipt.permission,
      changed: changed.receipt.permission,
      replay: (await sendTask('first', check)).seq,
    });
    const change = await receive('change');
    await call(b, 'task-decision', change.revoke);
    const revoked = (await read(repeat.seq)).permission.state;
    const current = await mode(change.full);
    const challenge = randomBytes(32).toString('hex');
    const goal = 'Sign a temporary test message #' + runId;
    await sendTask('denied', goal, c, 403);
    const request = await sendTask('third', goal);
    const view = await read(request.seq);
    assert.equal(view.permission.state, 'allowed');
    await task(request.seq, 'start');
    const begin = await task(request.seq, 'begin', { step: 'sign' });
    send('test-sign', {
      seq: request.seq,
      goal: view.message.body,
      from: view.message.fromMemberId,
      challenge,
      mode: current,
      otherDenied: true,
      revoked,
      execute: begin.execute,
    });
    const signed = await receive('signed');
    const valid = verify(
      null,
      proofText(challenge, request.seq),
      createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: testKey }, format: 'jwk' }),
      Buffer.from(signed.signature, 'base64url')
    );
    assert(valid);
    await task(request.seq, 'resolve', { step: 'sign', outcome: 'done' });
    const prior = await task(request.seq, 'begin', { step: 'sign' });
    await task(request.seq, 'finish', { result: 'Test proof matched the local sample', summary: 'Temporary signature verified' });
    const replay = await sendTask('third', goal);
    const seen = await call(c, 'observe?after=0');
    await call(c, 'tasks/' + request.seq, { action: 'accept' }, 404);
    const stopped = await sendTask('fourth', 'Another test');
    await task(stopped.seq, 'start');
    assert.equal(await mode(signed.close), 'chat_only');
    await task(stopped.seq, 'check', {}, 403);
    await sendTask('closed', goal, a, 409);
    const result = {
      signatureVerified: valid,
      observerRead: [goal, 'Temporary signature verified', 'Public note to mini'].every(s =>
        seen.items.some(i => i.body === s)
      ),
      observerDenied: true,
      retrySafe: !prior.execute && replay.reused && replay.seq === request.seq,
      chatOnly: true,
      stopped: (await read(stopped.seq)).permission.state === 'stopped',
    };
    assert(Object.values(result).every(Boolean));
    send('complete', result);
    const ack = await receive('ack');
    assert(ack.verified && ack.receiptHash === hash(JSON.stringify(result)));
    console.log('PASS two devices', result);
  } finally {
    await server.stop();
    store.close();
  }
}

await (role === 'host' ? host() : peer());
