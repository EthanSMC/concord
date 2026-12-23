export class MentionQueue {
  constructor({deliver,scopeOf,reconcileHost}={}) {this.deliver=deliver;this.scopeOf=scopeOf;this.reconcileHost=reconcileHost;this.seen=new Map();this.entries=new Map();this.pending=new Map();this.unresolved=new Map();this.log=[];}
  receive(event) {
    const {eventId,key,seq,text,roomId,threadId}=event||{};
    if(typeof key!=='string'||!key||!Number.isSafeInteger(seq)||seq<=0||typeof text!=='string'||!roomId||!threadId)throw new TypeError('invalid mention');
    // Application-level authorization injected by a trusted host, not authentication.
    let okay=false;try{okay=typeof this.scopeOf==='function'&&this.scopeOf(event)===true}catch{}if(!okay)return {kind:'rejected'};
    // Stable identity is authenticated by the host. Only this in-process table and its
    // explicit host ledger lookup provide dedup; there is no durable outbox guarantee.
    const id=eventId??key;
    if(typeof id!=='string'||!id)return {kind:'rejected'};
    // Scope for alias sharing is checked on THIS candidate before joining an existing ID.
    // Scope is not a revocable capability: injected scopeOf must remain accurate after removal.
    // No accepted, retry_required, or rejected record can be changed by an earlier admission.
    const done=this.seen.get(id);if(done!==undefined)return {kind:'duplicate',id:done};
    const inFlight=this.pending.get(id);if(inFlight)return inFlight;
    const original=this.unresolved.get(id);
    if(original?.status==='retry_required'){
      const lookup=this.reconciling?.get(id);return lookup||this._resolve(original);
    }
    const entry={id:undefined,key:id,seq,roomId,threadId,text,status:'queued'};
    entry.id='mention-'+Array.from({length:3},()=>Math.random().toString(16).slice(2,10)).join('');
    this.entries.set(entry.id,entry);this.log.push({type:'receive',id:entry.id});
    return this._flight(entry,()=>this._admit(entry));
  }
  _flight(entry,operation,kind='admit') {
    const id=entry.key;let finish;const pending=new Promise(resolve=>{finish=resolve});
    if(kind==='reconcile'){if(!this.reconciling)this.reconciling=new Map();this.reconciling.set(id,pending);}
    const flightKey=kind==='reconcile'?`reconcile:${id}`:id;
    this.pending.set(flightKey,pending);
    const settle=()=>{if(this.pending.get(flightKey)===pending)this.pending.delete(flightKey);if(this.reconciling?.get(id)===pending)this.reconciling.delete(id);};
    const snapshot=()=>{finish(Object.freeze({kind:'uncertain',id:entry.id}));};
    let result;try{result=Promise.resolve(operation())}catch{settle();snapshot();return}
    result.then(()=>{
      // A refusal/unknown result from a read is not a verdict on the original act.
      const refused=kind!=='admit'&&entry.status==='rejected';
      const uncertain=entry.status==='queued'||entry.status==='withdrawn'||(kind!=='admit'&&entry.status==='retry_required');
      const receipt=refused?{kind:'rejected',id:entry.id}:uncertain?{kind:'uncertain',id:entry.id}:this._reply(entry);
      if(entry.status==='queued'||entry.status==='retry_required'){
        entry.status='retry_required';this.unresolved.set(id,entry);
      }
      // An explicit refusal/error describes this query, not the original delivery.
      // Keep the original record unknown for authorized later arrivals.
      const later=kind==='reconcile'&&entry.status==='rejected'?'retry_required':entry.status;
      // Settle the lookup and flight before waking any awaiters. The delivery
      // receipt stays frozen at its original value even if later transitions occur.
      settle();entry.status=later;void this._reply(entry);finish(Object.freeze(receipt));
    },()=>{settle();snapshot()},kind);
    // The advertised receive promise is this sealed first receipt, not a view of
    // later state changes. Retain an alias for callers reading explicit flight receipts.
    pending.flight=pending;
    return pending;
  }
  async _admit(entry) {
    if(entry.status!=='queued')return;
    let acknowledged=false;
    try {
      if(typeof this.deliver!=='function')throw Error('unconfigured host');
      const result=await this.deliver({id:entry.id,seq:entry.seq,text:entry.text,roomId:entry.roomId,threadId:entry.threadId});
      // Native host admission returns undefined after its pending-or-claimed confirmation.
      // Explicit admitted:false rejects; every other return is indeterminate.
      if(result?.admitted===false){if(entry.status==='queued'){entry.status='rejected';this.log.push({type:'rejected',id:entry.id});}}
      acknowledged=!result||result.admitted===true;

    } catch {}
    // A pre-existing terminal status (withdrawn, rejected, accepted) takes priority.
    if(entry.status!=='queued')return;
    if(acknowledged){entry.status='accepted';this.log.push({type:'accepted',id:entry.id});this.seen.set(entry.key,entry.id);}
    else{entry.status='retry_required';this.log.push({type:'uncertain',id:entry.id});}
  }
  _reply(entry) {if(entry.status==='accepted')return {kind:'queued',id:entry.id};return {kind:entry.status==='rejected'?'rejected':'uncertain',id:entry.id}}
  // Explicitly inspect a host ledger after an unknown response; never assert absence.
  // An absent canonical marker permits one guarded attempt sharing the original
  // flight reservation. A positive present marker reconciles only this original receipt.
  async retry(id) {
    const entry=this.entries.get(id);
    if(!entry)return {kind:'uncertain'};
    if(entry.status==='accepted')return {kind:'duplicate',id:entry.id};
    const held=this.reconciling?.get(entry.key);if(held)return held;
    if(entry.status!=='retry_required'||typeof this.reconcileHost!=='function')return {kind:'uncertain',id};
    let okay=false;try{okay=this.scopeOf(entry)===true}catch{}if(!okay)return {kind:'rejected',id};
    // Reserve before querying or awaiting host code, so no arrival can slip between
    // absence and delivery. Removal marks the original flight in the same table.
    return this._resolve(entry);
  }
  _resolve(entry) {
    let lookup;
    const flight=this._flight(entry,async()=>{
      const result=await this.reconcileHost({key:entry.key,roomId:entry.roomId,threadId:entry.threadId});
      if(result?.present===true){
        if(result.key===entry.key){
          if(entry.status!=='retry_required'||this.reconciling?.get(entry.key)!==lookup)return;
          entry.status='accepted';this.log.push({type:'reconciled',id:entry.id});this.seen.set(entry.key,entry.id);return;
        }
        entry.status='rejected';this.log.push({type:'rejected',id:entry.id});return;
      }
      if(result?.present===null&&result.key===null){
        // The read could not prove presence or absence; no admission and no verdict.
        return;
      }
      if(result?.present!==false||result.key!==entry.key){entry.status='rejected';this.log.push({type:'rejected',id:entry.id});return;}
      let okay=false;try{okay=this.scopeOf(entry)===true}catch{}
      if(!okay){entry.status='rejected';this.log.push({type:'rejected',id:entry.id});return;}
      if(entry.status!=='retry_required')return;
      // Reset only this still-reserved, still-authorized original after positive
      // absence. No concurrent receive/retry/withdraw can target another flight.
      entry.status='queued';await this._admit(entry);
    },'reconcile');
    lookup=flight;
    // This call's result is the reconciliation outcome, including a terminal
    // rejection or uncertainty; the initial receive promise stays sealed.
    return flight;
  }
  withdraw(id) {const e=this.entries.get(id);if(!e||e.status!=='queued')return false;e.status='withdrawn';this.log.push({type:'withdraw',id});return true}
}
