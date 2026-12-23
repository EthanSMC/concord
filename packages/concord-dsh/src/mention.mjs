/** Pure in-memory admission policy. No real transport, persistent outbox, or authority check. */
export class MentionQueue {
  constructor({deliver} = {}) { this.deliver=deliver; this.seen=new Map(); this.entries=new Map(); this.log=[]; }
  async receive(event) {
    const {key,seq,text,roomId,threadId}=event||{};
    if(typeof key!=='string'||!key||!Number.isSafeInteger(seq)||seq<=0||typeof text!=='string'||!roomId||!threadId)throw new TypeError('invalid mention');
    const prior=this.seen.get(key);if(prior!==undefined)return {kind:'duplicate',id:prior};
    const id='mention-'+Array.from({length:3},()=>Math.random().toString(16).slice(2,10)).join('');
    const entry={id,key,seq,roomId,threadId,status:'queued'};this.entries.set(id,entry);this.log.push({type:'receive',id});
    let result;
    try{
      if(!this.deliver)throw new Error('unconfigured host');
      result=await this.deliver({id,seq,text,roomId,threadId});
      if(result&&typeof result==='object'&&result.admitted===false){
        entry.status='rejected';this.log.push({type:'rejected',id});return {kind:'rejected',id};
      }
    }catch(e){entry.status='retry_required';this._remember(entry);this.log.push({type:'uncertain',id});return {kind:'uncertain',id}}
    if(entry.status==='withdrawn'){entry.status='retry_required';this.log.push({type:'uncertain',id});return {kind:'uncertain',id}}
    if(entry.status==='queued'){entry.status='accepted';this.log.push({type:'accepted',id})}
    // Only an explicit positive delivery receipt claims a key. Earlier rejection
    // and uncertainty retain any key already claimed by a prior valid delivery.
    this._remember(entry);
    return {kind:'queued',id};
  }
  _remember(entry){if(!this.seen.has(entry.key))this.seen.set(entry.key,entry.id)}
  withdraw(id) {
    const e=this.entries.get(id);if(!e)return false;if(e.status!=='queued')return false;e.status='withdrawn';this.log.push({type:'withdraw',id});return true;
  }
}
