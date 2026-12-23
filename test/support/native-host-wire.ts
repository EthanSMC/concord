// Test-only peer. No local key file or runtime identity is claimed.
// Independent wire client verifies the hosted protocol on systems where the POSIX sidecar cannot run.
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
type Fields=Record<string,string|number>;
const hex=(n:number)=>randomBytes(n).toString('hex');
const bytes=(op:string,d:Fields)=>Buffer.from(JSON.stringify(['concord.admission.v1',op,Object.keys(d).sort().map(k=>[k,d[k]])]));
const digest=(op:string,d:Fields)=>createHash('sha256').update(bytes(op,d)).digest('hex');

export function wireHost(roomId:string,repo:string,service:string,tool:string){
  const key=generateKeyPairSync('ed25519'),scope={roomId,project:digest('project',{origin:repo.toLowerCase()}),service,tool};
  let request:Fields|undefined;
  const signed=(op:string,d:Fields)=>({...d,signature:sign(null,bytes('host.'+op,d),key.privateKey).toString('base64url')});
  async function cmd(action:string,extra:string[]=[],body=''){
    let op=action, payload;
    if(action==='pair'){
      op='apply';request??={...scope,id:'hp_'+hex(16),publicKey:key.publicKey.export({format:'jwk'}).x!,scope:'direct-reply',createdAt:Date.now()};
      payload={request,signature:signed(op,request).signature};
    }else{
      if(!request)return {state:'pair_first'};
      const data:Fields={...scope,id:request.id,at:Date.now(),nonce:hex(16)};
      if(op==='inbox')data.after=Number(extra[0]||0);
      if(op==='ask')Object.assign(data,{target:extra[0],op:extra[1],body});
      if(op==='reply')Object.assign(data,{seq:Number(extra[0]),body});
      if(op==='receipt')data.op=extra[0];
      payload=signed(op,data);
    }
    try{
      const r=await fetch(service+'/api/native-host/'+op,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),redirect:'error'});
      const result=await r.json();
      if(!r.ok)return {state:r.status===429?'retry_later':result.error};
      return op==='apply'?{...result,requestId:request!.id,fingerprint:digest('host.fingerprint',request!)}:result;
    }catch{return {state:'delivery_unknown'};}
  }
  function record(){if(!request)throw Error('fixture_not_registered');
    return {request,keys:{secret:key.privateKey.export({format:'der',type:'pkcs8'}).toString('base64url')}};
  }
  return {cmd,record};
}
