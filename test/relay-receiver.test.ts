import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { relayReceiver } from './relay-receiver.mjs';

const yes = () => true;
const response = () => new Response('synthetic packet');
const open = () => 'synthetic contents';

test('no ready before verification, only a 204 permits another receive', async () => {
  const log: any[] = [];
  const peer = relayReceiver((e: object) => log.push(e));
  await assert.rejects(peer.receive(response,open,yes));
  await peer.pair(yes);
  assert.equal(await peer.receive(() => new Response(null,{status:204}),open,yes),false);
  await assert.rejects(peer.ready(yes));
  assert.equal(await peer.receive(response,open,yes),true);
  await peer.ready(yes);
  await assert.rejects(peer.ready(yes));
  assert.deepEqual(log.map(e=>e.phase),['pair','receive','receive','body','open','verify','ready']);
  assert.deepEqual(log.filter(e=>e.status).map(e=>e.status),[204,200]);
  assert(log.every(e=>Number.isInteger(e.ms) && e.ms>=0));
  assert(!JSON.stringify(log).includes('synthetic'));
});

test('record the underlying fetch error safely without replaying a request',async () => {
  const log: any[] = [];
  const peer = relayReceiver((e: object) => log.push(e));
  await peer.pair(yes);
  let writes = 0;
  const broken = () => {
    writes++;
    throw new TypeError('private URL',{cause:{code:'ECONNRESET',message:'private data'}});
  };
  await assert.rejects(peer.receive(broken,open,yes), /receive \(ECONNRESET\)/);
  await assert.rejects(peer.receive(broken,open,yes));
  await assert.rejects(peer.ready(yes));
  assert.equal(writes,1);
  assert.equal(log.at(-1).code,'ECONNRESET');
  assert(!JSON.stringify(log).includes('private'));
});

test('distinguish bad status, interrupted body, invalid packet, failed review and lost ready', async () => {
  const fail = () => { throw Object.assign(Error('sensitive'),{code:'sensitive'}); };
  for (const [phase,request,decode,review] of [
    ['receive',()=>new Response('sensitive',{status:403}),open,yes],
    ['body',()=>new Response(new Uint8Array(600001)),open,yes],
    ['body',()=>new Response('short',{headers:{'content-length':'12'}}),open,yes],
    ['open',response,fail,yes],
    ['verify',response,open,()=>false],
    ['ready',response,open,yes],
  ] as const) {
    const log: any[] = [];
    const peer = relayReceiver((e: object) => log.push(e));
    await peer.pair(yes);
    await assert.rejects(async () => {
      await peer.receive(request,decode,review);
      await peer.ready(fail);
    },new RegExp('stopped at '+phase+' '));
    assert.equal(log.at(-1).phase,phase);
    assert(!JSON.stringify(log).includes('sensitive'));
    await assert.rejects(peer.ready(yes));
  }
});

test('a real loopback disconnect before headers preserves the native fetch cause', async t => {
  let requests = 0;
  const server = createServer(req => {
    requests++;
    req.socket.destroy();
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{ server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert(address && typeof address !== 'string');
  const log: any[] = [];
  const peer = relayReceiver((event: object) => log.push(event));
  await peer.pair(yes);
  const url = 'http://127.0.0.1:' + address.port + '/private-fixture';
  await assert.rejects(peer.receive(() => fetch(url,{
    redirect:'error', signal:AbortSignal.timeout(5000),
  }),open,yes), /receive \(.*\)/);
  assert.equal(requests,1);
  assert.match(log.at(-1).code, /^(UND_ERR_SOCKET|ECONNRESET)$/);
  assert(!JSON.stringify(log).includes('private-fixture'));
});
