/** Pure in-memory admission policy. No real transport, persistent outbox, or authority check. */
export class MentionQueue {
  constructor({deliver} = {}) { this.deliver=deliver; this.seen=new Map(); this.entries=new Map(); this.log=[]; }
  async receive(event) {
    const {key,seq,text,roomId,threadId}=event||{};
    if(typeof key!=='string'||!key||!Number.isSafeInteger(seq)||seq<=0||typeof text!=='string'||!roomId||!threadId)throw new TypeError('invalid mention');
    const old=this.seen.get(key);if(old!==undefined)return {kind:'duplicate',id:old};
    const id='mention-'+Array.from({length:3},()=>Math.random().toString(16).slice(2,10)).join('');this.seen.set(key,id);
    const entry={id,key,seq,roomId,threadId,status:'queued'};this.entries.set(id,entry);this.log.push({type:'receive',id});
    try{
      if(!this.deliver)throw new Error('unconfigured host');
      const result=await this.deliver({id,seq,text,roomId,threadId});
      if(entry.status==='withdrawn'||(typeof result==='object'&&result!==null&&result.admitted===false)){entry.status='rejected';return {kind:'rejected',id}}
      if(entry.status==='queued'){entry.status='accepted';this.log.push({type:'accepted',id})}
    }catch(e){entry.status='retry_required';this.log.push({type:'uncertain',id}); return {kind:'uncertain',id}}
    return {kind:'queued',id};
  }
  withdraw(id) {
    const e=this.entries.get(id);if(!e)return false;if(e.status!=='queued')return false;e.status='withdrawn';this.log.push({type:'withdraw',id});return true;
  }
}
