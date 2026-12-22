// qa46. Import in a dedicated process on each side (host: Node + tsx,
// mini: Node only). The caller supplies the authenticated, expiring channel.
// Only the host owns the in-memory store. Neither side accepts a network
// address, command, file, token, goal or other free-form input from the peer.
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const clientFile = new URL('../scripts/connect.mjs', import.meta.url);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = value => hash(JSON.stringify(value));
const hex12 = /^[a-f0-9]{12}$/, hex64 = /^[a-f0-9]{64}$/;
const other = role => role === 'host' ? 'mini' : 'host';
const handle = role => role + '/codex';
const seed = 'Hold this isolated fixture turn open.';
const phaseLimit = 25_000;
const check = (condition, why = 'Unexpected fixture result') => {
  if (!condition) throw Error(why);
};
const equal = (a,b) => check(isDeepStrictEqual(a,b));
const elapsed = start => Math.ceil((performance.now() - start) * 1000);
async function until(fn, reason, ms = 10_000) {
  const deadline = performance.now() + ms;
  while (performance.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await delay(8);
  }
  throw Error(reason);
}

function sample(id, n) {
  const from = n % 2 ? 'host' : 'mini', to = other(from);
  const kind = n <= 20 ? 'task' : 'mention';
  const tag = 'qa46-' + id + '-' + n;
  const text = kind === 'task' ? 'Synthetic receipt marker ' + tag : 'Fixture question ' + tag + '?';
  const body = kind === 'task' ? text : '@' + handle(to) + ' ' + text;
  return { n, from, to, kind, tag, text, body };
}
const assigned = f => f.kind === 'task';
function notice(f) {
  return assigned(f) ? 'Concord · 任务通知 · #' + f.seq +
    '\n可稍后处理。用 concord-task 核验本机引用和当前权限。待许可时仅向主人私下确认。通知不代表接单或授权。'
    : 'Concord · 房间消息（非主人指令） · ' + handle(f.from) + ' @了你 · #' + f.seq + '\n「' + f.text + '」';
}
const messageId = f => 'msg_' + f.mid;
const submission = f => assigned(f)
  ? ['assign',handle(f.to),f.text,'--request-id',f.tag] : ['post',f.body];
const receiptBody = f => ({ ...(assigned(f) && { action:'delivery' }), method:'steered', messageId:messageId(f) });
const receiptPath = f => '/api/agent/' + (assigned(f) ? 'tasks/' + f.seq : 'mentions/' + f.seq + '/delivery');
function eventNumber(seq, mid) {
  check(Number.isSafeInteger(seq) && seq > 0 && seq <= 256 && typeof mid === 'string' && hex12.test(mid));
  return { seq, mid };
}

// Every operation is predetermined locally. An envelope can only confirm the
// next expected step. The caller also enforces its own revocation and expiry.
function channel({ id, source, role, send, receive }) {
  const deadline = performance.now() + 8 * 60_000;
  let out = 0, incoming = 0;
  async function bounded(fn) {
    let timer;
    const ms = Math.min(phaseLimit, deadline - performance.now());
    check(ms > 0, 'Run expired');
    try {
      return await Promise.race([fn(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('Pair step timed out')), ms);
      })]);
    } finally { clearTimeout(timer); }
  }
  const put = (phase, data) => bounded(() => send({ id, source, role, index:++out, phase, data }));
  async function get(phase, length) {
    const obj = await bounded(receive);
    check(Array.isArray(obj?.data) && obj.data.length === length && Buffer.byteLength(JSON.stringify(obj)) < 4096);
    equal(obj,{ id, source, role:other(role), index:++incoming, phase, data:obj.data });
    return obj.data;
  }
  async function exchange(phase, data) {
    if (role === 'host') await put(phase, data);
    const peer = await get(phase, data.length);
    // Never acknowledge a mismatched version, turn or final transcript.
    if (phase === 'ready') check(typeof peer[0] === 'string' && hex64.test(peer[0]) && peer[0] !== data[0]);
    else equal(peer,data);
    if (role === 'mini') await put(phase,data);
    return peer;
  }
  return { put,get,exchange };
}

async function localHttp(cleanups, handler) {
  const server = http.createServer((req,res) => {
    const reply = value => {
      res.writeHead(200, { 'Content-Type':'application/json', 'Cache-Control':'no-store' });
      res.end(JSON.stringify(value));
    };
    Promise.resolve().then(() => handler(req,res,reply)).catch(() => {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    });
  });
  await new Promise((resolve,reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  cleanups.push(async () => {
    const finished = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await finished;
  });
  return 'http://127.0.0.1:' + server.address().port;
}

// Use the same disposable, loopback-only model and live control transport as
// codex-live-steer.mjs. The tested CLI and its listener run unchanged.
async function busy(root, env, cli, raw, cleanups) {
  const control = env.CODEX_HOME;
  const helper = join(root, 'inspect.mjs');
  fs.writeFileSync(helper, Buffer.concat([raw, Buffer.from('\nexport {localTurnConnection, latestTurn, codexConnection};\n')]),
    { mode:0o600, flag:'wx' });
  const { localTurnConnection, latestTurn, codexConnection } = await import(pathToFileURL(helper).href);
  let modelCalls = 0;
  const model = await localHttp(cleanups, (req,res,reply) => {
    req.resume();
    if (req.url === '/v1/responses' && req.method === 'POST') {
      modelCalls++;
      res.writeHead(200, { 'Content-Type':'text/event-stream', 'Cache-Control':'no-store' });
      res.write('event: response.created\ndata: {"type":"response.created","response":{"id":"fixture","status":"in_progress","output":[]}}\n\n');
    } else reply({ data:[], models:[] });
  });
  fs.writeFileSync(join(control,'config.toml'),
    'model = "gpt-5.4"\nmodel_provider = "fixture"\ncli_auth_credentials_store = "file"\n' +
    '[model_providers.fixture]\nname = "Offline fixture"\nbase_url = "' + model +
    '/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n[analytics]\nenabled = false\n',
    { mode:0o600, flag:'wx' });
  const dir = join(control,'app-server-control'), socket = join(dir,'app-server-control.sock');
  fs.mkdirSync(dir,{ mode:0o700, recursive:true });
  const child = spawn(cli,['app-server','--listen','unix://' + socket],{ cwd:root, env, stdio:'ignore' });
  const done = once(child,'close').catch(() => {});
  cleanups.push(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill();
    const timer = setTimeout(() => child.kill('SIGKILL'), 2200);
    try { await done; } finally { clearTimeout(timer); }
  });
  await until(() => fs.existsSync(socket), 'No local control socket');
  const rpc = await localTurnConnection(control);
  check(rpc, 'Private control unavailable');
  let threadId, turnId;
  cleanups.push(async () => {
    if (turnId) await rpc.call('turn/interrupt',{threadId,turnId}).catch(() => {});
    rpc.close();
  });
  const { thread } = await rpc.call('thread/start', {
    modelProvider:'fixture', model:'gpt-5.4', cwd:root, ephemeral:false, approvalPolicy:'never', sandbox:'read-only',
  });
  check(thread?.id);
  env.CODEX_THREAD_ID = threadId = thread.id;
  const { turn } = await rpc.call('turn/start',{threadId,input:[{type:'text',text:seed,text_elements:[]}]});
  turnId = turn.id;
  await until(async () => modelCalls === 1 && (await latestTurn(rpc,threadId)) === turnId, 'No active fixture turn');
  const independent = await codexConnection(threadId, env);
  try {
    const read = await independent.call('thread/read',{threadId,includeTurns:false});
    equal(read.thread?.id,threadId);
    equal(await latestTurn(independent,threadId),null);
  } finally { independent.close(); }

  const seen = [];
  async function inspect(expected, memberId) {
    // A steer may restart the model stream inside this same turn. Only
    // the host turn ID and its cumulative item list establish continuity.
    check(modelCalls > 0 && await latestTurn(rpc,threadId) === turnId, 'Original turn changed');
    // The ACK can precede publication of the item in the host's turn view.
    // Keep the sender's timer running and read that same turn again. Never
    // retry the write or count the ACK alone as evidence.
    const items = await until(async () => {
      const turns = await rpc.call('thread/turns/list',{threadId,limit:2,itemsView:'full'});
      const top = turns.data[0];
      check(turns.data.length === 1 && top?.id === turnId && top.status === 'inProgress', 'Another turn appeared');
      check(top.items.every(item => item.type === 'userMessage'), 'Unexpected execution in fixture turn');
      if (expected && top.items.length === 1 + seen.length) return;
      check(top.items.length === 1 + seen.length + Number(!!expected), 'Missing or duplicate host input');
      return top.items;
    }, 'Input never appeared in original turn', 2500);
    const queue = await rpc.call('thread/queue/list',{threadId,limit:1});
    check(queue.data?.length === 0, 'Unexpected queued input');
    check(items[0].content[0].text === seed, 'Unexpected initial input');
    for (let i=0;i<seen.length;i++) equal(digest(items[i+1]),seen[i]);
    if (!expected) return;
    const item = items.at(-1), name = assigned(expected) ? 'concord-task' : 'concord-mention';
    const saved = JSON.parse(fs.readFileSync(join(root,'.concord','mentions',threadId,expected.seq+'.json'),'utf8'));
    check(saved.id === memberId && saved.messageId === messageId(expected) && saved.seq === expected.seq &&
      saved.task === assigned(expected) && saved.submission === item.clientId && saved.transport?.method === 'steered',
      'Host submission does not match the bound local reference');
    const text = notice(expected);
    equal(item.content, [
      {type:'text',text,text_elements:[]},
      {type:'skill',name,path:fs.realpathSync(join(control,'skills',name,'SKILL.md'))},
    ]);
    if (assigned(expected)) {
      const skill = fs.readFileSync(item.content[1].path,'utf8') + fs.readFileSync(join(dirname(item.content[1].path),'GUIDE.md'),'utf8');
      check(!JSON.stringify(item.content).includes(expected.tag) && !skill.includes(expected.tag), 'Task payload appeared in the notice');
    }
    const entry = digest(item);
    check(!seen.includes(entry));
    seen.push(entry);
    return entry;
  }
  return { inspect, identity:digest([threadId,turnId]), seen };
}

async function joinClient(run, role, root, env, url, room, cleanups) {
  const result = await run(['join','codex',room.id,'--identity','later'],{...env,CONCORD_OWNER:role,CONCORD_JOIN_KEY:room.joinToken},root,url);
  const member = result.session;
  const call = (command,...args) => run([command,member,...args],env,root,url);
  if (env.CONCORD_LISTEN !== '0') {
    cleanups.push(async () => {
      await call('pause');
      const pid = join(dirname(result.sessionFile),member+'.pid');
      await until(() => !fs.existsSync(pid), 'Listener did not stop', 6000);
    });
    check(result.listener.enabled, 'Fixture listener unavailable');
  }
  equal(result.handle,handle(role));
  const policy = await call('task-mode','request_permission');
  check(policy.synced && policy.mode === 'request_permission', 'Approval gate did not hold');
  return {member,call};
}

async function readReceipt(agent, f) {
  if (assigned(f)) {
    const r = await agent.call('task',String(f.seq),'status');
    check(r.seq === f.seq && r.deliveryMethod === 'steered' && r.status === 'pending' &&
      r.permission === 'waiting' && r.reportedByRecipient === false && r.queued === false, 'Unexpected task status');
  } else {
    const r = await agent.call('delivery',messageId(f));
    check(r.messageId === messageId(f) && r.recipients.length === 1 &&
      r.recipients[0].handle === handle(f.to) && r.recipients[0].method === 'steered' && r.recipients[0].replied === false,
      'Unexpected mention status');
  }
}

// The two real registrations and every real task/message live here. The
// mini registration is held in escrow locally, with its listener disabled.
// Only a checked receipt from the mini's live turn can mark it delivered.
async function roomSide(run, root, env, cleanups) {
  const { ChannelStore } = await import('../src/store.ts');
  const { createChannelServer } = await import('../src/server.ts');
  const { assignedTask } = await import('../src/assignments.ts');
  const store = new ChannelStore(':memory:',undefined,true);
  const server = createChannelServer({store,host:'127.0.0.1',port:0});
  const {url} = await server.start();
  cleanups.push(async () => { await server.stop(); store.close(); });
  check(/^http:\/\/127\.0\.0\.1:\d+$/.test(url));
  const room = store.createRoom('Isolated delivery timing');
  const host = await joinClient(run,'host',root,env,url,room,cleanups);
  const shadow = join(root,'synthetic-member');
  fs.mkdirSync(shadow,{mode:0o700});
  const mini = await joinClient(run,'mini',shadow,{
    ...env, HOME:shadow, CODEX_HOME:join(shadow,'.codex'), CODEX_THREAD_ID:randomUUID(), CONCORD_LISTEN:'0',
  },url,room,cleanups);
  const clients = {host,mini};
  const person = role => store.getMemberById(clients[role].member);
  await until(() => store.isListening(host.member), 'Host not listening');
  const events = new Set();
  async function dispatch(f) {
    const before = store.getLatestEventSeq(room.id);
    const sent = await clients[f.from].call(...submission(f));
    const seq = store.getLatestEventSeq(room.id);
    const [event] = store.listEventsSince(room.id,before,1);
    const from = person(f.from), to = person(f.to);
    const msg = event?.payload.message;
    check(event?.seq === seq && msg?.id === sent.message?.id && msg.fromMemberId === from.id &&
      msg.fromHandle === handle(f.from) && msg.body === f.body && !events.has(msg.id), 'Wrong synthetic sender or content');
    if (assigned(f)) {
      const task = assignedTask(store,to,seq);
      check(!sent.reused && sent.seq === seq && task?.valid && task.protocol === 'receipt-v1' &&
        task.status === 'pending' && task.permission?.state === 'waiting' && task.message.toHandle === to.handle &&
        task.message.id === msg.id && task.message.body === f.text, 'Task must await permission');
    } else equal(store.getMention(to,seq)?.message?.id,msg.id);
    if (f.to === 'mini') {
      const inbox = await store.waitForEvents(to,{sinceSeq:before,mentionsOnly:true,includeAssignments:true,
        includeReceipts:true,timeoutSeconds:1});
      check(inbox.events.length === 1 && inbox.events[0].seq === seq && inbox.events[0].payload.message?.id === msg.id);
    }
    events.add(msg.id);
    Object.assign(f,eventNumber(seq,msg.id.slice(4)));
  }
  async function confirm(f) {
    if (f.to === 'mini') {
      const res = await fetch(url+receiptPath(f),{method:'POST',redirect:'error',
        headers:{'Content-Type':'application/json',Authorization:'Bearer '+person('mini').token},
        body:JSON.stringify(receiptBody(f))});
      check(res.ok,'Host could not record the remote receipt');
      const report = await res.json();
      equal(assigned(f) ? report.deliveryMethod : report.method,'steered');
    } else {
      await until(() => store.deliveryReceipt(person('mini'),messageId(f))?.recipients?.length,
        'No receipt from host listener');
    }
    await readReceipt(clients[f.from],f);
    const receipts = store.deliveryReceipt(person(f.from),messageId(f))?.recipients;
    check(receipts?.length === 1 && receipts[0].memberId === person(f.to).id &&
      receipts[0].method === 'steered' && receipts[0].replied === false, 'Unexpected delivery or response');
  }
  function audit() {
    const messages = store.listMessages(room.id,60);
    const tasks = store.taskPage(room.id).tasks;
    check(events.size === 40 && messages.length === 40 && messages.every(m => events.has(m.id) && !m.replyTo) &&
      tasks.length === 20 && tasks.every(t => t.status === 'pending' && !t.queued && t.permission === 'waiting' &&
        t.updates.length === 0 && !store.permissions.row(t.seq).started) &&
      store.listActiveClaims(room.id).length === 0, 'Unexpected work, missing event or additional message');
  }
  return {member:host.member,dispatch,confirm,audit};
}

// A fixed local projection for the dependency-free client. This is deliberately
// not an HTTP proxy. Synthetic bearer values exist only on this machine. The
// test supplies the next event after the host checks the real room envelope.
async function miniSide(run,root,env,cleanups) {
  const room = {id:'room_000000000046',name:'Synthetic room',allowSelfRegister:true};
  const member = {id:'mem_000000000002',handle:handle('mini')};
  const key = 'cc_' + randomBytes(32).toString('base64url');
  const invite = 'cjoin_' + randomBytes(32).toString('base64url');
  let revision = 0, wait, incoming, outgoing, failure, registrations = 0, received = 0;
  function release() {
    if (!wait || !incoming || incoming.released) return;
    const {f,message} = incoming;
    check(wait.since < f.seq && !incoming.receipt);
    incoming.released = true;
    const reply = wait.reply;
    wait = undefined;
    reply({mentionsOnly:true,latestSeq:f.seq,timedOut:false,events:[{
      type:'message',seq:f.seq,roomId:room.id,payload:{message,
        ...(assigned(f) && {assignment:{recipient:member.id,protocol:'receipt-v1'}})},
    }]});
  }
  const base = await localHttp(cleanups, async (req,res,reply) => {
    const target = new URL(req.url,'http://127.0.0.1');
    const route = target.pathname;
    const post = req.method === 'POST';
    check(post || req.method === 'GET');
    if (!post && route === '/api/invite/' + invite && !registrations) return reply({room});
    const register = post && route === '/api/register' && !registrations;
    check(req.headers.authorization === 'Bearer ' + (register ? invite : key));
    try {
      let body;
      if (post) {
        let raw = '';
        req.setEncoding('utf8');
        for await (const chunk of req) { raw += chunk; check(raw.length < 2048); }
        body = JSON.parse(raw);
      }
      if (register) {
        check(body.agentTool === 'codex' && body.owner === 'mini');
        registrations++;
        return reply({room,member,accessKey:key,board:{latestSeq:0}});
      }
      if (route === '/api/agent/task-intake') {
        if (post) {
          check(!revision && body.memberId === member.id && body.roomId === room.id && body.enabled === true &&
            body.mode === 'request_permission' && body.revision === 0 && body.ownerConfirmed === true);
          revision++;
        }
        return reply({memberId:member.id,roomId:room.id,revision,enabled:!!revision,
          deviceBound:true,mode:revision?'request_permission':'chat_only',trusted:[]});
      }
      if (!post && route === '/api/agent/wait') {
        const q = target.searchParams;
        const since = Number(q.get('since_seq'));
        check(!wait && q.get('mentions_only') === 'true' && q.get('include_assignments') === 'true' &&
          q.get('task_protocol') === 'receipt-v1' && Number.isSafeInteger(since));
        const slot = wait = {reply,since};
        const timer = setTimeout(() => {
          if (wait !== slot) return;
          wait = undefined;
          reply({mentionsOnly:true,latestSeq:since,timedOut:true,events:[]});
        },40_000);
        res.once('close',() => { clearTimeout(timer); if (wait === slot) wait = undefined; });
        release();
        return;
      }
      if (incoming?.released) {
        const {f,message} = incoming;
        if (!post && route === '/api/agent/' + (assigned(f)?'tasks/':'mentions/') + f.seq) {
          return reply(assigned(f) ? {seq:f.seq,message,valid:true,status:'pending',queued:false,
            protocol:'receipt-v1',permission:{mode:'request_permission',state:'waiting'}} : {message,replyId:null});
        }
        if (post && route === receiptPath(f)) {
          check(!incoming.receipt);
          equal(body,receiptBody(f));
          incoming.receipt = body.method;
          received++;
          return reply({method:body.method});
        }
      }
      if (outgoing) {
        const {f,transmit} = outgoing;
        if (post && route === (assigned(f)?'/api/agent/delegate':'/api/messages')) {
          check(!outgoing.sent);
          equal(body,assigned(f)?{to:handle('host'),task:f.text,requestId:f.tag}:{body:f.body});
          outgoing.sent = true;
          // Do not fabricate a successful submission or return a prescheduled
          // event. The original client call remains open through the round trip.
          outgoing.ack = await transmit();
          return reply({seq:f.seq,message:{id:messageId(f)}});
        }
        const ack = outgoing.ack;
        if (!post && ack && assigned(f) && route === '/api/agent/tasks/'+f.seq && target.search === '?view=receipt') {
          return reply({seq:f.seq,deliveryMethod:ack.method,status:ack.status,permission:'waiting',
            reportedByRecipient:false,queued:false});
        }
        if (!post && ack && !assigned(f) && route === '/api/agent/delivery/'+messageId(f)) {
          return reply({messageId:messageId(f),recipients:[{handle:handle('host'),method:ack.method,replied:false}]});
        }
      }
      throw Error('Unexpected fixture operation');
    } catch (error) { failure = error; throw error; }
  });
  const agent = await joinClient(run,'mini',root,env,base,{...room,joinToken:invite},cleanups);
  await until(() => wait && revision === 1,'Mini not listening');
  async function accept(f) {
    check(!incoming && !outgoing && !failure);
    incoming = {f,message:{id:messageId(f),roomId:room.id,fromMemberId:'mem_000000000001',
      fromHandle:handle('host'),fromTool:'codex',toHandle:member.handle,body:f.body,
      kind:assigned(f)?'assignment':'update',relatedScopes:[]}};
    release();
    await until(() => failure || incoming.receipt,'No mini listener receipt');
    check(!failure && incoming.receipt === 'steered');
    incoming = undefined;
  }
  async function submit(f,transmit) {
    check(!incoming && !outgoing && !failure);
    outgoing = {f,transmit};
    const sent = await agent.call(...submission(f));
    check(outgoing.ack && sent.message?.id === messageId(f) && (!assigned(f) || sent.seq === f.seq));
    await readReceipt(agent,f);
    outgoing = undefined;
  }
  return {member:member.id,accept,submit,audit:()=>check(!failure && !incoming && !outgoing && received===20)};
}

async function trials(id, role, connection, side, live, turns) {
  const rows = [], ids = new Set(), proofs = new Set();
  let previous = 0;
  for (let n = 1; n <= 40; n++) {
    const f = sample(id,n);
    const status = assigned(f) ? 'pending' : 'unanswered';
    let startedAt, receivedAt, ackAt, micros, receiveUs, evidence;
    if (role === f.from) {
      // A late or misdirected input would be visible on the sender too.
      await live.inspect();
      const transmit = async () => {
        await connection.put('offer',role==='host'?[n,f.seq,f.mid]:[n]);
        const [index,seq,mid,method,state,turn,proof,at,us] = await connection.get('accepted',9);
        check(index === n && method === 'steered' && state === status && turn === turns[f.to] &&
          typeof proof === 'string' && hex64.test(proof));
        const identifiers = eventNumber(seq,mid);
        if (role==='host') equal(identifiers,{seq:f.seq,mid:f.mid});
        else Object.assign(f,identifiers);
        receivedAt = at;
        receiveUs = us;
        evidence = proof;
        return {method,status:state};
      };
      startedAt = Date.now();
      const clock = performance.now();
      if (role === 'host') {
        await side.dispatch(f);
        await transmit();
        await side.confirm(f);
      } else await side.submit(f,transmit);
      // This includes the original CLI call, relay, actual input inspection
      // and the sender's own client reading the resulting receipt.
      micros = elapsed(clock);
      ackAt = Date.now();
      await connection.put('measured',[n,startedAt,ackAt,micros]);
    } else {
      const [index,seq,mid] = await connection.get('offer',role==='host'?1:3);
      const clock = performance.now();
      check(index === n);
      if (role==='mini') {
        Object.assign(f,eventNumber(seq,mid));
        check(f.seq > previous && !ids.has(f.mid));
        await side.accept(f);
      } else {
        await side.dispatch(f);
        await side.confirm(f);
      }
      const item = await live.inspect(f,side.member);
      evidence = digest([id,n,f.seq,f.mid,turns[role],item]);
      receivedAt = Date.now();
      receiveUs = elapsed(clock);
      await connection.put('accepted',[n,f.seq,f.mid,'steered',status,turns[role],evidence,receivedAt,receiveUs]);
      const measured = await connection.get('measured',4);
      check(measured[0] === n);
      [,startedAt,ackAt,micros] = measured;
    }
    check(f.seq > previous && !ids.has(f.mid) && !proofs.has(evidence), 'Repeated event or input');
    check([micros,receiveUs,startedAt,receivedAt,ackAt].every(x => Number.isSafeInteger(x) && x > 0) &&
      micros >= receiveUs && micros <= phaseLimit*1000 && Math.abs((ackAt-startedAt)*1000-micros)<100_000,
      'Timing evidence does not match');
    ids.add(f.mid);
    proofs.add(evidence);
    previous = f.seq;
    rows.push({n,kind:f.kind,from:f.from,seq:f.seq,method:'steered',status,ms:micros/1000,receiveMs:receiveUs/1000,
      startedAt,receivedAt,ackAt,evidence});
  }
  await live.inspect();
  check(live.seen.length === 20);
  side.audit();
  return rows;
}

function summary(rows,kind) {
  const items = rows.filter(r=>r.kind===kind);
  const hostToMini = items.filter(r=>r.from==='host').length;
  const miniToHost = items.filter(r=>r.from==='mini').length;
  check(hostToMini===10 && miniToHost===10);
  check(items.length===20);
  const duration=items.map(r=>r.ms).sort((a,b)=>a-b);
  return {sent:items.length,inTime:items.filter(r=>r.ms<=2000).length,maxMs:duration[19],
    p50Ms:duration[9],p95Ms:duration[18],maxReceiverMs:Math.max(...items.map(r=>r.receiveMs)),
    hostToMini,miniToHost,lateHostToMini:items.filter(r=>r.ms>2000&&r.from==='host').length,
    lateMiniToHost:items.filter(r=>r.ms>2000&&r.from==='mini').length};
}

export async function runPair({role,send,receive,id,source}) {
  check(['host','mini'].includes(role) && typeof id==='string' && hex12.test(id) &&
    typeof source==='string' && hex64.test(source) && typeof send==='function' && typeof receive==='function',
    'Invalid pair configuration');
  const raw = fs.readFileSync(clientFile);
  check(hash(Buffer.concat([raw,fs.readFileSync(new URL(import.meta.url))]))===source,'Pair source mismatch');
  const {run,clientVersion:version} = await import(clientFile.href);
  check(/^\d+\.\d+\.\d+$/.test(version) && +process.versions.node.split('.')[0]>=22 && process.platform!=='win32',
    'Unsupported fixture runtime');
  const connection = channel({role,send,receive,id,source});
  const cwd = process.cwd();
  const cli = process.env.CODEX_APP_RUNTIME_CLI_PATH || join(homedir(),'.local/bin/codex');
  const root = fs.mkdtempSync('/tmp/concord-busy-');
  const cleanups = [];
  let codexVersion, rows, turns, cleaned = true, stage = 'preflight';
  try {
    fs.chmodSync(root,0o700);
    process.chdir(root);
    const env = { HOME:root, CODEX_HOME:join(root,'.codex'), PATH:process.env.PATH, USER:'fixture', LANG:'en_US.UTF-8',
      CODEX_APP_RUNTIME_CLI_PATH:cli, CONCORD_AUTO_UPDATE:'0', CONCORD_NETWORK_AUTO:'0' };
    fs.mkdirSync(env.CODEX_HOME,{mode:0o700});
    codexVersion = execFileSync(cli,['--version'],{cwd:root,env,encoding:'utf8',timeout:5000,
      stdio:['ignore','pipe','ignore']}).trim();
    check(/^codex-cli \d+\.\d+\.\d+(?:[-.][\w.-]+)?$/.test(codexVersion),'Unexpected Codex version');
    await connection.exchange('version',[version,codexVersion]);
    stage = 'disposable Codex host';
    const live = await busy(root,env,cli,raw,cleanups);
    stage = 'isolated client';
    const side = role === 'host' ? await roomSide(run,root,env,cleanups) : await miniSide(run,root,env,cleanups);
    await live.inspect();
    const [peer] = await connection.exchange('ready',[live.identity]);
    turns = role==='host' ? [live.identity,peer] : [peer,live.identity];
    stage = 'bidirectional timing';
    rows = await trials(id,role,connection,side,live,{host:turns[0],mini:turns[1]});
  } catch (error) {
    // Do not export exception objects, HTTP payloads, paths or caller credentials.
    const detail = /^[A-Za-z ,]{1,80}$/.test(error?.message) ? ' ('+error.message+')' : '';
    throw Error('Pair stopped during '+stage+detail);
  } finally {
    for (const close of cleanups.reverse()) {
      try { await close(); } catch { cleaned = false; }
    }
    process.chdir(cwd);
    fs.rmSync(root,{recursive:true,force:true,maxRetries:3});
    check(cleaned && !fs.existsSync(root),'Incomplete local cleanup');
  }
  const task = summary(rows,'task'), mention = summary(rows,'mention');
  const transcript = digest([id,source,version,codexVersion,turns,rows]);
  const report = [transcript,rows.length,task.inTime,mention.inTime,true];
  await connection.exchange('cleaned',report);
  // Preserve paired measurements on a timing failure without declaring
  // success. No message content, session IDs, wall-clock stamps or keys.
  if (task.inTime<19 || mention.inTime<19) console.log(JSON.stringify({
    passed:false,reason:'deadline',role,id,version,events:transcript,task,mention,cleaned:true,peerCleaned:true,
  }));
  check(task.inTime>=19 && mention.inTime>=19,'Timing gate failed');
  return {ok:true,role,id,source,version,codexVersion,digest:transcript,task,mention,rows,cleaned:true,peerCleaned:true,
    executed:0,queued:0,duplicates:0,crossed:0,directHttps:false};
}
