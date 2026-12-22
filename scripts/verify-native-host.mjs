#!/usr/bin/env node
// Offline, read-only verifier. Bootstrap through an independently trusted copy.
// This version understands only the v1 signed client and its explicit native-host pin.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { openSync, fstatSync, readFileSync, closeSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const productionKey = createPublicKey({format:'der', type:'spki',
  key:Buffer.from('MCowBQYDK2VwAyEApeCorUbgTSqINWdKZgMaxBWT/Pp14fHRWc+u05/NePM=','base64')});
const hash = b => createHash('sha256').update(b).digest('hex');
const fail = reason => { throw new Error(reason); };
const pattern = {version:/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/, commit:/^[a-f0-9]{40}$/, sha:/^[a-f0-9]{64}$/};
function exact(s,p){return typeof s==='string' && !/[\r\n]/.test(s) && p.test(s);}
function bytes(path,max){const fd=openSync(path,'r');try{
  const st=fstatSync(fd);if(!st.isFile()||st.size<1||st.size>max)fail('invalid_file');
  const b=readFileSync(fd);if(b.length!==st.size)fail('file_changed');return b;
}finally{closeSync(fd);}}

// Pure verifier: a caller that supplies a public key is choosing its own trust boundary.
// The command line below permits NO replacement key, environment override, or signature bypass.
export function verifyNativeHostBytes(input, trustedKey=productionKey){
  const {version,commit,manifest:m,client,panel,host}=input;
  if(!exact(version,pattern.version)||!exact(commit,pattern.commit))fail('invalid_expected_release');
  if(!m||m.version!==version||m.commit!==commit||!exact(m.clientSha256,pattern.sha)||!exact(m.panelSha256,pattern.sha))
    fail('wrong_release');
  if(!exact(m.signature,/^[A-Za-z0-9+/]{86}==$/))fail('bad_signature');
  const sig=Buffer.from(m.signature,'base64');
  const payload=Buffer.from(JSON.stringify(['concord-client-v1',version,commit,m.clientSha256,m.panelSha256]));
  if(trustedKey.asymmetricKeyType!=='ed25519'||sig.toString('base64')!==m.signature||!verify(null,payload,trustedKey,sig))
    fail('bad_signature');
  if(hash(client)!==m.clientSha256||hash(panel)!==m.panelSha256)fail('bundle_hash_mismatch');
  const lines=client.toString('utf8').split('\n');
  const declarations=lines.filter(line=>line.includes('nativeHostSha256'));
  if(declarations.length!==1)fail('missing_or_ambiguous_host_pin');
  const pin=/^export const nativeHostSha256 = '([a-f0-9]{64})';$/.exec(declarations[0])?.[1];
  if(!pin)fail('invalid_host_pin');
  if(hash(host)!==pin)fail('host_hash_mismatch');
  return {state:'verified',version,commit,nativeHostSha256:pin};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const [version,commit,manifest,c,p,h]=process.argv.slice(2);
    if(process.argv.length!==8)fail('usage: VERSION SOURCE_COMMIT MANIFEST CLIENT PANEL SIDECAR');
    const result=verifyNativeHostBytes({version,commit,manifest:JSON.parse(bytes(manifest,8192).toString('utf8')),
      client:bytes(c,4*1024*1024),panel:bytes(p,4*1024*1024),host:bytes(h,4*1024*1024)});
    console.log(JSON.stringify(result));
  }catch(e){
    // Never expose the contents or names of invalid input files.
    const reason=typeof e?.message==='string'&&/^[a-z_]+$/.test(e.message)?e.message:'invalid_input';
    console.error(JSON.stringify({state:'not_verified',reason}));process.exitCode=1;
  }
}
