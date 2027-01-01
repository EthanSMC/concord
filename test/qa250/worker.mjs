import { boot, hash } from './live.mjs';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
export function spec(id) {
  assert(/^[a-f0-9]{12}$/.test(id));
  return {
    goal: 'Invitation QA ' + id + ' compute past, equal, future',
    accept: 'Valid strictly before expiry. Equal must expire.',
    gap: 'At exact expiry the sample returned valid. Require strictly before.',
    second: 'Regression check ' + id + ' repeat at another timestamp',
    criterion: 'All three boundary cases must pass on the repaired file.',
  };
}
export async function worker(source, meta, ttl, stopped) {
  const { url, room, invite, lead, id } = meta,
    rules = spec(id);
  assert(
    /^http:\/\/127\.0\.0\.1:\d+$/.test(url) &&
      /^room_[a-f0-9]{12}$/.test(room) &&
      /^mem_[a-f0-9]{12}$/.test(lead) &&
      /^cjoin_[a-zA-Z0-9_-]+$/.test(invite),
  );
  const p = await boot(source, url, room, invite, 'worker', process.env.CODEX_APP_RUNTIME_CLI_PATH, ttl);
  try {
    const mode = await p.call(['task-mode', p.id, 'full_access', lead]);
    assert(mode.synced && mode.mode === 'full_access');
    const model = execFileSync('/usr/sbin/sysctl', ['-n', 'hw.model'], { encoding: 'utf8' }).trim();
    assert(/^Mac[A-Za-z]*\d+,\d+$/.test(model));
    const seqs = [],
      trace = [],
      file = join(p.work, 'sample.json');
    p.log('ready', { model });
    for (let i = 0; i < 3; i++) {
      const ref = await p.receive('task', ttl, stopped);
      assert(/^[1-9]\d*$/.test(ref));
      const task = (action, ...opts) => p.call(['task-' + action, ref, ...opts]);
      const taskInfo = await task('read'),
        n = taskInfo.seq;
      assert(
        n === Number(ref) &&
          taskInfo.session === p.id &&
          taskInfo.status === 'pending' &&
          taskInfo.permission?.state === 'allowed',
      );
      assert(n > (seqs.at(-1) || 0));
      seqs.push(n);
      const exact =
        i === 2
          ? rules.second + '\nAcceptance criteria: ' + rules.criterion
          : rules.goal +
            '\nAcceptance criteria: ' +
            rules.accept +
            (i === 1 ? '\n\n#' + seqs[0] + ' · ' + rules.gap : '');
      assert(taskInfo.untrustedGoal === exact, 'Unexpected task. No operation performed.');
      assert.equal((await task('check')).allowed, true);
      assert.equal((await task('accept')).status, 'task_accepted');
      assert.equal((await task('start')).status, 'task_working');
      const key = 'sample' + i;
      assert.equal((await task('begin', key)).execute, true);
      // Fixed non-executable sample: a deliberately inclusive comparison, then
      // the repaired boundary. No command, path or code comes from any packet.
      if (i === 0) fs.writeFileSync(file, JSON.stringify({ strict: false }), { flag: 'wx', mode: 0o600 });
      if (i === 1) {
        assert.equal(JSON.parse(fs.readFileSync(file)).strict, false);
        fs.writeFileSync(file, JSON.stringify({ strict: true }), { mode: 0o600 });
      }
      const strict = JSON.parse(fs.readFileSync(file)).strict;
      const exp = parseInt(id.slice(-6), 16) + 100 + i * 777;
      const bits = [exp - 1, exp, exp + 1].map((now) => Number(strict ? now < exp : now <= exp)).join('');
      const body = { id, model, exp, bits, digest: hash(fs.readFileSync(file)).slice(0, 16) };
      const result = JSON.stringify(body);
      assert.equal((await task('resolve', key, 'done')).state, 'done');
      if (i === 1) {
        // Still holding the repair slot. The receiver itself advertises one
        // capacity for the downstream regression in the temporary room.
        const offer=await p.call(['checkin',p.id,'Boundary regression','--offer','qa.boundary','--slots','1']);
        assert.equal(offer.workOffer.published,true);
        p.log('slot_offered',{slots:1});
      }
      const end = await p.call(['task-finish', ref, '--json'], {
        result,
        summary: 'Boundary sample ' + (i + 1) + ' ready.',
      });
      assert(end.status === 'task_done' && end.result === result);
      trace.push([n, hash(result)]);
      p.log('reported', { n, round: i, bits, digest: body.digest });
    }
    const withdrawn=await p.call(['checkin',p.id,'Regression finished','--withdraw']);
    assert.equal(withdrawn.workOffer.published,false);
    p.log('slot_withdrawn',{slots:0});
    await delay(500);
    assert.equal(p.hits.filter((h) => h.kind === 'task').length, 3);
    // The same real worker thread enters another synthetic room. Two separate
    // read-only, model-free threads on the same runtime exercise collisions.
    const joinOther=thread=>p.call(['join','codex',meta.other,'--identity','later'],null,{
      CONCORD_JOIN_KEY:meta.shadowInvite,CONCORD_LISTEN:'0',CONCORD_NETWORK_AUTO:'1',CODEX_THREAD_ID:thread,
    });
    const fresh=async()=> (await p.rpc('thread/start',{modelProvider:'fixture',model:'gpt-5.4',
      cwd:p.work,ephemeral:false,approvalPolicy:'never',sandbox:'read-only'})).thread.id;
    const self=await joinOther(p.thread);
    assert(self.connected && self.session!==p.id && self.card.agentId===p.card.agentId);
    assert.equal(self.card.nickname,p.card.nickname);
    assert.equal(self.card.portrait,p.card.portrait);
    const second=await joinOther(await fresh());
    assert(second.connected && second.card.agentId!==self.card.agentId && second.card.portrait!==self.card.portrait);
    assert(second.card.nickname.startsWith(self.card.nickname.split('-')[0]+'-'));
    const body='@'+second.card.nickname+' Synthetic identity check';
    const send=()=>p.call(['post',self.session,'--request-id','one-synthetic-ping',body]);
    const first=await send();
    assert.equal(first.message.addresses.recipients[0].memberId,second.session);
    const third=await joinOther(await fresh());
    assert.equal(third.card.nickname,second.card.nickname);
    assert(third.card.agentId!==second.card.agentId && third.card.portrait!==second.card.portrait);
    const replay=await send();
    assert.equal(replay.message.id,first.message.id);
    assert.equal(replay.message.addresses.recipients[0].agentId,second.card.agentId);
    p.log('confirmed_public_identity',{sameSession:true,numbered:true,recycled:true,oldMessagePinned:true});
    // A fourth, synthetic job reverses the roles. No external effect is
    // attempted. The peer must receive a closure request in this same thread.
    const pause=await p.call(['assign',p.id,'owner/codex','Reconcile '+id,'--request-id','pause-'+id]);
    assert(pause.permission==='waiting' && Number.isSafeInteger(pause.seq));
    const ref=await p.receive('closure',ttl,stopped);
    const view=await p.call(['task-read',ref]);
    assert(view.seq===pause.seq && view.role==='sender' && view.noticeOnly && view.readOnly && view.untrusted);
    assert(view.state==='requested' && view.permission==='allowed' && !view.unresolved);
    assert.equal(view.goal,'Reconcile '+id);
    assert.equal(view.evidence.body,'Independent result '+id);
    assert(view.evidence.event>view.block && view.recent.some(e=>e.event===view.evidence.event));
    const decision=await p.call(['task-close',ref,'--json'],{request:view.event,summary:'Checked the independent fixture'});
    assert(decision.permission==='closed' && decision.closure.state==='resolved');
    p.log('closure_checked',{seq:view.seq,requested:view.event,closed:decision.closure.event});
    const inputs = p.hits.filter((x) => x.kind === 'task');
    const record = {
      model,
      seqs,
      trace: hash(JSON.stringify(trace)),
      ok: true, identity:true,
      continuity:{seq:view.seq,requested:view.event,closed:decision.closure.event,
        matched:p.hits.filter(x=>x.kind==='closure'&&(x.native||x.verifiedNote)).length===1},
      bodies: inputs.map((x) => ({ native: x.native, verifiedNote: x.verifiedNote })),
    };
    p.log('peer_summary', record);
    return record;
  } finally {
    await p.close();
  }
}
