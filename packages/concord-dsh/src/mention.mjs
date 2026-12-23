/** Pure in-memory admission policy. No real transport, durable outbox, or authority check. */
export class MentionQueue {
  constructor({deliver}={}) {this.deliver=deliver;this.seen=new Map();this.entries=new Map();this.pending=new Map();this.log=[];}
  receive(event) {
    const {key,seq,text,roomId,threadId}=event||{};
    if(typeof key!=='string'||!key||!Number.isSafeInteger(seq)||seq<=0||typeof text!=='string'||!roomId||!threadId)throw new TypeError('invalid mention');
    if(this.seen.has(key))return {kind:'duplicate',id:this.seen.get(key)};
    // A caller's task may release its turn at await deliver. Only one admission
    // may own that key here; this has no cross-instance/persistence guarantee.
    if(this.pending.has(key))return this.pending.get(key).then(({entry})=>this._reply(entry));
    const entry={id:undefined,key,seq,roomId,threadId,status:'queued'};
    entry.id='mention-'+Array.from({length:3},()=>Math.random().toString(16).slice(2,10)).join('');
    this.entries.set(entry.id,entry);this.log.push({type:'receive',id:entry.id});
    const admission=this._admit(entry,text).then(()=>({entry}));this.pending.set(key,admission);
    const release=()=>{if(this.pending.get(key)===admission)this.pending.delete(key)};
    admission.then(release,release);return admission.then(()=>this._reply(entry));
  }
  async _admit(entry,text) {
    try {
      if(!this.deliver)throw Error('unconfigured host');
      const result=await this.deliver({id:entry.id,seq:entry.seq,text,roomId:entry.roomId,threadId:entry.threadId});
      if(result&&typeof result==='object'&&result.admitted===false){entry.status='rejected';this.log.push({type:'rejected',id:entry.id});return;}
    } catch {entry.status='retry_required';this.log.push({type:'uncertain',id:entry.id});return;}
    if(entry.status==='withdrawn'){entry.status='retry_required';this.log.push({type:'uncertain',id:entry.id});return;}

    entry.status='accepted';this.log.push({type:'accepted',id:entry.id});this.seen.set(entry.key,entry.id);
  }
  _reply(entry) {
    if(entry.status==='accepted')return {kind:'queued',id:entry.id};
    return {kind:entry.status==='rejected'?'rejected':'uncertain',id:entry.id};
  }
  withdraw(id) {
    const e=this.entries.get(id);if(!e||e.status!=='queued')return false;e.status='withdrawn';this.log.push({type:'withdraw',id});return true;
  }
}
