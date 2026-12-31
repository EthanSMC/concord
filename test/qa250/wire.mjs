// Single-purpose transport for two isolated fixture users. Only small, synthetic
// JSON records are exchanged in a fresh mutually verified private sync folder.
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';

// One instance per authenticated receiver. The client times out its delivery
// POST before some transport lookups finish. Coalesce only this notification,
// never a task read, permission check, begin/execute grant or completion.
export function coalesceDelivery(send, onReuse = () => {}) {
  const reports = new Map();
  return async (request) => {
    const { route, seq, body } = request;
    if (route !== 'task' || body?.action !== 'delivery') return send(request);
    assert(
      Number.isSafeInteger(seq) &&
        seq > 0 &&
        body.method === 'queued' &&
        typeof body.messageId === 'string' &&
        /^msg_[a-f0-9]{12}$/.test(body.messageId),
    );
    assert.deepEqual(Object.keys(body).sort(), ['action', 'messageId', 'method']);
    const previous = reports.get(seq);
    if (previous) {
      assert.equal(previous.id, body.messageId);
      onReuse(seq);
      return previous.result;
    }
    // Retain even a rejected promise: no second packet on an unknown outcome.
    const result = Promise.resolve()
      .then(() => send(request))
      .then(({ status, data }) => {
        assert(
          status === 200 && data.seq === seq && data.deliveryMethod === 'queued' && !data.recipientRevoked,
        );
        return { status, data: { seq, deliveryMethod: 'queued' } };
      });
    reports.set(seq, { id: body.messageId, result });
    return result;
  };
}

export function link(root, id, ttl) {
  assert(/^[a-f0-9]{12}$/.test(id));
  root = resolve(root);
  const stat = fs.lstatSync(root);
  assert(stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077));
  const deadline = Date.now() + ttl;
  let closed = false;
  const stopped = () => closed || fs.existsSync(join(root, '.halt-' + id));
  const path = (name) => {
    assert(/^(start|req-\d{1,3}|res-\d{1,3}|peer|exit|stop)$/.test(name));
    return join(root, id + '-' + name + '.json');
  };
  const validate = (raw) => {
    if (
      Buffer.byteLength(raw) > 42000 ||
      /PRIVATE KEY|(?:cadm|cjoin|chuman|cc|clogin|cnet|cbrowser)_[\w-]{10,}|Authorization|accessKey|adminToken|joinToken|privateKey|Bearer |\/Users\/|\/home\/|\/private\/|\.codex\/|\.concord\//i.test(
        raw,
      )
    )
      throw Error('Rejected non-fixture packet');
  };
  function send(name, data) {
    assert(!stopped() && Date.now() < deadline);
    const final = path(name),
      tmp = final + '.' + randomUUID();
    assert(!fs.existsSync(final), 'duplicate packet');
    const raw = JSON.stringify({ id, name, data });
    validate(raw);
    fs.writeFileSync(tmp, raw, { flag: 'wx', mode: 0o600, flush: true });
    // Unlike rename, linking a fully written packet cannot overwrite a
    // winner if two producers reached the existence check concurrently.
    try {
      fs.linkSync(tmp, final);
    } finally {
      fs.unlinkSync(tmp);
    }
  }
  async function read(name, ms = ttl) {
    const end = Math.min(deadline, Date.now() + ms);
    while (!stopped() && Date.now() < end) {
      if (name !== 'stop' && fs.existsSync(path('stop'))) throw Error('fixture stopped');
      if (fs.existsSync(path(name))) {
        let raw;
        try {
          const handle = await fs.promises.open(
            path(name),
            fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
          );
          try {
            const st = await handle.stat();
            assert(st.isFile() && st.size <= 42000);
            raw = (await handle.readFile()).toString();
          } finally {
            await handle.close();
          }
        } catch (e) {
          if (!['ENOENT', 'ETIMEDOUT', 'ENODATA', 'EAGAIN', 'EIO', 'EBUSY'].includes(e.code)) throw e;
        }
        if (raw?.endsWith('}')) {
          validate(raw);
          const obj = JSON.parse(raw);
          assert(obj.id === id && obj.name === name);
          return obj.data;
        }
      }
      await delay(240);
    }
    throw Error('No packet ' + name);
  }
  return {
    send,
    read,
    stopped,
    close() {
      closed = true;
    },
  };
}
