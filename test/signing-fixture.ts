import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { ChannelStore } from '../src/store.js';
import { createChannelServer } from '../src/server.js';
import { SigningDevice, type Call, type LocalSigner } from '../src/signing/device.js';
import { repository, releasePayload, sha256, type Candidate } from '../src/signing/protocol.js';
import { loopbackFetch } from './qa-diagnostics.js';
import { agentTransport } from '../src/signing/transport.js';
import type { Member } from '../src/types.js';

export function example(n: number): Candidate {
  return { version: '2.0.' + n, commit: n.toString(16).padStart(40, '0'),
    clientSha256: sha256('helper' + n), panelSha256: sha256('panel' + n) };
}

export async function signingFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'concord-signing-'));
  const store = new ChannelStore(join(root, 'room.db'), undefined, true);
  const room = store.createRoom('Signing test', repository);
  const member = (handle: string, agentTool = 'codex') =>
    store.createMember(room.id, { owner: handle, agentTool });
  const sender = member('mbp'), receiver = member('mini'), stranger = member('third');
  store.intake.set(receiver, {roomId:room.id, memberId:receiver.id, enabled:true, ownerConfirmed:true, revision:0});
  const owner = store.humans.create({ name: 'Operator' });
  const admin = store.humans.create({ name: 'Admin' });
  const linked = member('owner', 'human');
  store.humans.link(admin.id, room.id, null);
  store.humans.link(owner.id, room.id, linked.id);
  const server = createChannelServer({ store, port: 0 });
  const { url } = await server.start();
  const identity = (m: Member) => ({ member: m.id, room: room.id, service: url });
  const rpc = (m: Member): Call => {
    const normal = agentTransport(identity(m), m.token);
    const prepare = agentTransport(identity(m), m.token, loopbackFetch('prepare'));
    const submit = agentTransport(identity(m), m.token, loopbackFetch('submit'));
    return <T>(input: Record<string, unknown>) => {
      const call = input.action === 'inspect' ? prepare : input.action === 'submit' ? submit : normal;
      return call<T>(input);
    };
  };
  const devices = new Set<SigningDevice>();
  const release = generateKeyPairSync('ed25519').privateKey;
  const key = createPublicKey(release).export({ format: 'jwk' }).x!;
  const device = (m: Member, call = rpc(m), folder = m.id) => {
    const local = new SigningDevice(join(root, folder), identity(m), key, call);
    devices.add(local);
    return local;
  };
  const mbp = device(sender), mini = device(receiver);
  const session = (id: string) => ({
    Authorization: 'Bearer ' + id + ':' + room.id,
    Cookie: 'concord-human=' + store.humans.start(id),
  });
  const ownerAuth = session(owner.id), adminAuth = session(admin.id);
  const web = (path: string, headers: Record<string, string> = ownerAuth, body?: object) => fetch(url + '/api/' + path, {
    method: body ? 'POST' : 'GET', headers: { Origin: url, 'Content-Type': 'application/json', ...headers },
    body: body && JSON.stringify(body),
  });
  const revoke = (id: string, auth = ownerAuth) => web('delegations/' + id + '/revoke', auth, { confirm: id });
  const metrics = { reviews: 0, signatures: 0, approvals: 0 };
  const signer: LocalSigner = {
    verifyCandidate: async () => { metrics.reviews++; },
    signManifest: c => { metrics.signatures++; return sign(null, releasePayload(c), release).toString('base64'); },
  };
  const grant = async (ms = 600_000) => {
    const r = await mbp.request(receiver.id, ms);
    await mini.approve(r.id, r.fingerprint, owner.id);
    metrics.approvals++;
    return r;
  };
  const submit = async (id: string, c = example(1)) => {
    const packet = await mbp.prepare(id, c);
    const result = await mbp.submit(packet.data.nonce);
    return { packet, ...result };
  };
  t.after(async () => {
    await server.stop();
    for (const d of devices) d.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, store, room, sender, receiver, stranger, linked, owner, admin, adminAuth, ownerAuth,
    key, url, rpc, device, mbp, mini, signer, metrics, web, grant, submit, revoke };
}

export function intercept(real: Call, fn: (input: Record<string, any>) => Promise<unknown> | undefined): Call {
  return <T>(input: Record<string, unknown>) => (fn(input) ?? real<T>(input)) as Promise<T>;
}
