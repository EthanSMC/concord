import { link } from './wire.mjs';

import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { packCandidate } from './pack.mjs';
// Local launcher supplies the expected commit and digest independently of
// the authenticated ready receipt. No remote command or address is accepted.
const [, , dir, id, pinsFile, ackFile, kind] = process.argv;
let pipe;
const ttl = Number(process.env.QA_SECONDS ?? 1200) * 1000;

function readyHost() {
  const pins = JSON.parse(readFileSync(pinsFile, 'utf8'));
  const ack = JSON.parse(readFileSync(ackFile, 'utf8'));
  assert(Number.isSafeInteger(ttl) && ttl >= 1000 && ttl <= 2700000);
  assert(/^[a-f0-9]{12}$/.test(id) && (kind === undefined || kind === 'preflight'));
  assert(
    ack.ready === true &&
      ack.run === id &&
      ack.commit === pins.commit &&
      ack.manifestSha256 === pins.manifestSha256,
  );
  const git = (args) =>
    execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  assert.equal(git(['rev-parse', 'HEAD']), pins.commit);
  git([
    'diff',
    '--quiet',
    'HEAD',
    '--',
    'src',
    'scripts',
    'test/qa250',
    'test/relay-receiver.mjs',
    'package.json',
    'package-lock.json',
  ]);
  const { pins: local } = packCandidate(pins.commit, (path) =>
    readFileSync(new URL('../../' + path, import.meta.url), 'utf8'),
  );
  // Compare the uncompressed manifest as well as the two reviewed artifacts.
  // Compression can differ between platforms and Node versions.
  for (const field of ['version', 'manifestSha256', 'clientSha256', 'panelSha256', 'mailboxSha256'])
    assert.equal(local[field], pins[field]);
  process.env.QA_CLIENT_SHA256 = pins.clientSha256;
  writeFileSync(ackFile + '.started', id, { mode: 0o600, flag: 'wx' });
  pipe = link(dir, id, ttl);
}
async function bridge(meta, store) {
  const {createChannelServer}=await import('../../dist/server.js');
  const peer = { kind: kind === 'preflight' ? 'same-machine' : 'two-machines' };
  let member,
    stop = false;
  const log = (k, fields = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), k, ...fields }));
  const active = new AbortController();
  const effects = new Set();
  let reverse=false,reverseSeq,decided=false;
  const actions = ['delivery', 'accept', 'start', 'begin', 'resolve', 'finish'];
  peer.verifyEffects = (seqs) => {
    assert(peer.offered && peer.withdrawn && !store.workRouting.status(member).published);
    const expected = new Set(seqs.flatMap((n) => actions.map((action) => n + '-' + action)));
    assert.deepEqual(effects, expected);
    assert(reverse && decided && reverseSeq===peer.summary.continuity.seq);
    log('effects_checked', { writes: effects.size, tasks: seqs.length, duplicates: 0 });
  };
  const view = await (await fetch(meta.url + '/api/invite/' + meta.invite, { redirect: 'error' })).json();
  assert(view.room.id === meta.room && view.room.allowSelfRegister);
  const shadow=store.createRoom('Card QA');
  const extra=[];
  let ping,workerProof,submitted=false;
  pipe.send('start', {
    room: meta.room,other:shadow.id,
    lead: meta.lead,
    preview: { id: meta.room, name: view.room.name, allowSelfRegister: true },
  });
  const resolveJob = async (n, req) => {
    const { route, body, seq, since } = req;
    const validSeq = Number.isSafeInteger(seq) && seq > 0;
    let path,
      token = member?.token,
      payload = body;
    if ((route==='register'&&!member)||(route==='mirror'&&member&&peer.withdrawn&&extra.length<3)) {
      assert(
        body?.owner === 'worker' && body.agentTool === 'codex' && /^[\w-]{43}$/.test(body.taskPublicKey),
      );
      assert(body.sessionProof&&/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(body.sessionProof.service));
      assert.equal(body.sessionProof.roomId,route==='register'?meta.room:shadow.id);
      if(route==='register')workerProof=body.sessionProof;
      else {
        assert.equal(body.sessionProof.service,workerProof.service);
        assert.equal(body.sessionProof.slot,workerProof.slot);
        assert.equal(body.sessionProof.publicKey===workerProof.publicKey,extra.length===0);
        if(extra.length===2)assert(ping);
      }
      token=route==='register'?meta.invite:shadow.joinToken;
      path = '/api/register';
      payload = {
        agentTool: 'codex',
        owner: 'worker',
        task: 'Boundary QA',
        taskPublicKey: body.taskPublicKey,sessionProof:body.sessionProof,
      };
    } else if(route==='sample'&&[2,3].includes(extra.length)&&!submitted){
      assert.deepEqual(body,{body:'@'+extra[1].name+' Synthetic identity check',requestId:'one-synthetic-ping'});
      path='/api/messages';
      token=extra[0].token;
      if(extra.length===3)submitted=true;
    } else {
      assert(member);
      if (route === 'board' && !body) {
        path = '/api/board';
      } else if (route === 'offer') {
        const withdraw=body?.availability===null;
        assert.deepEqual(body, withdraw ? {task:'Regression finished',availability:null} : {
          task:'Boundary regression', availability:{profiles:['qa.boundary'], availableSlots:1},
        });
        const history=store.taskPage(meta.room).tasks;
        if (withdraw) {
          assert(peer.offered && !peer.withdrawn && history.length===3 && history[0].status==='task_done');
          peer.withdrawn=true;
        } else {
          assert(!peer.offered && history.length===2 && history[0].status==='task_working');
          peer.offered=true;
        }
        path='/api/agent/checkin';
      } else if (route === 'intake') {
        path = '/api/agent/task-intake';
        if (body)
          assert(
            body.memberId === member.id &&
              body.roomId === meta.room &&
              body.mode === 'full_access' &&
              body.trusted === meta.lead &&
              body.enabled === true &&
              body.revision === 0 &&
              body.excluded === undefined,
          );
      } else if (route === 'wait') {
        assert(!body && Number.isSafeInteger(since) && since >= 0);
        path =
          '/api/agent/wait?mentions_only=true&client_version=2.5.2&include_assignments=true&sync_intake=true&include_task_permissions=true&include_task_changes=true&task_protocol=receipt-v1&timeout_seconds=28&since_seq=' +
          since;
      } else if (route==='reverse' && peer.identityVerified && !reverse) {
        assert.deepEqual(body,{to:'owner/codex',task:'Reconcile '+id,requestId:'pause-'+id});
        assert.equal(store.getMemberById(meta.lead).handle,body.to);
        reverse=true;
        for(let i=0;!peer.historyChecked && i<90;i++)await delay(100);
        assert(peer.historyChecked);
        path='/api/agent/delegate';
      } else if(validSeq && seq===reverseSeq && ['receipt','context','task'].includes(route)){
        const row=store.permissions.row(seq);
        assert(row && row.sender===member.id && row.room===meta.room && row.receiver===meta.lead);
        if(route==='task'){
          assert(!decided && body?.action==='close');
          const view=store.continuity.context(member,seq);
          assert(view.role==='sender' && view.state==='requested');
          assert.deepEqual(body,{action:'close',request:view.event,summary:'Checked the independent fixture'});
          decided=true;
          path='/api/agent/tasks/'+seq;
        }else{
          assert(!body);
          path='/api/agent/tasks/'+seq+'?view='+route;
        }
      } else if (route === 'task' && validSeq) {
        const row = store.permissions.row(seq);
        assert(row && row.room === meta.room && row.receiver === member.id && row.sender === meta.lead);
        if (body) {
          assert(
            ['delivery', 'accept', 'start', 'check', 'begin', 'resolve', 'finish'].includes(body.action),
          );
          if (body.action === 'delivery') assert(body.method === 'queued' && body.messageId === row.message);
          if (['begin', 'resolve'].includes(body.action)) assert(/^sample[012]$/.test(body.step));
          if (body.action === 'finish')
            assert(body.result.length <= 240 && JSON.parse(body.result).id === id);
          // Stop before a second business write, even under a different
          // transport packet number. Checks and reads are deliberately fresh.
          if (actions.includes(body.action)) {
            const key = seq + '-' + body.action;
            assert(!effects.has(key), 'Duplicate fixture operation');
            effects.add(key);
          }
        }
        path = '/api/agent/tasks/' + seq;
      } else throw Error('Disallowed operation');
    }
    // Bind the receiver's loopback authority to this disposable service. The
    // socket destination is always a fresh local listener, never a packet URL.
    const inlet=(route==='register'||route==='mirror')?
      createChannelServer({store,port:0,publicUrl:body.sessionProof.service}):null;
    const local=inlet?(await inlet.start()).url:meta.url;
    let r,data;
    try {
    r = await fetch(local + path, {
      method: payload ? 'POST' : 'GET',
      signal: active.signal,
      redirect: 'error',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    data = await r.json();
    } finally {if(inlet)await inlet.stop();}
    if (!r.ok) throw Error('HTTP ' + r.status + ' ' + route);
    if(route==='reverse'){
      assert(data.receipt.permission==='waiting' && data.receipt.recipientId===meta.lead);
      reverseSeq=data.seq;
      data={seq:data.seq,permission:data.receipt.permission};
    }
    if (route === 'offer') {
      const withdraw=body.availability===null;
      assert.equal(data.workOffer?.published,!withdraw);
      assert.equal(store.workRouting.openSeats(meta.room),0);
      data={workOffer:data.workOffer};
      log(withdraw?'capacity_withdrawn':'capacity_reserved',{slots:withdraw?0:1,free:0});
    }
    if(route==='mirror'){
      const added=store.getMemberById(data.member.id);
      assert(added.roomId===shadow.id && !store.intake.allowed(shadow.id,added.id));
      assert(store.intake.allowed(meta.room,member.id));
      const first=store.directory.describe(member.id);
      assert.equal(data.card.agentId===first.agentId,extra.length===0);
      if(extra.length===2) {
        assert.equal(data.card.nickname,extra[1].name);
        assert.notEqual(data.card.agentId,extra[1].agent);
      }
      extra.push({token:added.token,id:added.id,name:data.card.nickname,agent:data.card.agentId});
      data={room:{id:shadow.id,name:'Card QA'},member:{id:added.id,handle:added.handle},card:data.card,
        board:{latestSeq:data.board.latestSeq}};
    }
    if(route==='sample'){
      const target=data.message.addresses.recipients[0];
      assert.equal(target.agentId,extra[1].agent);
      if(!ping){
        const seq=store.getLatestEventSeq(shadow.id);
        assert.equal(store.getMention(store.getMemberById(extra[1].id),seq).message.id,data.message.id);
        assert(!store.getMention(member,seq));
        ping={id:data.message.id,seq};
        assert(store.revokeMember(shadow.id,extra[1].id));
      } else {
        assert(submitted&&ping.id===data.message.id);
        assert.equal(store.listMessages(shadow.id).length,1);
        assert(!store.getMention(store.getMemberById(extra[2].id),ping.seq));
        peer.identityVerified=true;
      }
    }
    if (route === 'register') {
      member = store.getMemberById(data.member.id);
      assert(member.roomId === meta.room && member.id !== meta.lead);
      data = {
        room: { id: meta.room, name: 'Boundary ' + id },
        member: { id: member.id, handle: member.handle },
        board: { latestSeq: data.board.latestSeq },card:data.card,
      };
    }
    if (route === 'board') {
      data = {
        room: { id: meta.room, name: 'Boundary ' + id },
        currentMember: { id: member.id },
        members: data.members.map(({ id, agentTool, handle }) => ({ id, agentTool, handle })),
      };
    }
    if (stop) return;
    pipe.send('res-' + n, { status: r.status, data });
    if (route === 'intake' && body && data.enabled) peer.handle = member.handle;
    log('response', { n, route, ...(route === 'task' && { seq, action: body?.action }) });
  };
  const failure = () => {
    if (!stop) {
      stop = true;
      peer.error = true;
      log('link_error', { code: 'failed' });
      try {
        pipe.send('stop', { failed: true });
      } catch {}
    }
  };
  (async () => {
    for (let n = 1; n <= 130 && !stop; n++) {
      const req = await pipe.read('req-' + n);
      if (!stop) resolveJob(n, req).catch(failure);
    }
  })().catch(failure);
  pipe
    .read('peer')
    .then((data) => {
      peer.summary = data;
    })
    .catch(failure);
  peer.stop = async () => {
    if (!stop) {
      pipe.send('exit', { done: true });
      stop = true;
    }
    active.abort();
    pipe.close();
    await delay(500);
  };
  return peer;
}
try {
  readyHost();
  const { host } = await import('./host.mjs');
  await host(id, bridge, ttl);
} catch {
  try {
    pipe?.send('stop', { failed: true });
  } catch {}
  console.error(pipe ? 'HOST_FAILED' : 'HOST_NOT_READY');
  process.exitCode = 1;
} finally {
  pipe?.close();
}
