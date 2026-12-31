// Local preview of pre-review Task rooms. This adapter receives a bound read
// function, not a token, a browser-supplied URL or a writable room client.
import {personaFor} from '../src/agent-personas.ts';
import {previewText,titleKey} from '../src/task-display.ts';
export {previewText,titleKey};

export class AccessEnded extends Error {
  constructor(){super('Room access ended');}
}
const assertScope = ok => { if(!ok) throw new AccessEnded(); };
const number = n=>Number.isSafeInteger(n) && n>0;
const receipts = new Set(['task_accepted','task_working','task_blocked','task_declined','task_done']);
const permissions = new Set(['waiting','allowed','denied','cancelled','complete','stopped']);

function time(raw) {
  if (typeof raw!=='string'||!Number.isFinite(Date.parse(raw))) throw Error('Unverified event time');
  return new Date(raw).toISOString();
}
function name(raw) {
  if (typeof raw!=='string'||!raw||raw.length>256) throw Error('Unverified handle');
  return previewText(raw);
}

// Pseudonyms and tiles are per preview. Never persist a room session ID or a
// credential in the browser. Members arriving later cannot renumber the cast.
export function previewSource({read,check,labels=new Map(),titles=new Map()}) {
  const identities=new Map();
  const reserved=new Map(labels), taken=new Set();
  let nextFace=0;
  function member(id,handle) {
    if (!id) return undefined;
    if (!identities.has(id)) {
      const label=reserved.get(handle);
      const preferred=label?.portrait;
      const pinned=Number.isSafeInteger(preferred)&&preferred>=0&&!taken.has(preferred);
      while (taken.has(nextFace) || [...reserved.values()].some(x=>x.portrait===nextFace)) nextFace++;
      const index=pinned?preferred:nextFace++;
      taken.add(index);
      identities.set(id,{id:'p'+(identities.size+1),handle,persona:personaFor(index),
        ...(pinned && label.label && {previewLabel:label.label})});
    }
    const identity=identities.get(id);
    assertScope(identity.handle===handle);
    return identity;
  }
  async function head(){
    const b=await read('/api/board');
    assertScope(b?.role==='member' && b.currentMember?.id && b.room?.id && check(b));
    if (!Array.isArray(b.members)||!Number.isSafeInteger(b.latestSeq)) throw Error('Incomplete board');
    return b;
  }
  function adapt(b,raw){
    const room=b.room.id;
    const members=b.members.filter(m=>m.agentTool!=='human'&&!m.revokedAt).map(m=>{
      assertScope(m.roomId===room && m.id);
      return {...member(m.id,name(m.handle)),agentTool:name(m.agentTool),
        status:m.status==='offline'?'offline':'unknown', listeningForMentions:m.listeningForMentions===true};
    });
    assertScope(members.some(m=>m.id===identities.get(b.currentMember.id)?.id));
    const tasks=raw.map(card=>{
      const m=card.message;
      assertScope(m.roomId===room && m.kind==='assignment' && m.id && card.recipientId);
      if (!Array.isArray(card.updates)||(!receipts.has(card.status)&&card.status!=='pending') ||
          (card.updates.at(-1)?.kind??'pending')!==card.status ||
          (card.permission!=null&&!permissions.has(card.permission))) throw Error('Unverified task state');
      const fromHandle=name(m.fromHandle),toHandle=name(m.toHandle);
      const sender=member(m.fromMemberId,fromHandle), receiver=member(card.recipientId,toHandle);
      const id='t'+card.seq;
      const updates=card.updates.map((u,i)=>{
        assertScope(u.roomId===room && u.replyTo===m.id && u.fromMemberId===card.recipientId &&
          u.fromHandle===m.toHandle && receipts.has(u.kind));
        return {id:id+'u'+i,kind:u.kind,createdAt:time(u.createdAt),body:previewText(u.body),roomId:'selected',
          fromMemberId:receiver.id,fromHandle:toHandle,toHandle:fromHandle,replyTo:id};
      });
      const body=previewText(m.body);
      const shortTitle=previewText(titles.get(titleKey(room,card.seq,body))).slice(0,80);
      return {
        seq:card.seq,recipientId:receiver.id,status:card.status,permission:card.permission,
        ...(shortTitle && {shortTitle}),
        queued:card.queued===true,unresolved:card.unresolved===true,updates,
        message:{id,roomId:'selected',fromHandle,fromMemberId:sender?.id,toHandle,kind:'assignment',
          createdAt:time(m.createdAt),body,relatedScopes:[]},
      };
    });
    return {asOf:new Date().toISOString(),version:String(b.version).match(/^\d+\.\d+\.\d+$/)?.[0]??'',
      board:{room:{id:'selected',name:name(b.room.name)},members,reportHistory:true},tasks};
  }
  return async function snapshot(){
    // Keep one coherent cut while fetching history. A busy room can be
    // re-read on the next refresh; never show incomplete or mixed pages.
    for(let attempt=0;attempt<2;attempt++){
      const b=await head(),tasks=[];
      let cursor=Number.MAX_SAFE_INTEGER;
      for(;;){
        const page=await read('/api/tasks'+(tasks.length?'?before='+cursor:''));
        if(!Array.isArray(page?.tasks)||page.tasks.length>50||page.waiting?.length) throw Error('Unknown task format');
        for(const item of page.tasks){
          assertScope(item?.message?.roomId===b.room.id);
          if (!number(item.seq)||item.seq>=cursor||item.group||item.review) throw Error('Invalid sequence or unsupported task schema');
          cursor=item.seq;tasks.push(item);
        }
        if (page.before===null) break;
        if (!page.tasks.length||page.before!==cursor||tasks.length>=10000) throw Error('Invalid cursor');
      }
      const end=await head();
      assertScope(end.room.id===b.room.id && end.currentMember.id===b.currentMember.id);
      if (end.latestSeq===b.latestSeq && (!tasks.length||tasks[0].seq<=end.latestSeq)) return adapt(end,tasks);
    }
    throw Error('Room changed during pagination');
  };
}
