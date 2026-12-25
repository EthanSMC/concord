// The bridge owns transport and its receipt journal. Only a trusted host can
// decide what reaches its inbox. No command, profile or key comes from chat.
import { join } from 'node:path';
import { readdirSync } from 'node:fs';
import { acquire, current, digest, privateDir, read, requireState, resolveBinding, save, validMember } from './binding.mjs';

const states = new Set(['admitting','unknown','absent','accepted','rejected','cancelled','suppressed','sending','sent']);
const tag = /^[a-f0-9]{64}$/;
const messageId = /^msg_[a-f0-9]{12}$/;
const secret = /(?:cadm|chuman|cc|cjoin|cnet|cbrowser|clogin)_[\w-]{12,}|authorization\s*:|-----BEGIN|\/(?:Users|home)\/|[a-z]:[\\/]|[\0-\x08\x0b-\x1f\x7f]/i;
const validSeq = n => Number.isSafeInteger(n) && n > 0;

export async function openBridge({home, base, host}) {
  for (const name of ['current','admit','lookup','withdraw']) requireState(typeof host?.[name] === 'function','host_interface_required');
  const live = current(host);
  const binding = resolveBinding(home,base,live);
  requireState(binding.allowed, binding.paused ? 'paused' : 'permission_unknown');
  requireState(validSeq(binding.cursor), 'invalid_cursor');
  const {scope,owner,revision,member} = binding;
  const key = member.accessKey;
  const lease = acquire(binding);
  const stop = new AbortController();
  const inflight = new Map();
  const deliveries = new Map();
  let dir, cursorFile, handle, waiting, timer;
  function close() {
    if (stop.signal.aborted) return;
    stop.abort();
    for (const ctl of deliveries.values()) ctl.abort();
    deliveries.clear();
    clearInterval(timer);
    lease.release();
  }
  function verifyLocal() {
    requireState(!stop.signal.aborted && lease.owns(), 'stopped');
    const active = current(host);
    requireState(active.threadId === live.threadId && active.cwd === live.cwd,'session_changed');
    const now = resolveBinding(home,base,active);
    requireState(now.scope === scope && now.member.accessKey === key && now.allowed &&
      now.revision === revision && now.owner.expiresAt === owner.expiresAt,'permission_changed');
  }
  function guard() {
    try { verifyLocal(); } catch (e) { close(); throw e; }
  }
  async function api(route, body, ms = 7000) {
    guard();
    const res = await fetch(base+'/api/'+route, {
      method:body?'POST':'GET', redirect:'error', signal:AbortSignal.any([stop.signal, AbortSignal.timeout(ms)]),
      headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
      body:body && JSON.stringify(body),
    });
    if ([401,403,409,410].includes(res.status)) close();
    requireState(res.ok,'service_'+res.status);
    const data=await res.json();
    guard();
    return data;
  }
  async function verifyHost() {
    guard();
    try { await host.verifyCurrent?.(); }
    catch { close(); throw Error('host_not_ready'); }
    guard();
  }
  async function verifyRemote() {
    await verifyHost();
    const board = await api('board');
    const self = board.members?.find(m=>m.id===owner.memberId);
    if (!(board.role === 'member' && board.room?.id === owner.roomId &&
        board.currentMember?.id === owner.memberId && self?.agentTool === 'dsh' &&
        self.roomId === owner.roomId && !self.revokedAt && self.status !== 'offline' &&
        self.handle === board.currentMember.handle && (!handle || handle === self.handle))) {
      close();
      throw Error('wrong_member');
    }
    handle = self.handle;
  }
  const eventKey = id => digest(['concord-mention-v1',scope,id]);
  const pathFor = id => {
    requireState(tag.test(id),'invalid_event');
    return join(dir,id+'.json');
  };
  function record(id, optional=false) {
    const r=read(pathFor(id),optional);
    if (r === undefined && optional) return;
    requireState(r?.eventId===id && r.scope===scope && validSeq(r.seq) && messageId.test(r.messageId) &&
      eventKey(r.messageId)===id && states.has(r.state),'invalid_receipt');
    // Reopening after a pause must not revive old unsent work. The event ID
    // stays stable so a replay cannot create a new attempt under new consent.
    if (['admitting','accepted','unknown','absent'].includes(r.state) && r.revision!==revision)
      return {...r,state:'suppressed'};
    if (r.state==='accepted' && r.admissionChecked!==true) return {...r,state:'unknown'};
    return r;
  }
  function update(r,state) {
    guard();
    const next={...r,state};
    save(pathFor(r.eventId),next);
    if (['sent','rejected','suppressed','cancelled'].includes(state)) {
      deliveries.get(r.eventId)?.abort();
      deliveries.delete(r.eventId);
    }
    return next;
  }
  const result = r => ({eventId:r.eventId,state:r.state,seq:r.seq});
  function direct(m) {
    return m?.roomId===owner.roomId && messageId.test(m.id) && validMember.test(m.fromMemberId) &&
      m.fromMemberId!==owner.memberId && m.toHandle===handle && !m.replyTo &&
      ['question','update','handoff','blocker'].includes(m.kind) &&
      typeof m.body==='string' && m.body.length<=8000;
  }
  async function original(r) {
    const info=await api('agent/mentions/'+r.seq);
    requireState(direct(info.message) && info.message.id===r.messageId,'unverified_event');
    return info;
  }
  async function reconcile(id) {
    const r=record(id);
    const info=await original(r);
    const now=record(id);
    if (info.replyId) return update(now,'sent');
    if (info.updateId) return update(now,'suppressed');
    if (!['admitting','unknown','absent'].includes(now.state)) return now;
    let receipt;
    try { receipt = await host.lookup(id); } catch { /* no positive evidence */ }
    guard();
    const latest=record(id);
    if (!['admitting','unknown','absent'].includes(latest.state)) return latest;
    const state=receipt?.eventId===id ? receipt.state : 'unknown';
    // Presence alone does not prove the original handoff was authorized.
    if (state==='present' && latest.admissionChecked===true) return update(latest,'accepted');
    return update(latest,state==='absent'?'absent':'unknown');
  }
  async function offer(r, message) {
    const id=r.eventId;
    // Reserve durably before entering any callback, including synchronous reentry.
    update({...r,revision,admissionChecked:false},'admitting');
    const event=Object.freeze({eventId:id,seq:r.seq,roomId:owner.roomId,memberId:owner.memberId,
      threadId:live.threadId,from:message.fromHandle,text:message.body});
    let proof, checkNumber=0;
    const ctl=new AbortController();
    deliveries.get(id)?.abort();
    deliveries.set(id,ctl);
    const canAdmit=async()=>{
      try {
        if (ctl.signal.aborted || deliveries.get(id)!==ctl) return false;
        const attempt=++checkNumber;
        const prior=record(id);
        if (!['admitting','accepted'].includes(prior.state)) return false;
        if (prior.state==='admitting' && prior.admissionChecked)
          update({...prior,admissionChecked:false},'admitting');
        await verifyRemote();
        const info=await original(r);
        if (ctl.signal.aborted || deliveries.get(id)!==ctl || attempt!==checkNumber ||
            info.replyId || info.updateId) return false;
        const now=record(id);
        if (now.state==='accepted') return true;
        if (now.state!=='admitting') return false;
        // Persist before returning true. An acknowledgement can be lost even
        // when the host has durably taken the event.
        update({...now,admissionChecked:true},'admitting');
        return true;
      } catch { return false; }
    };
    try { proof=await host.admit(event,{canAdmit,signal:ctl.signal}); } catch { /* reconcile later */ }
    guard();
    const latest=record(id);
    if (latest.state!=='admitting') return result(latest);
    const state=proof?.eventId===id ? proof.state : 'unknown';
    const updated=update(latest,latest.admissionChecked===true && state==='accepted'?'accepted':state==='rejected'?'rejected':'unknown');
    return result(updated);
  }
  // Single-flight is per original event, never per invocation or transport key.
  function once(id,work) {
    if (inflight.has(id)) return inflight.get(id);
    const promise=Promise.resolve().then(work).finally(()=>inflight.delete(id));
    inflight.set(id,promise);
    return promise;
  }
  async function receive(event) {
    const {message,mentionAllMemberIds,assignment}=event.payload||{};
    if (event.type!=='message'||event.roomId!==owner.roomId||assignment||mentionAllMemberIds||!direct(message)) return;
    const id=eventKey(message.id);
    return once(id,async()=>{
      guard();
      const prior=record(id,true);
      if (prior) return result(prior);
      const r={eventId:id,scope,messageId:message.id,seq:event.seq};
      const info=await original(r);
      if (info.replyId||info.updateId) return result(update(r,info.replyId?'sent':'suppressed'));
      return offer(r,info.message);
    });
  }
  function cursor() {
    const pos=read(cursorFile,true);
    if (pos===undefined) return binding.cursor;
    requireState(pos.scope===scope&&validSeq(pos.seq),'invalid_cursor');
    return Math.max(pos.seq,binding.cursor);
  }
  async function poll(timeoutSeconds) {
    requireState(Number.isInteger(timeoutSeconds)&&timeoutSeconds>=0&&timeoutSeconds<=30,'invalid_timeout');
    await verifyRemote();
    let seq=cursor();
    const batch=await api('agent/wait?mentions_only=true&since_seq='+seq+'&timeout_seconds='+timeoutSeconds,
      undefined,timeoutSeconds*1000+7000);
    requireState(batch.mentionsOnly===true && Array.isArray(batch.events) && validSeq(batch.latestSeq) &&
      batch.latestSeq>=seq,'invalid_batch');
    guard();
    const receipts=[];
    for (const event of batch.events) {
      requireState(validSeq(event.seq)&&event.seq>seq&&event.seq<=batch.latestSeq,'invalid_order');
      const receipt=await receive(event);
      if (receipt) receipts.push(receipt);
      guard();
      seq=event.seq;
      save(cursorFile,{scope,seq});
    }
    if (batch.latestSeq>seq) save(cursorFile,{scope,seq:batch.latestSeq});
    return {state:'listening',receipts};
  }
  function pollOnce({timeoutSeconds=1}={}) {
    if (!waiting) waiting=poll(timeoutSeconds).finally(()=>{waiting=undefined;});
    return waiting;
  }
  async function reply(id,text) {
    requireState(typeof text==='string'&&text.trim()&&text.length<=1200&&!secret.test(text)&&
      !text.includes(live.threadId)&&!text.includes(key),'invalid_public_reply');
    guard();
    const r=record(id);
    if (r.state==='sent') return result(r);
    if (r.state==='sending') return result(await reconcile(id));
    if (r.state!=='accepted') return result(r);
    await verifyRemote();
    const info=await original(r);
    // The child can exit or switch sessions while the HTTP read is in flight.
    await verifyHost();
    const now=record(id);
    if (now.state!=='accepted') return result(now);
    if (info.replyId||info.updateId) return result(update(now,info.replyId?'sent':'suppressed'));
    update(now,'sending');
    try {
      const sent=await api('agent/mentions/'+r.seq+'/reply',{body:text.trim()});
      requireState(messageId.test(sent.id),'reply_unconfirmed');
      return result(update(now,'sent'));
    } catch {
      // A timeout cannot disprove server acceptance. Never blindly retry this write.
      return {eventId:id,state:'sending',seq:r.seq};
    }
  }
  async function cancel(id) {
    guard();
    const r=record(id);
    if (['sent','sending'].includes(r.state)) return result(await reconcile(id));
    if (['cancelled','suppressed','rejected'].includes(r.state)) return result(r);
    const blocked=update(r,'suppressed');
    let ack;
    try {ack=await host.withdraw(id);} catch { /* suppression stands */ }
    guard();
    return result(ack?.eventId===id && ack.state==='removed' ? update(blocked,'cancelled') : blocked);
  }
  async function retry(id) {
    return once(id,async()=>{
      guard();
      const r=await reconcile(id);
      if(r.state!=='absent') return result(r);
      const info=await original(r);
      if(info.replyId||info.updateId) return result(update(r,info.replyId?'sent':'suppressed'));
      if(record(id).state!=='absent') return result(record(id));
      await verifyRemote();
      if(record(id).state!=='absent') return result(record(id));
      return offer(r,info.message);
    });
  }
  const check=id=>once(id,async()=>{guard();return result(await reconcile(id));});
  function pending() {
    guard();
    return readdirSync(dir).filter(name=>/^[a-f0-9]{64}\.json$/.test(name)).map(name=>result(record(name.slice(0,64))))
      .filter(r=>['accepted','unknown','admitting','sending'].includes(r.state));
  }
  try {
    guard();
    dir=privateDir(binding.prefix+'.bridge');
    cursorFile=join(dir,'cursor.json');
    cursor();
    await verifyRemote();
    timer=setInterval(()=>{try{guard();}catch{/* stopped */}},250);
    timer.unref?.();
    return Object.freeze({pollOnce,check,retry,cancel,reply,pending,close,
      status:()=>({running:!stop.signal.aborted,authorized:!stop.signal.aborted&&binding.allowed,
        tasks:false,autoUpdate:false})});
  } catch(e) { close(); throw e; }
}
