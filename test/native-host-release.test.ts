import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { verifyNativeHostBytes } from '../scripts/verify-native-host.mjs';

const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
function fixture(lines?: string) {
  // In-memory, disposable test fixture only; no private release key, no signing file, no service.
  const keys=generateKeyPairSync('ed25519');
  const version='2.3.0',commit='1'.repeat(40),host=Buffer.from('isolated sidecar fixture\n'),panel=Buffer.from('panel');
  const declaration="export const nativeHostSha256 = '"+hash(host)+"';";
  const client=Buffer.from(lines??declaration+'\n'),clientSha256=hash(client),panelSha256=hash(panel);
  const signature=sign(null,Buffer.from(JSON.stringify(['concord-client-v1',version,commit,clientSha256,panelSha256])),keys.privateKey).toString('base64');
  return {input:{version,commit,manifest:{version,commit,clientSha256,panelSha256,signature},client,panel,host},pub:keys.publicKey,declaration};
}
test('the fixture trust root authenticates the exact host via the legacy signed client; production root refuses fixture',()=>{
 const {input,pub}=fixture();assert.equal(verifyNativeHostBytes(input,pub).nativeHostSha256,hash(input.host));
 assert.throws(()=>verifyNativeHostBytes(input),/bad_signature/);
 const bad=Buffer.from('different');for(const k of ['client','panel','host']){
   assert.throws(()=>verifyNativeHostBytes({...input,[k]:bad},pub),/hash_mismatch/);
 }
 for(const override of [{commit:'2'.repeat(40)},{version:'2.2.0'},{commit:input.commit+'\n'}])
   assert.throws(()=>verifyNativeHostBytes({...input,...override},pub),/wrong_release|invalid_expected_release/);
});
test('a valid signature cannot substitute for a missing, ambiguous or malformed pin',()=>{
 const {declaration}=fixture();for(const lines of ['no pin here',declaration+'\n'+declaration,'// '+declaration,declaration+'\r']){
   const {input,pub}=fixture(lines);assert.throws(()=>verifyNativeHostBytes(input,pub),/host_pin/);
 }
});
test('pinned digest tracks source bytes as stored in git (Windows checkout may use CRLF)',()=>{
 const source=(path:string)=>readFileSync(new URL('../'+path,import.meta.url),'utf8').replace(/\r\n/g,'\n');
 const pin=source('scripts/connect.mjs').split('\n').filter(l=>l.includes('nativeHostSha256'));
 assert.deepEqual(pin,["export const nativeHostSha256 = '"+hash(Buffer.from(source('scripts/native-host.mjs')))+"';"]);
});
