// Single-purpose transport for two isolated fixture users. Only small, synthetic
// JSON records are exchanged in a fresh mutually verified private sync folder.
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
export function link(root, id, ttl) {
  assert(/^[a-f0-9]{12}$/.test(id));
  root = resolve(root);
  const stat = fs.lstatSync(root);
  assert(stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077));
  const deadline = Date.now() + ttl;
  let closed = false;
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
    assert(!closed && Date.now() < deadline);
    const final = path(name),
      tmp = final + '.' + randomUUID();
    assert(!fs.existsSync(final), 'duplicate packet');
    const raw = JSON.stringify({ id, name, data });
    validate(raw);
    fs.writeFileSync(tmp, raw, { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, final);
  }
  async function read(name, ms = ttl) {
    const end = Math.min(deadline, Date.now() + ms);
    while (!closed && Date.now() < end) {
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
    close() {
      closed = true;
    },
  };
}
