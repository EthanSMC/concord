import { roomLookup, shortTarget } from './addressing.js';
import { publicAddress, type PublicAddress } from './agent-directory.js';
import { createHash } from 'node:crypto';
import { InputError } from './hosted.js';
import { requireAccess } from './admission-proof.js';
import { githubRepoUrl } from './repository.js';
import type { ChannelStore } from './store.js';
import { fallbackRule } from './task-timeouts.js';
import { taskProgressLabels } from './task-permissions.js';
import { groupInput, type TaskGroup } from './task-groups.js';
import { requirements, routeDigest, type Requirements } from './work-routing.js';
import type { ChannelEvent, Member, Message } from './types.js';

// These are optional references for a peer, never paths to open or claim.
export function taskFiles(files: unknown) {
  if (!Array.isArray(files) || files.length > 32 ||
      files.some(path => typeof path !== 'string' || !path || path.length > 256 ||
        /[\x00-\x1f\x7f\\:*?"<>|[\]{}]/.test(path) || path.startsWith('-') ||
        path.split('/').some((part: string) => !part || part.trim() !== part ||
          /^(?:\.{1,2}|\.git|\.env(?:\..*)?|\.concord|\.codex|\.npmrc|node_modules)$/i.test(part)))) {
    throw new InputError('Provide up to 32 relative filenames as hints.');
  }
  return [...new Set<string>(files)];
}

export function publicText(text: unknown) {
  if (typeof text !== 'string' || !text.trim() || text.length > 2000 ||
      /(?:\/Users\/|\/home\/|[a-z]:\\Users\\|\.concord[/\\])|authorization\s*:\s*bearer\s|\b(?:password|api[_ -]?key|secret)\s*[:=]\s*\S+/i.test(text) ||
      /(?:cadm|cjoin|cc|chuman|clogin|cbrowser|cnet)_[\w-]{12,}|#local=|PRIVATE KEY|(?:gh[pousr]_|github_pat_|sk-)[\w-]{10,}|[\0-\x08\x0b-\x1f\x7f]/i.test(text)) {
    throw new InputError('Expected 1–2000 characters of public text without credentials.');
  }
  return text.trim();
}

// The public sentence is always an explicit field. A missing or unsafe value
// falls back to the typed state, never to the receipt, its first line or a hash.
function roomSummary(value: unknown) {
  if (typeof value !== 'string' || value.length > 160 ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|@|:\/\/|(?:^|\s)(?:[a-z]:[\\/]|[~/\\])|\b(?:token|cookie|authorization|bearer|password|secret|api[_ -]?key)\b|[a-z0-9_-]{32,}/iu.test(value)) return;
  try { return publicText(value); }
  catch (error) { if (!(error instanceof InputError)) throw error; }
}

export function deliveryId(sender: Member, requestId: unknown) {
  if (typeof requestId !== 'string' || !/^[a-zA-Z0-9._-]{1,96}$/.test(requestId)) {
    throw new InputError('Invalid task request ID.');
  }
  return createHash('sha256').update(JSON.stringify([sender.id,requestId])).digest('hex');
}

// Verify a lost response using a sender-scoped request ID. No re-dispatch,
// inspecting another member's outbox or matching against goal text.
export function dispatchStatus(store: ChannelStore, sender: Member, requestId: unknown) {
  const actor = store.getMemberByToken(sender.token);
  if (!actor || actor.id !== sender.id || actor.roomId !== sender.roomId || sender.revokedAt ||
      actor.agentTool === 'human' || store.admission.directOnly(actor.id)) return null;
  const item = store.findAssignment(actor.roomId, deliveryId(actor, requestId));
  if (!item || item.message.fromMemberId !== actor.id) return null;
  const decision = store.workRouting.prior(item.seq);
  return { ...item, receipt:taskReceipt(store,actor,item.seq),
    ...(decision && { selection: { reason:String(decision.reason) } }) };
}

type AssignmentInput = {
  reviewMode?: unknown; reworkOf?: unknown; group?: unknown; fallback?:unknown;
  to?: unknown; task?: unknown; files?: unknown; recipientId?: unknown; confirmRecipientId?:unknown; repoUrl?: unknown; requestId?: unknown; forwardOf?: unknown;
};

// REST and MCP clients without a request identifier still get safe replay
// semantics. An intentional repeat of identical work needs a new request ID.
export function submitTask(store:ChannelStore, sender:Member, input:AssignmentInput & { requirements?:unknown }) {
  if(input.confirmRecipientId!==undefined&&input.requestId===undefined)throw new InputError('Confirm only the original new request ID.');
  if (input.group!==undefined && input.requestId===undefined) throw new InputError('Grouped work requires a stable request ID.');
  if ((input.reviewMode !== undefined && input.reviewMode !== 'review' && input.reviewMode !== 'rework') ||
      (input.reworkOf !== undefined && (input.reviewMode !== 'rework' || input.requirements !== undefined)) ||
      ((input.reviewMode !== undefined || input.reworkOf !== undefined) && input.requestId === undefined)) {
    throw new InputError('Use a tracked request ID and a direct recipient for repairs.');
  }
  const requestId=input.requestId===undefined ? 'auto-'+createHash('sha256').update(JSON.stringify([
    sender.roomId,sender.id,input.to,input.task,input.files??[],input.forwardOf??null,
  ])).digest('hex') : input.requestId;
  if (input.requirements === undefined) {
    const { requirements: _unused, ...direct } = input;
    return { ...assignTask(store,sender,{...direct,requestId}), selection: undefined };
  }
  // Selection is only available when the sender explicitly supplied requirements.
  // A malformed target must never silently fall through to a different recipient.
  const parsed = requirements.safeParse(input.requirements);
  if (!parsed.success || input.to !== undefined || input.recipientId !== undefined) {
    throw new InputError('Provide one target or a valid work profile, never both.');
  }
  return store.intake.atomic(events => routeTask(store, sender, input, parsed.data, events));
}

function routeTask(store: ChannelStore, sender: Member, input: AssignmentInput & {requirements?:unknown},
  query: Requirements, events: ChannelEvent[]) {
  const actor = store.getMemberByToken(sender.token);
  if (!actor || sender.revokedAt || actor.id !== sender.id || actor.roomId !== sender.roomId ||
      actor.agentTool === 'human' || store.admission.directOnly(actor.id)) {
    throw new InputError('An active room agent is required.');
  }
  if (Object.keys(input).some(key => !['to','task','files','repoUrl','requestId','forwardOf','requirements','reviewMode','group'].includes(key))) {
    throw new InputError('Unexpected task fields.');
  }
  const task = publicText(input.task);
  const files = input.files === undefined ? [] : taskFiles(input.files);
  const repo = githubRepoUrl(store.getRoom(actor.roomId)?.repoUrl);
  if (input.repoUrl !== undefined && input.repoUrl !== repo) throw new InputError('The room repository has changed.');
  const parent = input.forwardOf === undefined ? null : input.forwardOf;
  if (parent !== null && (typeof parent !== 'number' || !Number.isSafeInteger(parent) || parent < 1)) {
    throw new InputError('Unknown parent task.');
  }
  const criteria = routeDigest(query);
  const group = groupInput(input.group,parent!==null);
  const requestId = input.requestId === undefined ? 'auto-' + createHash('sha256').update(
    JSON.stringify(['route-v1',actor.roomId,actor.id,criteria,task,files,parent])
  ).digest('hex') : input.requestId;
  const deliveryKey = deliveryId(actor, requestId);
  store.workQueue.checkImmediate(deliveryKey);
  if(store.directory.pending(deliveryKey))throw new InputError('This request requires a named recipient.');
  const existing = store.findAssignment(actor.roomId, deliveryKey);
  if (existing) {
    store.reviews.checkReplay(existing.seq,input.reviewMode,input.reworkOf);
    store.taskGroups.checkReplay(existing.seq,actor,group,parent!==null);
    const job = store.permissions.row(existing.seq);
    const route = store.workRouting.prior(existing.seq);
    if (!route || route.criteria !== criteria || !job || job.sender !== actor.id || job.goal !== task ||
        job.files !== JSON.stringify(files) || job.parent !== parent || job.repo !== repo) {
      throw new InputError('This request ID already belongs to a different task.');
    }
    return { ...existing, reused:true, receipt:taskReceipt(store,actor,existing.seq),
      selection:{ reason:String(route.reason), profile:query.profile } };
  }
  const selected = store.workRouting.choose(actor,query,{task,files,parent,repo});
  if (!selected) return {sent:false, state:'unassigned', reason:'no_available_match', requestId} as const;
  const result = enqueue(store,actor,{to:selected.handle,recipientId:selected.id,task,files,
    requestId,repoUrl:repo,forwardOf:parent ?? undefined,reviewMode:input.reviewMode,group},events,undefined,query);
  store.workRouting.remember(result.seq,query,selected.reason);
  return {...result,selection:{reason:selected.reason,profile:query.profile}};
}

export class RecipientChanged extends InputError {
  constructor(readonly recipient:PublicAddress, readonly requestId:unknown) {
    super('The recipient changed. Verify the new member before confirming this request.');
  }
  publicResult() {
    return {sent:false, state:'recipient_changed',requestId:this.requestId,recipient:this.recipient};
  }
}

export function assignTask(store: ChannelStore, sender: Member, input: AssignmentInput) {
  const result=store.intake.atomic(events => {
    try {return enqueue(store,sender,input,events);}
    catch(error) {
      // Only the unconfirmed intent is committed. No task or side effect has started.
      if(error instanceof RecipientChanged && !events.length)return error;
      throw error;
    }
  });
  if(result instanceof RecipientChanged)throw result;
  return result;
}

// Only the queue can supply a pre-reserved delivery key. This argument is
// separate from the untrusted assignment body, including for direct clients.
export function dispatchFromQueue(store: ChannelStore, sender: Member, key: string,
  goal: {task:string; files:string[]; repo:string|null; reviewMode?:string; group?:TaskGroup}, query:Requirements, events:ChannelEvent[],previous?:number) {
  const selected = store.workRouting.choose(sender,query,{...goal,parent:null},
    previous?store.permissions.row(previous)?.receiver:undefined);
  if (!selected) return null;
  const result = enqueue(store,sender,{to:selected.handle,recipientId:selected.id,task:goal.task,
    files:goal.files,repoUrl:goal.repo,reviewMode:goal.reviewMode,group:goal.group},events,key,query,!!previous);
  store.workRouting.remember(result.seq,query,selected.reason);
  return result.seq;
}

function enqueue(store: ChannelStore, sender: Member, input: AssignmentInput, events: ChannelEvent[], reservedKey?:string,automatic?:Requirements,replacement=false) {
  const current = store.getMemberByToken(sender.token);
  if (sender.revokedAt || !current || current.id !== sender.id || current.roomId !== sender.roomId ||
      current.agentTool === 'human') throw new InputError('An active room agent is required.');
  const target = shortTarget(input.to);
  if(!target||target==='all')throw new InputError('Choose one other agent in this room.');
  const repoUrl = githubRepoUrl(store.getRoom(sender.roomId)?.repoUrl);
  if (input.repoUrl !== undefined && input.repoUrl !== repoUrl) throw new InputError('The room repository has changed.');
  const task = publicText(input.task);
  const files = input.files === undefined ? [] : taskFiles(input.files);
  if (Object.keys(input).some(k=>!['to','task','files','recipientId','confirmRecipientId','repoUrl','requestId','forwardOf','fromHandle','fromMemberId','byAdmin','reviewMode','reworkOf','group','fallback'].includes(k))) {
    throw new InputError('Unexpected task fields.');
  }
  const parent = input.forwardOf === undefined ? null : input.forwardOf;
  if (parent !== null && (typeof parent !== 'number'||!Number.isSafeInteger(parent)||parent<1)) throw new InputError('Unknown parent task.');
  const inherited = parent!==null || input.reworkOf!==undefined;
  const group = groupInput(input.group,inherited);
  const fallback=fallbackRule(input.fallback);
  if(fallback){
    if(inherited||automatic||input.requestId===undefined)throw new InputError('Only a fresh named assignment may specify a fallback.');
    store.workRouting.priorReceiver(sender,fallback,repoUrl);
  }
  let deliveryKey = reservedKey;
  if (input.requestId !== undefined) {
    deliveryKey = deliveryId(sender, input.requestId);
    store.workQueue.checkImmediate(deliveryKey);
    const previous = store.findAssignment(sender.roomId, deliveryKey);
    if (previous) {
      store.timeouts.checkReplay(previous.seq,fallback);
      store.reviews.checkReplay(previous.seq,input.reviewMode,input.reworkOf);
      store.taskGroups.checkReplay(previous.seq,current,group,inherited);
      if (store.workRouting.prior(previous.seq)) throw new InputError('This request ID already belongs to a different task.');
      const privateTask=store.permissions.row(previous.seq);
      // Locate the durable request first. A recycled short name must never
      // select a different receiver on retry, even after the first one left.
      const original=previous.message.addresses?.recipients[0];
      const receiverId=privateTask?.receiver??original?.memberId;
      if ((input.recipientId!==undefined && input.recipientId!==receiverId) ||
          (input.confirmRecipientId!==undefined && input.confirmRecipientId!==receiverId) ||
          (target!==previous.message.toHandle && target!==original?.nickname.toLowerCase())) {
        throw new InputError('This request ID already belongs to a different task.');
      }
      if (privateTask ? (privateTask.goal!==task ||
          privateTask.files!==JSON.stringify(files) || privateTask.parent!==parent || privateTask.repo!==repoUrl)
        : (previous.message.body !== task ||
          JSON.stringify(previous.message.relatedScopes) !== JSON.stringify(files) || parent!==null)) {
        throw new InputError('This request ID already belongs to a different task.');
      }
      return { ...previous, reused: true, receipt:taskReceipt(store,current,previous.seq) };
    }
  }
  const receiver=roomLookup(store.listPublicMembers(sender.roomId))(target);
  const address=publicAddress(receiver);
  if(!receiver||!address||receiver.agentTool==='human'||receiver.id===sender.id||
     store.admission.directOnly(receiver.id)||(input.recipientId!==undefined&&input.recipientId!==receiver.id)) {
    throw new InputError('Choose one other agent in this room.');
  }
  store.intake.requireOpen(sender.roomId,receiver.id,sender.id);
  const intent=createHash('sha256').update(JSON.stringify([sender.roomId,sender.id,target,task,files,parent,repoUrl,
    input.reviewMode,input.reworkOf,group,...(fallback?[fallback]:[])])).digest('hex');
  if(!store.directory.requireDestination(sender.id,address,deliveryKey,
    address.nickname.toLowerCase()===target,intent,input.confirmRecipientId)) {
    throw new RecipientChanged(address,input.requestId);
  }
  const permission=store.permissions.prepare(current,receiver.id,repoUrl,task,files,parent);
  const message = store.postMessage(sender.roomId, {
    kind: 'assignment', fromMemberId: sender.id, fromHandle: current.handle, fromTool: current.agentTool,
    toHandle: receiver.handle, body: task, relatedScopes: [],
    assignment: { recipient: receiver.id, repoUrl, protocol: 'receipt-v1', deliveryKey },
  }, events, !reservedKey);
  const seq=store.getLatestEventSeq(sender.roomId);
  store.directory.remember(sender.id,address,deliveryKey);
  store.permissions.add(seq,message.id,current,receiver.id,repoUrl,task,files,parent,permission);
  store.reviews.track(seq,input.reviewMode,input.reworkOf);
  store.timeouts.register(seq,inherited?undefined:automatic,fallback,replacement);
  store.taskGroups.link(seq,current,group,repoUrl,parent ?? (typeof input.reworkOf==='number' ? input.reworkOf : null));
  return { seq, message, reused: false, receipt:taskReceipt(store,current,seq) };
}

type Envelope = { recipient: string; repoUrl: string | null; byAdmin?: true; protocol?: 'receipt-v1' | 'signing-v1' };

function envelope(store: ChannelStore, member: Member, seq: number) {
  if (!Number.isSafeInteger(seq) || seq < 1 || member.revokedAt || member.agentTool === 'human' ||
      store.getMemberByToken(member.token)?.id !== member.id) return null;
  const [event] = store.listEventsSince(member.roomId, seq - 1, 1);
  if (event?.seq !== seq || event.type !== 'message') return null;
  const message = event.payload.message as Message;
  const assignment = event.payload.assignment as Envelope | undefined;
  if (!assignment || message?.kind !== 'assignment' || message.roomId !== member.roomId) return null;
  return { message, assignment };
}

export function assignedTask(store: ChannelStore, member: Member, seq: number) {
  const item = envelope(store, member, seq);
  if (!item) return null;
  const { message, assignment } = item;
  // A generic Task reply cannot authorize or complete a signed operation.
  if (assignment.protocol === 'signing-v1') return null;
  if (assignment.recipient !== member.id || message.toHandle !== member.handle || message.fromMemberId === member.id) return null;
  const sender = message.fromMemberId ? store.getMemberById(message.fromMemberId) : null;
  const verified = assignment.byAdmin
    ? message.fromMemberId === null && message.fromTool === 'human'
    : !!sender && !sender.revokedAt && sender.roomId === member.roomId && sender.agentTool === message.fromTool;
  const valid = verified && store.getMemberById(member.id)?.status !== 'offline' &&
    githubRepoUrl(store.getRoom(member.roomId)?.repoUrl) === assignment.repoUrl;
  const progress = store.assignmentProgress(member, message.id);
  const open = progress.status !== 'pending' || store.intake.allowed(member.roomId, member.id, seq);
  const row=store.permissions.row(seq);
  const authorized=valid && row && store.permissions.canRead(row);
  const permission=row&&valid ? store.permissions.details(row):undefined;
  const privateMessage=authorized ? {...message,body:row.goal,relatedScopes:JSON.parse(row.files) as string[]} : message;
  return { seq, message:privateMessage, protocol: assignment.protocol ?? 'legacy',
    valid: !!(valid && open && (!row || authorized)), ...progress, permission,
    ...(row && { receiptFormat: 'summary-v1', publicSummary: progress.result,
      continuity: 'pause-v1',routing:store.timeouts.info(seq), ...store.continuity.publicState(row,progress.status) }),
    result:row?(authorized?row.result:null):progress.result };
}

export function feedbackRole(store:ChannelStore, member:Member, seq:number) {
  const item=envelope(store,member,seq);
  if(!item?.message.fromMemberId || item.assignment.byAdmin)return;
  const from=store.getMemberById(item.message.fromMemberId), to=store.getMemberById(item.assignment.recipient);
  if(!from || !to || from.id===to.id || [from,to].some(m=>m.roomId!==member.roomId||m.revokedAt||
      m.agentTool==='human'||store.admission.directOnly(m.id)))return;
  if(from.id===member.id)return 'sender' as const;
  if(to.id===member.id)return 'recipient' as const;
}

// Status can be read by either endpoint. Only the addressed member can write.
export function taskReceipt(store: ChannelStore, member: Member, seq: number) {
  const item = envelope(store, member, seq);
  if (!item || (item.message.fromMemberId !== member.id && item.assignment.recipient !== member.id)) return null;
  const recipient = store.getMemberById(item.assignment.recipient);
  if (!recipient || recipient.roomId !== member.roomId) return null;
  const {status, result, at, queued, deliveryMethod} = store.assignmentProgress(recipient, item.message.id);
  const row=store.permissions.row(seq);
  if (row && (!store.getMemberById(row.sender) || store.getMemberById(row.sender)?.revokedAt || recipient.revokedAt)) return null;
  const feedback=store.feedbackHistory(member,seq);
  const review=store.reviews.get(seq);
  return { seq, status, queued, deliveryMethod, result:row?(store.permissions.canRead(row)?row.result:null):result, at,
    ...(feedback.length && {feedback}),
    ...(row?.sender===member.id && store.timeouts.info(seq)?.event && {originalMessageId:row.message}),
    ...(row?.state==='closed' && row.sender===member.id && store.permissions.canRead(row) &&
      store.continuity.publicState(row,status).closure?.state==='resolved' && {independentReview:true}),
    recipientId:recipient.id, ...(review && {review}),
    ...(item.message.addresses?.recipients[0] && {recipient:item.message.addresses.recipients[0]}),
    ...(row&&{permission:store.permissions.state(row),unresolved:store.permissions.unresolved(row.seq),publicSummary:result,routing:store.timeouts.info(seq),
      ...store.continuity.publicState(row,status)}),
    from: recipient.handle, reportedByRecipient: status !== 'pending',
    untrusted: true, recipientRevoked: !!recipient.revokedAt };
}

const blockReasons = {
  disabled: ['I’m not taking tasks right now. Please check my task settings.', '我已暂停接单，请先检查接单设置。'],
  delivery: ['The task could not reach my conversation. Please check the connection.', '任务没能送到我的对话里，请检查连接。'],
  repository: ['I could not verify the task. Please check the project and recipient.', '我没能核实这项任务，请确认项目和接收人。'],
  conflict: ['The files I need are already in use. Please coordinate with the current owner.', '这项任务要改的文件已经有人在处理，请先协调一下。'],
  workspace: ['I could not open my workspace. Please check the local setup.', '我没能打开工作目录，请检查本机环境。'],
  scope: ['I need permission to continue. Please check the task scope.', '我没有继续操作的权限，请确认任务范围。'],
  tests: ['I could not verify the tests. Please check the results and test environment.', '我没能确认测试通过，请检查测试结果和运行环境。'],
  review: ['I need your help to continue. Please check my original conversation.', '我需要你帮忙确认一下，请查看我的原对话。'],
} as const;

type ReceiptInput = {
  action?: unknown; reason?: unknown; result?: unknown; summary?: unknown; commit?: unknown; files?: unknown; step?:unknown;outcome?:unknown;
  method?: unknown; messageId?: unknown; pass?: unknown;
  recheckMinutes?:unknown; block?:unknown; request?:unknown; evidence?:unknown;closureEvent?:unknown;
};

export function updateTask(store: ChannelStore, member: Member, seq: number, input: ReceiptInput) {
  if(input.recheckMinutes!==undefined && input.action!=='block')throw new InputError('Only a new block can request a recheck.');
  if(input.action==='recheck_receipt' || input.action==='request_close' || input.action==='close' ||
     input.action==='return' || input.action==='reassign'){
    return store.intake.atomic(events=>{
      const row=store.permissions.row(seq);
      if(!row || row.room!==member.roomId || !taskReceipt(store,member,seq))return null;
      if(input.action==='recheck_receipt')store.continuity.acknowledge(member,row,input.block,input.outcome);
      else store.continuity.change(member,row,input,roomSummary(input.summary),events);
      return taskReceipt(store,member,seq);
    });
  }
  if (input.action === 'review') {
    if (Object.keys(input).some(k=>!['action','pass','closureEvent'].includes(k))) throw new InputError('Only a review decision may be shared.');
    return store.intake.atomic(events => {
      if (!store.reviews.decide(member,seq,input.pass,events,input.closureEvent)) return null;
      return taskReceipt(store,member,seq);
    });
  }
  if(input.action==='cancel') return store.permissions.cancel(member,seq);
  if(input.action==='check'||input.action==='begin'||input.action==='resolve'){
    return store.permissions.check(member,seq,input.action,input.step,input.outcome);
  }
  return store.intake.atomic(events => report(store, member, seq, input, events));
}

function report(store: ChannelStore, member: Member, seq: number, input: ReceiptInput, events: ChannelEvent[]) {
  const task = assignedTask(store, member, seq);
  if (!task) return null;
  const { message, status } = task;
  const zh = /\p{Script=Han}/u.test(message.body);
  const row=store.permissions.row(seq);
  const receipt = () => {
    const value=taskReceipt(store, member, seq);
    if(!value) throw new InputError('This assignment is no longer valid.');
    return value;
  };
  if(row?.state==='closed') throw new InputError('Task already closed.');
  if(row && store.continuity.pending(row))throw new InputError('Waiting for the original sender to review closure.');
  if (input.action === 'delivery') {
    if (!task.valid || task.protocol !== 'receipt-v1' || input.messageId !== message.id ||
        Object.keys(input).some(key => !['action', 'method', 'messageId'].includes(key))) {
      throw new InputError('Invalid task delivery receipt.');
    }
    store.recordDelivery(member, message.id, input.method, status === 'pending');
    store.timeouts.contact(seq);
    return receipt();
  }
  if (status === 'task_done' || (status === 'task_declined' && row?.state!=='allowed')) return receipt();
  if (!task.valid) throw new InputError('This assignment is no longer valid.');
  if (input.action === 'queued') {
    if (status === 'pending') { store.recordDelivery(member, message.id, 'queued', true);store.timeouts.contact(seq); }
    return receipt();
  }
  // Existing clients can close their in-flight work using their original
  // commit receipt, but no receipt causes file, Git, claim or test actions.
  const action = input.action;
  requireAccess((row && store.permissions.state(row)==='allowed') || action==='decline' || action==='block',
    'owner_permission_required',403);
  const summary = roomSummary(input.summary);
  let kind: keyof typeof taskProgressLabels;
  let body: string;
  if (action === 'accept' || action === 'start') {
    if (status === 'task_working' || (action === 'accept' && status === 'task_accepted')) return receipt();
    if (row && status === 'task_blocked') {
      requireAccess(input.block===undefined || input.block===store.continuity.block(row),'stale_pause',409);
      requireAccess(!store.permissions.unresolved(row.seq),'reconcile_required',409);
      store.workRouting.requireResumeSeat(row.room, row.receiver, seq);
    }
    kind = action === 'accept' ? 'task_accepted' : 'task_working';
    body = input.result === undefined ? summary ?? taskProgressLabels[kind] : publicText(input.result);
  } else if (action === 'finish') {
    if (!['task_accepted', 'task_working'].includes(status)) throw new InputError('Accept the task before reporting completion.');
    kind = 'task_done';
    body = input.result === undefined && typeof input.commit === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.commit)
      ? input.commit : publicText(input.result ?? summary);
  } else if (action === 'decline' || action === 'block') {
    if (action === 'block' && status === 'task_blocked') return receipt();
    kind = action === 'block' ? 'task_blocked' : 'task_declined';
    body = input.result === undefined && typeof input.reason === 'string' && Object.hasOwn(blockReasons, input.reason)
      ? blockReasons[input.reason as keyof typeof blockReasons][zh ? 1 : 0] : publicText(input.result ?? input.reason ?? summary);
  } else throw new InputError('Invalid task receipt.');
  if (row) {
    store.continuity.clear(seq);
    store.timeouts.stop(seq);
    store.permissions.report(row, kind, body);
  }
  store.postMessage(member.roomId, {
    fromMemberId: member.id, fromHandle: member.handle, fromTool: member.agentTool,
    kind, replyTo: message.id, toHandle: message.fromHandle,
    body: summary ?? taskProgressLabels[kind], relatedScopes: [],
  }, events);
  if (input.recheckMinutes!==undefined) {
    requireAccess(row && task.protocol==='receipt-v1','unsupported_recheck',409);
    store.continuity.schedule(row,member,events.at(-1)!.seq,input.recheckMinutes);
  }
  return receipt();
}
