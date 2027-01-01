// Only synthetic QA data traverses the paired private transport. Temp listener
// speaks real HTTP on loopback. It cannot select a remote URL or command.
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { worker } from './worker.mjs';
import { link, coalesceDelivery } from './wire.mjs';
const [, , dir, id] = process.argv;
const ttl = +process.env.QA_SECONDS * 1000 || 1200000;
const pipe = link(dir, id, ttl);
try {
  const meta = await pipe.read('start');
  assert(/^room_[a-f0-9]{12}$/.test(meta.room) && /^mem_[a-f0-9]{12}$/.test(meta.lead));
  const invite = 'cjoin_' + randomBytes(24).toString('hex'),
    session = 'cc_' + randomBytes(24).toString('hex');
  assert(/^room_[a-f0-9]{12}$/.test(meta.other)&&meta.other!==meta.room);
  // Extra room credentials are local aliases only. No real bearer crosses the wire.
  const shadowInvite='cjoin_'+randomBytes(24).toString('hex');
  const shadowTokens=[];
  let counter = 0,
    stopping = false;
  const forward = coalesceDelivery(
    async (request) => {
      const n = ++counter;
      assert(n <= 130);
      pipe.send('req-' + n, request);
      return pipe.read('res-' + n, request.route === 'wait' ? 58000 : 19000);
    },
    (seq) => console.log(JSON.stringify({ phase: 'delivery_reused', seq })),
  );
  const proxy = http.createServer(async (req, res) => {
    const reject = () => {
      if (!res.headersSent) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end('{}');
      }
    };
    let delivery = false;
    try {
      if (!['GET', 'POST'].includes(req.method) || !req.url.startsWith('/api/')) return reject();
      const u = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && u.pathname === '/api/invite/' + invite) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ room: meta.preview }));
      }
      if(req.method==='GET'&&u.pathname==='/api/invite/'+shadowInvite) {
        res.writeHead(200,{'Content-Type':'application/json'});
        return res.end(JSON.stringify({room:{id:meta.other,name:'Card QA',allowSelfRegister:true}}));
      }
      const match = u.pathname.match(/^\/api\/agent\/tasks\/([1-9][0-9]*)$/);
      let route = match
        ? 'task'
        : {
            '/api/board': 'board',
            '/api/register': 'register',
            '/api/messages': 'sample',
            '/api/agent/task-intake': 'intake',
            '/api/agent/delegate':'reverse',
            '/api/agent/checkin': 'offer',
            '/api/agent/wait': 'wait',
          }[u.pathname];
      if(route==='task' && u.search==='?view=context')route='context';
      if(route==='task' && u.search==='?view=receipt')route='receipt';
      if(route==='register'&&req.headers.authorization==='Bearer '+shadowInvite)route='mirror';
      const expected=route==='register'?invite:route==='mirror'?shadowInvite:route==='sample'?shadowTokens[0]:session;
      if(!expected||req.headers.authorization!=='Bearer '+expected)return reject();
      // This profile has no human account or private-room subscription.
      // Never forward an unrelated signed follow poll to the test relay.
      if(!route && u.pathname==='/api/agent/follow' && req.method==='POST')return reject();
      if (!route) {
        console.log('Unsupported route');
        return reject();
      }
      let text = '';
      for await (const p of req) {
        text += p;
        assert(text.length <= 4096);
      }
      const body = text ? JSON.parse(text) : undefined;
      delivery = route === 'task' && body?.action === 'delivery';
      if (delivery) assert.equal(req.method, 'POST');
      if (route === 'register'||route==='mirror') {
        assert(body.owner==='worker'&&body.agentTool==='codex');
        assert.equal(body.sessionProof?.service,'http://127.0.0.1:'+proxy.address().port);
        assert.equal(body.sessionProof?.roomId,route==='register'?meta.room:meta.other);
      }
      if(route==='reverse')assert.deepEqual(body,{to:'owner/codex',task:'Reconcile '+id,requestId:'pause-'+id});
      if(route==='sample')assert(req.method==='POST'&&body.requestId==='one-synthetic-ping');
      if (route === 'offer') assert.deepEqual(body, body?.availability===null
        ? {task:'Regression finished',availability:null} : {
        task:'Boundary regression', availability:{profiles:['qa.boundary'], availableSlots:1},
      });
      const { data, status } = await forward({
        route,
        body,
        ...(match && { seq: Number(match[1]) }),
        ...(route === 'wait' && { since: Number(u.searchParams.get('since_seq')) }),
      });
      assert([200, 201].includes(status));
      if (route === 'register') {
        assert(data.room.id === meta.room && data.member.handle === 'worker/codex');
        data.accessKey = session;
      }
      if(route==='mirror'){
        assert(data.room.id===meta.other&&shadowTokens.length<3);
        data.accessKey='cc_'+randomBytes(24).toString('hex');
        shadowTokens.push(data.accessKey);
      }
      // A timed-out local HTTP caller may have disconnected while another
      // caller still awaits the same verified delivery acknowledgement.
      if (res.destroyed) return;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    } catch (e) {
      if (delivery && !stopping) {
        try {
          pipe.send('stop', { failed: true });
        } catch {}
      }
      if (!stopping) console.error('Stopped fixture request');
      reject();
    }
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  try {
    const summary = await worker(
      new URL('./connect.mjs', import.meta.url),
      { id, invite, other:meta.other, shadowInvite, room: meta.room, lead: meta.lead, url: 'http://127.0.0.1:' + proxy.address().port },
      ttl,
      pipe.stopped,
    );
    pipe.send('peer', summary);
    console.log('LOCAL_COMPLETE', summary.trace);
  } catch (e) {
    try {
      pipe.send('stop', { failed: true });
    } catch {}
    console.log('PEER_FAILED');
    process.exitCode = 1;
  } finally {
    stopping = true;
    proxy.closeAllConnections();
    proxy.close();
    pipe.close();
  }
} catch {
  pipe.close();
  console.log('PEER_START_FAILED');
  process.exitCode = 1;
}
