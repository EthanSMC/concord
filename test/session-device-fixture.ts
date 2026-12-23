import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { run } from '../scripts/connect.mjs';
import { fixture } from './access-fixture.js';

export async function setupSessions(t: TestContext) {
  const cwd = process.cwd();
  t.after(() => process.chdir(cwd));
  const f = await fixture(t);
  const { store, old, fresh, base, room } = f;
  const bindReviewer = (member = f.a, dir = f.dir) => {
    const pair = generateKeyPairSync('ed25519');
    const taskControl = { publicKey: pair.publicKey.export({ format: 'jwk' }).x!,
      secret: pair.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url') };
    store.intake.bind(member, taskControl.publicKey);
    const file = join(dir, member.id + '.json');
    f.save(file, { ...f.load(file), taskControl });
    return taskControl;
  };
  bindReviewer();
  const person = store.humans.create({ name: 'Alex' });
  const guest = store.humans.create({ name: 'Teammate' });
  store.humans.link(person.id, room.id, null);
  const profile = (id = person.id) => {
    const cookie = store.humans.start(id);
    return (body: object, headers = {}, path = 'device') =>
      fetch(base + '/api/human/network/' + path, { method: 'POST',
        headers: { Origin: base, 'Content-Type': 'application/json', Authorization: 'Bearer ' + id,
          Cookie: 'concord-human=' + cookie, ...headers }, body: JSON.stringify(body) });
  };
  const web = profile();
  const invoke = (client: typeof old, args: string[], options = {}, input = '') => {
    process.chdir(client.cwd);
    return run(args, { HOME: client.home, CODEX_HOME: join(client.home, '.codex'),
      CODEX_APP_RUNTIME_CLI_PATH: join(client.home, 'no-host-cli'), ...client.env, ...options },
      client.home, base, Readable.from([input]));
  };
  const pair = async (client = fresh, name = 'Mini', owner = web) => {
    const packet = await invoke(client, ['device-link', 'codex', name]);
    assert.equal(packet.state, 'pending');
    const ticket = new URL(packet.privateUrl).hash.split('=')[1];
    const response = await owner({ action: 'confirm', ticket, code: packet.code, personal: true });
    assert.equal(response.status, 200);
    const { deviceId } = await response.json();
    return deviceId as string;
  };
  const fork = (client = fresh) => ({ ...client, env: { CODEX_THREAD_ID: randomUUID() } });
  return { ...f, person, guest, profile, web, invoke, pair, fork, bindReviewer };
}
