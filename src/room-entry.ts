import type { BoardSnapshot, ChannelEvent, Message } from './types.js';
import type { ChannelStore } from './store.js';
import type { PublicAddress } from './agent-directory.js';

// The room picker only needs a title, the active roster, authorization,
// unread markers and the cursor. Never replay a stub as a chat message.
function inboxHeader(message:Message,flags?:{everyone?:true;addressed?:true}) {
  const {seq,id,kind,fromMemberId,fromTool,replyTo,createdAt,toHandle}=message;
  return {seq,id,kind,fromMemberId,fromTool,replyTo,createdAt,toHandle,...flags};
}

function changeHint(e:ChannelEvent) {
  const {seq,type,actorHandle}=e;
  const m=e.payload.message as Message | undefined;
  return {seq,type,actorHandle,...(type==='claim_conflict' && {summary:e.summary,createdAt:e.createdAt}),
    payload:{...(m?.kind&&{message:{kind:m.kind}}),
      ...(!!e.payload.reviewedTask&&{reviewedTask:true}),
      ...(!!e.payload.taskChange&&{taskChange:true}),
      ...(!!e.payload.authorizedTask&&{authorizedTask:true}),
      ...(!!e.payload.queueChanged&&{queueChanged:true})}};
}

export function roomEntry(board:BoardSnapshot,view:'entry'|'chat',flags?:ReturnType<ChannelStore['inboxFlags']>) {
  return { ...board,partial:view,recentEvents:board.recentEvents.map(changeHint),
    ...(view==='entry' && {inbox:board.messages.map(m=>inboxHeader(m,flags?.get(m.id))),messages:[],historyBefore:null}) };
}

// Use a page-local index for repeated historical portraits. Room ID,
// recipient ID, original text (already redacted) and every receipt remain
// available to the task view. Never substitute a live same-name profile.
export function roomCards(page:ReturnType<ChannelStore['taskPage']>) {
  const people:PublicAddress[]=[];
  const positions=new Map<string,number>();
  function index(card?:PublicAddress) {
    if(!card)return;
    const key=JSON.stringify(card);
    const n=positions.get(key);
    if(n!==undefined)return n;
    people.push(card);
    positions.set(key,people.length-1);
    return people.length-1;
  }
  const tasks=page.tasks.map(({message,updates,...task})=>{
    const {addresses,...rest}=message;
    return {...task,message:rest,author:index(addresses?.sender),assignee:index(addresses?.recipients[0]),
      updates:updates.map(({body,createdAt,id,kind})=>({body,createdAt,id,kind}))};
  });
  return {...page,tasks,people};
}
