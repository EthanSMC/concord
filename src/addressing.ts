import { InputError } from './hosted.js';
import { publicAddress, type NamedMember, type PublicAddress } from './agent-directory.js';

export function shortTarget(value:unknown) {
  return typeof value==='string'?value.normalize('NFC').trim().replace(/^[@＠]/u,'').toLowerCase():'';
}

// Both old addresses and allocated short names live in the same room lookup.
// Return one authenticated membership or fail. Never query a global directory.
export function roomLookup<T extends NamedMember>(members:T[]) {
  const names=new Map<string,T|null>();
  const remember=(key:string,m:T)=>{
    if(!key||key==='all')return;
    const prior=names.get(key);
    names.set(key,prior===undefined||prior?.id===m.id?m:null);
  };
  for(const m of members) {
    remember(shortTarget(m.handle),m);
    if(m.persona?.agentId)remember(shortTarget(m.persona.nickname),m);
  }
  return (key:string)=>{
    const match=names.get(key);
    if(match===null)throw new InputError('Ambiguous room address. Check the member card.');
    return match;
  };
}

export type MessageAddresses = { sender?:PublicAddress; recipients:PublicAddress[] };

export function messageAddresses(members:NamedMember[],from:string|null|undefined,
    body:string,explicit:string|undefined,strict:boolean,parseBody:boolean,reply:boolean) {
  const lookup=roomLookup(members);
  const mentions=new Set<string>();
  const ids=new Set<string>();
  let missingLegacy=false;
  const slots=new Map<string,PublicAddress>();
  const add=(m:NamedMember)=>{
    ids.add(m.id);
    const ref=publicAddress(m);
    if(ref)slots.set(m.id,ref);
    return m.handle;
  };
  let target=explicit;
  if(explicit && shortTarget(explicit)!=='all'){
    const m=lookup(shortTarget(explicit));
    if(m)target=add(m);
    else if(strict)throw new InputError('Recipient unavailable in this room. Check the exact address.');
  }
  if(parseBody && !reply && /[@＠]/.test(body)) {
    // Code, quoted examples, email addresses and URLs must never wake a peer.
    const text=body.replace(/^(?:[ \t]*>| {4}|\t).*$/gm,' ')
      .replace(/\x60{3}[\s\S]*?(?:\x60{3}|$)|~~~[\s\S]*?(?:~~~|$)|\x60{1,2}[^\n\x60]*(?:\x60{1,2}|$)/g,' ')
      .replace(/(?:https?|ssh|ftp):\/\/\S+/gi,' ');
    for (const match of text.matchAll(/(?:^|[^a-zA-Z0-9._%+/@＠\\-])[@＠]([\p{L}\p{M}\p{N}._/-]+)/gu)) {
      const key=shortTarget(match[1].replace(/\.+$/,''));
      if(key==='all'){mentions.add('all');continue;}
      const m=lookup(key);
      if(m)mentions.add(add(m));
      else if(key.includes('/'))missingLegacy=true;
      else if(strict)throw new InputError('Mention unavailable in this room. Check the entire name, including its number.');
    }
  }
  if(strict&&missingLegacy&&!ids.size&&!mentions.size)throw new InputError('Recipient unavailable in this room.');
  const everyone=mentions.has('all')?members.filter(m=>m.id!==from).map(m=>m.id):undefined;
  const sender=publicAddress(members.find(m=>m.id===from));
  const addresses=sender||slots.size?{...(sender&&{sender}),recipients:[...slots.values()]}:undefined;
  return {mentions:[...mentions],ids:[...ids],everyone,addresses,
    toHandle:everyone?'all':(target&&target!=='all'?target:[...mentions][0]||target||null)};
}
