
const allow = autoUpdate => ({state:'allowed',autoUpdate:autoUpdate === true,tasks:false});
const path = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export const isSession = id => typeof id === 'string' && /^session-/.test(id) && path.test(id.slice(8));
export function localBinding(b) {
  return !!b && typeof b === 'object' && typeof b.base === 'string' && typeof b.roomId === 'string' && isSession(b.threadId) && (b.adapter === 'dsh' || b.adapter === 'codex');
}
/** No fallback from a malformed, missing, or revoked explicit decision. */
export function authorize({saved,intent,lease,live,room,base}) {
  if(!saved || !localBinding(saved) || saved.base !== base || saved.roomId !== room || (saved.adapter || 'codex') !== 'dsh' || !live || live.adapter !== 'dsh' || saved.memberId !== live.memberId) return {state:'not_this_room'}
  if(!intent) return {state: saved.listener?.state === 'paused' ? 'paused' : 'permission_unknown'};
  if(intent.valid !== true || typeof intent.recordId !== 'string' || !intent.recordId || intent.base !== base || intent.roomId !== room || intent.threadId !== saved.threadId || !isSession(intent.threadId) || !/^mem_[a-f0-9]+$/.test(intent.memberId)) return {state:'permission_unknown'}
  if(saved.listener?.state === 'paused' || intent.enabled === false) return {state:'paused'};
  if(intent.enabled !== true || (intent.autoUpdate !== false && intent.autoUpdate !== true) || saved.enabled !== true) return {state:'permission_unknown'};
  if(live.adapter !== 'dsh' || live.sessionId !== saved.threadId || live.memberId !== intent.memberId || saved.memberId !== intent.memberId || !/^mem_[a-f0-9]+$/.test(intent.memberId)) return {state:'permission_unknown'};
  if(lease?.state !== 'held') return {state:'busy_or_unknown'};
  if(saved.sessionId !== undefined && saved.sessionId !== saved.threadId) return {state:'permission_unknown'};
  if(typeof lease.holder !== 'string' || !lease.holder || typeof intent.holder !== 'string' || !intent.holder || lease.holder !== intent.holder || lease.identity !== intent.memberId) return {state:'permission_unknown'};
  if(saved.autoUpdate !== undefined && typeof saved.autoUpdate !== 'boolean') return {state:'permission_unknown'};
  if(intent.autoUpdate === true && saved.autoUpdate === true) return allow(true);
  return allow(false);
}
