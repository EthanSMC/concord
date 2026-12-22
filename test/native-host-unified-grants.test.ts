import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync,readFileSync,readdirSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createPrivateKey,randomBytes,sign } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ChannelStore } from '../src/store.js';
import { createChannelServer } from '../src/server.js';
import { run } from '../scripts/native-host.mjs';
import { wireHost } from './support/native-host-wire.js';
const repo='https://github.com/example/private';

test('explicit ongoing, finite extension, fresh credentials after expiry, terminal revocation and legacy migration',
 {skip:process.platform==='win32'?'POSIX private-file sidecar':false},async t=>{
  const root=mkdtempSync(join(tmpdir(),'host-grant-v2-')), dbPath=join(root,'db');
  let store=new ChannelStore(dbPath,undefined,true);
  let server=createChannelServer({store,port:0}); const {url}=await server.start();
  t.after(async()=>{ await server.stop();store.close();rmSync(root,{recursive:true,force:true}); });
  const request=(path:string,body:unknown,headers:Record<string,string>={})=>fetch(url+'/api/'+path,{
    method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
  const ownerResponse=await request('human/create',{name:'Owner'},{Origin:url});
  const owner=(await ownerResponse.json()).id,cookie=ownerResponse.headers.get('set-cookie')!.split(';')[0];
  const roomRes=await request('rooms',{name:'Room',repoUrl:repo},{Origin:url,Cookie:cookie,Authorization:'Bearer '+owner});
  const roomId=(await roomRes.json()).room.id;
  const auth={Origin:url,Cookie:cookie,Authorization:'Bearer '+owner+':'+roomId};
  const review=(op:string,data:Record<string,unknown>={})=>request('room/native-hosts/'+op,{roomId,...data},auth);
  const client=(tool:string)=>{
    const home=mkdtempSync(join(root,'host-'));
    const cmd=(op:string)=>run(['host-'+op,tool,roomId,repo],{},home,url,Readable.from([]));
    const rec=()=>{const dir=join(home,'.concord-host-pairing-v1');return JSON.parse(readFileSync(join(dir,readdirSync(dir)[0]),'utf8'));};
    return {cmd,rec};
  };
  const a=client('dot'),b=client('grok'),c=client('grok');
  const A=await a.cmd('pair'),B=await b.cmd('pair'),C=await c.cmd('pair');
  const d=(p:any)=>({id:p.requestId,fingerprint:p.fingerprint});
  const approve=(p:any,duration?:string)=>review('approve',{...d(p),...(duration?{duration}:{})});
  const extend=(p:any)=>review('extend-grant',{...d(p),duration:'ongoing'});
  assert.equal((await approve(A,'ongoing')).status,200);
  assert.equal((await approve(A,'24h')).status,409);
  assert.equal((await approve(B)).status,200);
  assert.equal((await approve(C,'24h')).status,200);
  const aMember=await a.cmd('claim'),bMember=await b.cmd('claim'),cMember=await c.cmd('claim');
  assert.deepEqual([aMember.duration,aMember.expiresAt,aMember.taskMode,aMember.tasks,aMember.wake],['ongoing',null,'chat_only',false,'poll-only']);
  assert.equal(bMember.duration,'24h'); assert.ok(Number.isSafeInteger(bMember.expiresAt));
  assert.equal((await review('extend-grant',{...d(B),fingerprint:'1'.repeat(64),duration:'ongoing'})).status,403);
  assert.equal((await extend(B)).status,200); assert.equal((await extend(B)).status,200);
  const upgraded=await b.cmd('status'); assert.equal(upgraded.memberId,bMember.memberId);assert.equal(upgraded.expiresAt,null);
  const old=c.rec(); const clock=Date.now; const mocked=t.mock.method(Date,'now',()=>clock()+25*3600000);
  assert.equal((await a.cmd('status')).state,'connected');assert.equal((await b.cmd('status')).state,'connected');
  assert.equal((await c.cmd('status')).state,'expired');assert.equal((await extend(C)).status,409);
  assert.equal((await c.cmd('pair')).requestId,C.requestId); // No implicit renewal.
  const fresh=await c.cmd('reapply');assert.equal(fresh.state,'pending');assert.notEqual(fresh.requestId,C.requestId);assert.equal(fresh.fingerprint,C.fingerprint);
  const newRecord=c.rec();assert.equal(newRecord.identityKeys.publicKey,old.identityKeys.publicKey);assert.notEqual(newRecord.keys.publicKey,old.keys.publicKey);
  assert.equal((await approve(fresh,'ongoing')).status,200);const claimed=await c.cmd('claim');assert.notEqual(claimed.memberId,cMember.memberId);
  const proof={id:fresh.requestId, roomId, project:old.request.project,service:url,tool:'grok',at:Date.now(),nonce:randomBytes(16).toString('hex')};
  const bytes=Buffer.from(JSON.stringify(['concord.admission.v1','host.status',Object.keys(proof).sort().map(k=>[k,proof[k as keyof typeof proof]])]));
  const key=createPrivateKey({key:Buffer.from(old.keys.secret,'base64url'),type:'pkcs8',format:'der'});
  assert.equal((await request('native-host/status',{...proof,signature:sign(null,bytes,key).toString('base64url')})).status,403);
  assert.equal((await review('revoke',{id:fresh.requestId})).status,200);
  assert.equal((await c.cmd('reapply')).state,'new_request_requires_expiry');
  assert.equal((await extend(fresh)).status,409);
  const rows=(await (await review('list')).json()).requests;
  assert.equal(rows.find((r:any)=>r.id===C.requestId).state,'expired');assert.equal(rows.find((r:any)=>r.id===fresh.requestId).state,'revoked');
  assert.ok(rows.every((r:any)=>r.tasks===false&&r.wake==='poll-only'));
  mocked.mock.restore();
  // Preserve an actual finite legacy-wire grant through the additive migration, without weakening old keys.
  const legacy=wireHost(roomId,repo,url,'dot'),L=await legacy.cmd('pair');assert.equal((await approve(L)).status,200);
  const legacyMember=await legacy.cmd('claim');assert.equal(legacyMember.duration,'24h');
  // Build an independent old-format fixture from a separate empty store.
  const legacyPath=join(root,'legacy.db');const oldStore=new ChannelStore(legacyPath,undefined,true);
  const oldRoom=oldStore.createRoom('Legacy',repo),oldOwner=oldStore.humans.create({name:'Legacy Owner'}).id;
  oldStore.humans.link(oldOwner,oldRoom.id,null);
  const oldMember=oldStore.createMember(oldRoom.id,{owner:'legacy-host',agentTool:'dot'});oldStore.close();
  const oldDb=new DatabaseSync(legacyPath);
  oldDb.exec('DROP INDEX native_host_identity; ALTER TABLE native_host_requests DROP COLUMN identity_pub; ALTER TABLE native_host_requests DROP COLUMN identity_fp; ALTER TABLE native_host_requests DROP COLUMN duration');
  const oldId='hp_'+randomBytes(16).toString('hex'),deadline=Date.now()+60000,until=Date.now()+3600000;
  oldDb.prepare('INSERT INTO native_host_requests (id,room,project,service,tool,pub,fp,state,owner,deadline,until,member,start) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(oldId,oldRoom.id,old.request.project,url,'dot',old.keys.publicKey,'a'.repeat(64),'connected',oldOwner,deadline,until,oldMember.id,0);oldDb.close();
  const migrated=new ChannelStore(legacyPath,undefined,true);
  assert.equal(migrated.admission.directOnly(oldMember.id),true);
  assert.equal(migrated.getMemberById(oldMember.id)?.revokedAt,null);
  migrated.nativeHosts.expire(until+1);assert.ok(migrated.getMemberById(oldMember.id)?.revokedAt);migrated.close();
  const verify=new DatabaseSync(legacyPath);const row=verify.prepare('SELECT * FROM native_host_requests WHERE id=?').get(oldId)!;
  assert.deepEqual([row.duration,row.identity_pub,row.state,row.member,row.until],['24h',null,'expired',oldMember.id,until]);verify.close();
});
