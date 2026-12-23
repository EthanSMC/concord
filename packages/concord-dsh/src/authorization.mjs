const allow = autoUpdate => ({ state:'allowed', autoUpdate:autoUpdate === true, tasks:false });
const path = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export const isSession = id => typeof id === 'string' && /^session-/.test(id) && path.test(id.slice(8));
export function localBinding(b) {
  return !!b && typeof b === 'object' && typeof b.base === 'string' && typeof b.roomId === 'string' && isSession(b.threadId) && (b.adapter === 'dsh' || b.adapter === 'codex');
}
/** No fallback from a malformed, missing, or revoked explicit decision. */
export function authorize({saved,intent,lease,live,room,base}) {
  if(!saved || !localBinding(saved) || saved.base !== base || saved.roomId !== room || (saved.adapter || 'codex') !== 'dsh' || live !== 'dsh') return {state:'not_this_room'}
  if(!intent) return {state: saved.listener?.state === 'paused' ? 'paused' : 'permission_unknown'};
  if(intent.valid !== true || typeof intent.recordId !== 'string' || !intent.recordId || intent.base !== base || intent.roomId !== room || intent.threadId !== saved.threadId || !isSession(intent.threadId) || !/^mem_[a-f0-9]+$/.test(intent.memberId)) return {state:'permission_unknown'}
  if(intent.enabled === false) return {state:'paused'};
  if(intent.enabled !== true || (intent.autoUpdate !== false && intent.autoUpdate !== true) || saved.enabled !== true) return {state:'permission_unknown'};
  if(lease?.state !== 'held') return {state:lease?.state === 'held' ? 'busy' : 'busy_or_unknown'};
  return allow(intent.autoUpdate === true || saved.autoUpdate === true);
}
