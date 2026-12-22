#!/usr/bin/env node
// Source-distributed POSIX sidecar; independent of Concord's immutable signed installer.
// Keep versioned admission signing bytes and private-file semantics in parity with connect.mjs.
import {createHash,createPrivateKey,createPublicKey,generateKeyPairSync,randomBytes,sign} from 'node:crypto';
import {existsSync,linkSync,lstatSync,mkdirSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const hosted='https://concord.siduslab.tech';
const sessionId=/^mem_[a-f0-9]{12}$/;
const threadId=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
function githubRepoUrl(value) {
  const match = value?.trim().match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9-]+)\/([a-z0-9_.-]+)\/?$/i);
  const name = match?.[2].replace(/\.git$/i, '');
  return name && !/^\.{1,2}$/.test(name) ? 'https://github.com/' + match[1] + '/' + name : null;
}

const randomHex = n => randomBytes(n).toString('hex');
class AccessError extends Error {}
function checkAccess(ok, code = 'invalid_response') {
  if (!ok) throw new AccessError(code);
}

function accessBytes(kind, record) {
  return Buffer.from(JSON.stringify(['concord.admission.v1', kind,
    Object.keys(record).sort().map(k => [k, record[k]])]));
}
const accessDigest = (kind, record) => createHash('sha256').update(accessBytes(kind, record)).digest('hex');
function generateAccessKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { publicKey: publicKey.export({ format: 'jwk' }).x,
    secret: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url') };
}
function signAccess(keys, kind, data) {
  const key = createPrivateKey({ key: Buffer.from(keys.secret, 'base64url'), type: 'pkcs8', format: 'der' });
  checkAccess(createPublicKey(key).export({ format: 'jwk' }).x === keys.publicKey, 'invalid_local_key');
  return sign(null, accessBytes(kind, data), key).toString('base64url');
}
function privateDirectory(dir) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  checkAccess(stat.isDirectory() && (process.platform === 'win32' ||
    (stat.uid === process.getuid() && !(stat.mode & 0o077))), 'unsafe_local_directory');
  return dir;
}
function readAccess(file, local = true) {
  let stat;
  try { stat = lstatSync(file); } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  checkAccess(stat.isFile() && stat.size <= 16_384 &&
    (!local || process.platform === 'win32' || (stat.uid === process.getuid() && !(stat.mode & 0o077))),
    'unsafe_local_record');
  return JSON.parse(readFileSync(file, 'utf8'));
}
// A second discover in the same conversation must reuse the winner's key.
function writeAccess(file, data, first = false) {
  const temp = file + '.' + randomHex(12);
  writeFileSync(temp, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600 });
  try {
    if (first) {
      try { linkSync(temp, file); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      return readAccess(file);
    }
    renameSync(temp, file);
    return data;
  } finally { if (existsSync(temp)) unlinkSync(temp); }
}

function accessNumber(s, max, min = 0) {
  checkAccess(/^(?:0|[1-9][0-9]*)$/.test(String(s)) && Number.isSafeInteger(Number(s)) &&
    Number(s) >= min && Number(s) <= max, 'invalid_number');
  return Number(s);
}
// A poll-only identity lives in one host-owned home, not a room-chosen thread.
// Do not add these hosts to CLI-resume adapters: no vendor wake API is assumed.
async function nativeHost(action, tool, args, home, base, input) {
  checkAccess(['dot','grok'].includes(tool) && home && process.platform !== 'win32','private_posix_host_required');
  const url=new URL(base);
  checkAccess(url.origin===base && (url.protocol==='https:' ||
    (url.protocol==='http:' && ['127.0.0.1','localhost','[::1]'].includes(url.hostname))),'trusted_https_origin_required');
  const [roomId,repo,...extra]=args;
  checkAccess(/^room_[a-f0-9]{12}$/.test(roomId||'') && githubRepoUrl(repo) &&
    (action==='ask'?extra.length===2:['reply','receipt'].includes(action)?extra.length===1:action==='inbox'?extra.length<=1:extra.length===0),'usage');
  const project=accessDigest('project',{origin:githubRepoUrl(repo).toLowerCase()});
  const scope={tool,roomId,service:base,project};
  const directory=privateDirectory(join(home,'.concord-host-pairing-v1'));
  const path=join(directory,accessDigest('host.installation',scope)+'.json');
  let state=readAccess(path);
  if(!state && action==='pair') {
    const identityKeys=generateAccessKey(),keys=generateAccessKey();
    const request={...scope,id:'hp_'+randomHex(16),publicKey:keys.publicKey,identityKey:identityKeys.publicKey,scope:'direct-reply',createdAt:Date.now()};
    state=writeAccess(path,{identityKeys,keys,request},true);
  }
  checkAccess(state,'pair_first');
  let {request,keys,identityKeys}=state;
  checkAccess(Object.entries(scope).every(([k,v])=>request[k]===v) && request.publicKey===keys.publicKey && (!request.identityKey || request.identityKey===identityKeys?.publicKey),'binding_mismatch');
  async function post(op,payload) {
    let response, data;
    try {
      response=await fetch(base+'/api/native-host/'+op,{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify(payload),credentials:'omit',redirect:'error',signal:AbortSignal.timeout(12000)});
      data=await response.json();
    } catch { throw new AccessError('delivery_unknown'); }
    if(response.status>=500) throw new AccessError('delivery_unknown');
    if(response.status===429) throw new AccessError('retry_later');
    if(response.status===404) throw new AccessError(['unknown_question','unknown_request'].includes(data?.error)?data.error:'service_upgrade_required');
    const safe=['fingerprint_required','not_pending','clock_skew','revoked','expired','declined','closed','replayed','private_text','not_connected','conflict','peer_not_allowed','distinct_hosts_required','distinct_request_key_required'];
    checkAccess(response.ok,safe.includes(data?.error)?data.error:'denied');
    return data;
  }
  if(action==='reapply') {
    // Only this explicit command may issue a fresh request. An ambiguous response is recovered with host-pair.
    const lock=path+'.reapply-lock';
    try { writeFileSync(lock,'', {flag:'wx',mode:0o600}); } catch { throw new AccessError('local_request_busy'); }
    try {
      const current=readAccess(path);
      checkAccess(current?.request.id===request.id,'local_request_changed');
      const statusProof={...scope,id:request.id,at:Date.now(),nonce:randomHex(16)};
      let expired=false;
      try { expired=(await post('status',{...statusProof,signature:signAccess(keys,'host.status',statusProof)})).state==='expired'; }
      catch(e) {
        // Old never-approved ingress can be purged. Only explicitly retry an aged-out local request;
        // the server still requires new vetting and never removes revocation tombstones.
        if(e instanceof AccessError && e.message==='unknown_request' && Date.now()-request.createdAt>20*60000) expired=true; else throw e;
      }
      checkAccess(expired,'new_request_requires_expiry');
      identityKeys??=keys; // Keep the original legacy identity when recovering an old installation.
      keys=generateAccessKey();
      request={...scope,id:'hp_'+randomHex(16),publicKey:keys.publicKey,identityKey:identityKeys.publicKey,scope:'direct-reply',createdAt:Date.now()};
      writeAccess(path,{identityKeys,keys,request});
    } finally { unlinkSync(lock); }
  }
  if(action==='pair'||action==='reapply') {
    const ack=await post('apply',{request,signature:signAccess(identityKeys??keys,'host.apply',request)});
    checkAccess(ack.id===request.id && ['pending','approved','connected','declined','expired','revoked'].includes(ack.state),'invalid_response');
    return {state:ack.state,requestId:request.id,fingerprint:request.identityKey?accessDigest('host.identity',{...scope,publicKey:request.identityKey}):accessDigest('host.fingerprint',request),...scope,
      access:'direct-reply',wake:'poll-only',providerAttested:false,
      next:ack.state==='expired'?'Run host-reapply explicitly to request a fresh grant using this identity.':
      ack.state==='revoked'?'Access was revoked. This grant cannot renew.':
      'Verify this public fingerprint through a trusted channel with the room owner. No key or invite is shared.'};
  }
  const data={...scope,id:request.id,at:Date.now(),nonce:randomHex(16)};
  if(action==='inbox') data.after=accessNumber(extra[0]??0,Number.MAX_SAFE_INTEGER);
  if(action==='ask'||action==='receipt') {
    data.op=extra[action==='ask'?1:0];checkAccess(threadId.test(data.op),'operation_uuid_required');
    if(action==='ask'){data.target=extra[0];checkAccess(sessionId.test(data.target),'target_member_required');}
  }
  if(action==='reply'||action==='ask') {
    if(action==='reply')data.seq=accessNumber(extra[0],Number.MAX_SAFE_INTEGER,1);
    checkAccess(!input.isTTY,'reply_on_stdin');
    let msg=''; input.setEncoding('utf8');
    for await(const chunk of input) {msg+=chunk;checkAccess(msg.length<=4000,'reply_too_long');}
    data.body=msg.trim(); checkAccess(data.body,'empty_reply');
  }
  const result=await post(action,{...data,signature:signAccess(keys,'host.'+action,data)});
  if(action==='status' && result.state==='expired') return {...result,next:'Run host-reapply explicitly to request a new grant; the expired grant cannot renew.'};
  if(action==='status' && result.state==='revoked') return {...result,next:'Access was revoked; this grant cannot renew.'};
  return result;
}

export async function run(args, env = process.env, home = homedir(), base = hosted, input = process.stdin) {
  const [action, tool, ...rest] = args;
  if (!['host-pair','host-reapply','host-status','host-claim','host-inbox','host-reply','host-ask','host-receipt'].includes(action))
    return {state:'usage'};
  try { return await nativeHost(action.slice(5),tool,rest,home,env.CONCORD_NATIVE_ORIGIN || base,input); }
  catch(e) { return {state:e instanceof AccessError?e.message:'local_error'}; }
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
 const result=await run(process.argv.slice(2)); console.log(JSON.stringify(result));
}
