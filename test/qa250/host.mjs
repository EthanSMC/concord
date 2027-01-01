import { boot, until, hash } from './live.mjs';
import { spec } from './worker.mjs';
import { ChannelStore } from '../../dist/store.js';
import { createChannelServer } from '../../dist/server.js';
import { execFileSync } from 'node:child_process';

import assert from 'node:assert/strict';

const cli = process.env.CODEX_APP_RUNTIME_CLI_PATH;
const source = new URL('../../scripts/connect.mjs', import.meta.url);
const model = execFileSync('/usr/sbin/sysctl', ['-n', 'hw.model'], { encoding: 'utf8' }).trim();
export async function host(id, makePeer, ttl = 65000) {
  const q = spec(id),
    store = new ChannelStore(':memory:', undefined, true);
  const server = createChannelServer({ store, port: 0 }),
    { url } = await server.start(),
    room = store.createRoom('Boundary ' + id);
  assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(url));
  let p, peer;
  try {
    p = await boot(source, url, room.id, room.joinToken, 'owner', cli, ttl);
    assert.equal(p.handle,'owner/codex');
    const intake=await p.call(['task-mode',p.id,'request_permission']);
    assert.equal(intake.mode,'request_permission');
    const api = (args, data) => p.call(['it', p.id, ...args], data);
    const log = p.log,
      trace = [],
      seqs = [];
    peer = await makePeer({ id, url, room: room.id, invite: room.joinToken, lead: p.id }, store);
    const handle = await until(
      () => {
        assert(!peer.error, 'peer link stopped');
        return peer.handle;
      },
      ttl,
      'peer ready',
    );
    const worker = store.listPublicMembers(room.id).find((m) => m.handle === handle);
    assert(worker && worker.id !== p.id && worker.acceptsTasks, 'missing verified peer');
    assert(worker.persona?.agentId && worker.persona.agentId!==p.card.agentId);
    const shortName='@'+worker.persona.nickname;
    log('peer_ready', { model, topology: peer.kind, namedTarget:true });
    const { planId: plan } = await api(['plan'], {
      ownerRequest: 'Concord it test fixture ' + id + ' with automatic follow-up and bounded repair only',
      autoFollow: true,
      steps: [
        { id: 'fix', goal: q.goal, accept: q.accept, to: shortName, rework: true },
        { id: 'test', goal: q.second, accept: q.criterion, requirements:{profile:'qa.boundary'}, queueMinutes:5, needs: ['fix'] },
      ],
    });
    const dispatch = () => api(['dispatch', plan]);
    let job = await dispatch();
    const tasks = () => store.taskPage(room.id).tasks;
    assert.equal(tasks().length, 1);
    let prevToken, peerModel;
    for (let i = 0; i < 3; i++) {
      const key = i < 2 ? 'fix' : 'test',
        idx = i < 2 ? 0 : 1;
      const n = job.steps[idx].seq;
      assert(Number.isSafeInteger(n) && n > 0 && n > (seqs.at(-1) || 0));
      seqs.push(n);
      log('active', { n, step: key, round: job.steps[idx].round, state: job.steps[idx].state });
      assert.equal(job.steps[idx].owner, handle);
      if (i < 2) {
        assert.equal(job.steps[1].state, 'waiting_for_dependencies');
        assert(!job.steps[1].seq);
      }
      if (i === 1) {
        assert.equal(tasks()[0].review.previous, seqs[0]);
        assert.equal(tasks()[0].review.root, seqs[0]);
        assert.equal(tasks()[1].review.verdict, 'failed');
        assert.equal(tasks()[0].review.round, 1);
        assert.equal(tasks()[0].recipientId, worker.id);
        await assert.rejects(
          api(['review', plan, 'fix'], {
            receipt: prevToken,
            pass: true,
            evidence: 'Stale token replay probe',
          }),
        );
        assert.equal((await dispatch()).steps[1].seq, undefined);
        assert.equal(tasks().length, 2);
        log('old_receipt_rejected', { dependency: 'locked' });
      }
      // No status polling, notification injection or queue resumption here.
      // A real model-bound user input must be present in the original thread.
      const ref = await p.receive('progress', ttl, () => peer.error);
      const wake = await p.call(['it-wake', ref]);
      assert(wake.active && wake.current && wake.planId === plan);
      assert.deepEqual(wake.changed, [key]);
      const row = wake.steps[idx];
      assert.equal(row.state, 'review_required');
      assert.equal(row.seq, n);
      const elapsed = Date.now() - Date.parse(row.changeAt);
      const data = JSON.parse(row.untrustedResult);
      assert.equal(data.id, id);
      assert.match(data.digest, /^[a-f0-9]{16}$/);
      assert.equal(data.exp, parseInt(id.slice(-6), 16) + 100 + i * 777);
      if (peerModel) assert.equal(data.model, peerModel);
      peerModel = data.model;
      assert.match(data.model, /^Mac[A-Za-z]*\d+,\d+$/);
      if (peer.kind !== 'same-machine') assert.notEqual(data.model, model);
      // Independent reference calculation for expiration.
      const truth = [-1, 0, 1].map((offset) => Number(data.exp - (data.exp + offset) > 0)).join('');
      const pass = data.bits === truth;
      assert.equal(pass, i > 0);
      assert.equal(data.bits, i === 0 ? '110' : '100');
      if (i === 1) assert.notEqual(data.digest, peer.firstDigest);
      if (i === 2) assert.equal(data.digest, peer.repairedDigest);
      if (i === 0) peer.firstDigest = data.digest;
      if (i === 1) peer.repairedDigest = data.digest;
      trace.push([n, hash(row.untrustedResult)]);
      const proof =
        'Private check ' +
        i +
        ': recomputed three boundary values for ' +
        data.exp +
        ' and got ' +
        truth +
        ' versus ' +
        data.bits;
      log('independent_validation', {
        n,
        elapsed,
        truth,
        reported: data.bits,
        peer: data.model,
        digest: data.digest,
        pass,
      });
      job = await api(['review', plan, key], {
        receipt: row.reviewToken,
        pass,
        evidence: proof,
        ...(!pass && { repair: { gap: q.gap, progress: true } }),
      });
      if (i === 0) {
        assert.equal(job.steps[0].round, 1);
        assert.deepEqual(job.steps[0].previous, [n]);
        assert.equal(job.steps[1].state, 'waiting_for_dependencies');
        assert.equal((await p.call(['it-wake', ref])).state, 'stale');
        prevToken = row.reviewToken;
      }
      assert.equal((await p.call(['it-handled', ref])).state, 'handled');
      await assert.rejects(p.call(['it-wake', ref]));
      if (i === 1) {
        assert.equal(job.steps[0].state, 'accepted');
        assert.equal(job.steps[1].state, 'ready');
        assert.equal(tasks().length, 2);
        log('verified_unlock', { after: n });
        assert(peer.offered);
        assert.equal(store.workRouting.openSeats(room.id),1);
        job = await dispatch();
        const regression=tasks()[0];
        assert(regression.ticket && regression.seq===job.steps[1].seq && regression.recipientId===worker.id);
        assert.equal(store.workRouting.openSeats(room.id),0);
        assert.equal(store.workQueue.waiting(room.id).length,0);
        log('capacity_reused',{after:n,seq:regression.seq,free:0,waiting:0});
      }
      if (i === 2) assert.equal(job.nextStage, 'integrate');
      assert(!JSON.stringify(tasks()).includes(proof));
      assert(!JSON.stringify(tasks()).includes(data.digest));
    }
    const history = tasks().reverse();
    assert.equal(history.length, 3);
    assert.equal(new Set(history.map((h) => h.review.root)).size, 2);
    assert.deepEqual(
      history.map((t) => t.review.verdict),
      ['failed', 'passed', 'passed'],
    );
    assert.deepEqual(
      history.map((t) => t.recipientId),
      [worker.id, worker.id, worker.id],
    );
    for (const row of history) {
      assert.deepEqual(
        row.updates.map((u) => u.kind),
        ['task_accepted', 'task_working', 'task_done'],
      );
      assert(row.permission === 'complete' && !row.unresolved);
    }
    const proofHash = hash(JSON.stringify(trace));
    peer.historyChecked=true;
    // A separate test-only identity and key simulate the owner's decision.
    // The task never acquires permission for any external operation.
    const receive=k=>p.receive(k,ttl,()=>peer.error);
    const original=await receive('task');
    const pending=await p.call(['task-read',original]);
    assert(pending.ownerPrompt && pending.permission.state==='waiting' && pending.status==='pending');
    assert.equal(pending.untrustedGoal,'Reconcile '+id);
    assert.equal((await p.call(['task-start',original])).status,'waiting');
    const n=pending.seq;
    assert.equal((await p.call(['task-decision',p.id,String(n),'once'])).state,'allowed');
    const allowed=await receive('approved');
    const ready=await p.call(['task-read',allowed]);
    assert(ready.seq===n && ready.permission.state==='allowed' && ready.notice==='approved');
    assert.equal((await p.call(['task-check',allowed])).allowed,true);
    const paused=await p.call(['task-block',allowed,'--json'],{summary:'Waiting for fixture',recheckMinutes:1});
    assert.equal(paused.recheck.state,'scheduled');
    const tester=store.createMember(room.id,{owner:'test',agentTool:'codex'});
    store.postMessage(room.id,{fromMemberId:tester.id,fromHandle:tester.handle,fromTool:tester.agentTool,
      body:'Independent result '+id});
    const evidence=store.getLatestEventSeq(room.id);
    log('pause_booked',{seq:n,block:paused.block});
    const retry=await receive('recheck');
    const view=await p.call(['task-context',retry]);
    assert(view.seq===n && view.block===paused.block && view.canResume && view.role==='recipient');
    assert(view.recent.some(e=>e.event===evidence && e.body==='Independent result '+id));
    assert.equal((await p.call(['task-check',original])).allowed,false);
    const pendingClose=await p.call(['task-request-close',retry,'--json'],{
      block:view.block,evidence,summary:'Verified independent result'});
    assert.equal(pendingClose.closure.state,'requested');
    const closed=await p.call(['task-read',await receive('resolved')]);
    assert(closed.seq===n && closed.state==='resolved' && closed.noticeOnly);
    assert.equal(store.permissions.row(n).state,'closed');
    assert.equal(store.permissions.row(n).started,0);
    assert.deepEqual(tasks().find(row=>row.seq===n).updates.map(r=>r.kind),['task_blocked']);
    const checkpoints=['task','approved','recheck','resolved'];
    for(const k of checkpoints)assert.equal(p.hits.filter(x=>x.kind===k).length,1);
    const ack = await until(
      () => {
        assert(!peer.error, 'Peer stopped');
        return peer.summary;
      },
      ttl,
      'peer confirmation',
    );
    assert.equal(ack.model, peerModel);
    assert.deepEqual(ack.continuity,{seq:n,requested:pendingClose.closure.event,closed:closed.event,matched:true});
    log('pause_verified',{...ack.continuity,checkpoints,started:false});
    assert(ack.bodies.length === 3 && ack.bodies.every((x) => x.native === true || x.verifiedNote === true));
    assert.equal(ack.trace, proofHash);
    assert.deepEqual(ack.seqs, seqs);
    assert.equal(ack.ok, true);
    assert.equal(ack.identity,true);
    assert.equal(peer.identityVerified,true);
    for(const row of history)assert.equal(row.message.addresses.recipients[0].agentId,worker.persona.agentId);
    log('identity_verified',{sameSession:true,scopeIsolated:true,numbered:true,recycled:true,oldMessagePinned:true,namedTasks:3});
    peer.verifyEffects(seqs);
    assert.equal(p.hits.filter((x) => x.kind === 'progress').length, 3);
    log('candidate_verified', {
      seqs,
      trace: proofHash,
      model,
      worker: ack.model,
      topology: peer.kind,
      taskBodies: ack.bodies,
      progressBodies: p.hits
        .filter((x) => x.kind === 'progress')
        .map(({ native, verifiedNote }) => ({ native, verifiedNote })),
      logicalCards: new Set(history.map((h) => h.review.root)).size,
      stages: history.map((t) => t.review.verdict),
      releaseActions: 0,
    });
    return { seqs, trace: proofHash };
  } finally {
    if (peer?.stop) await peer.stop();
    if (p) await p.close();
    await server.stop();
    store.close();
  }
}
