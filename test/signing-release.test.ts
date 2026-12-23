import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readPrivate, SigningDevice } from '../src/signing/device.js';
import { checkRelease, releasePayload } from '../src/signing/protocol.js';
import { candidateAt, checkReviewRegister, releasePublicKey, reviewCandidate } from '../src/signing/release.js';
import { agentTransport } from '../src/signing/transport.js';
import { example } from './signing-fixture.js';

const commit = 'a'.repeat(40);
const record = readFileSync(new URL('../docs/agent-customer-reviews.md',import.meta.url),'utf8');
const version = '5.5.0';
function source() {
  const ci = readFileSync(new URL('../.github/workflows/ci.yml',import.meta.url),'utf8').replace(/\r\n/g,'\n');
  const spki = createPublicKey({key:{kty:'OKP',crv:'Ed25519',x:releasePublicKey},format:'jwk'})
    .export({format:'der',type:'spki'}).toString('base64');
  const files: Record<string,string> = {
    'package.json': JSON.stringify({name:'concord',version}),
    'scripts/connect.mjs': "throw new Error('never execute');\n" +
      "const updatePublicKey = '" + spki + "';\nexport const clientVersion = '" + version + "';",
    'src/ui/index.html':'<html>Example</html>',
    'docs/agent-customer-reviews.md':record, '.github/workflows/ci.yml':ci,
  };
  const run = {id:24, workflow_id:456354393, path:'.github/workflows/ci.yml', status:'completed', conclusion:'success',
    event:'push',head_branch:'main',head_sha:commit,repository:{id:1499069974},head_repository:{id:1499069974}};
  const jobs = ['ubuntu-latest','windows-latest'].map(os=>({
    name:'verify (' + os + ')', conclusion:'success', head_sha:commit,
    steps:['Install dependencies','Typecheck','Build','Run tests'].map(name=>({name,conclusion:'success'})),
  }));
  const request: typeof fetch = async (url,init) => {
    assert.equal(init?.redirect,'error');
    assert.equal(new Headers(init?.headers).get('Authorization'),null);
    const root = 'https://raw.githubusercontent.com/EthanSMC/concord/'+commit+'/';
    if (String(url).startsWith(root)) {
      const file = String(url).slice(root.length);
      assert(Object.hasOwn(files,file));
      return new Response(files[file]);
    }
    const api = 'https://api.github.com/repos/EthanSMC/concord/actions/';
    if (url === api+'workflows/ci.yml/runs?head_sha='+commit+'&per_page=1')return Response.json({workflow_runs:[run]});
    assert.equal(url,api+'runs/24/jobs?filter=latest');
    return Response.json({jobs});
  };
  return {request,files,run,jobs};
}

test('an exact reviewed commit with both CI jobs is eligible, without executing repository code',async()=>{
  const {request}=source();
  const c=await candidateAt(commit,request);
  const review=await reviewCandidate(c,request);
  assert.equal(review.run,24);
  assert(review.reviewed>0);
  assert.equal(c.version,version);
  await assert.rejects(candidateAt('../HEAD',request),/invalid_commit/);
  await assert.rejects(reviewCandidate({...c,panelSha256:'0'.repeat(64)},request),/source_mismatch/);
  await assert.rejects(candidateAt(commit,async()=>new Response('denied',{status:401})),/source_unavailable/);
});

test('reject absent or unpaired ballots, tampered workflows, skipped tests and CI from another commit or repository',async()=>{
  const {request,files,run,jobs}=source();
  const c=await candidateAt(commit,request);
  const check=()=>reviewCandidate(c,request);
  assert.throws(()=>checkReviewRegister('missing'),/review_missing/);
  const changed=record.replace(/\| A \| 愿意 \| 愿意 \|/,'| A | 愿意 | 有条件 |');
  assert.notEqual(changed,record);
  assert.throws(()=>checkReviewRegister(changed),/review_invalid/);
  const workflow=files['.github/workflows/ci.yml'];
  files['.github/workflows/ci.yml']='rogue';
  await assert.rejects(check(),/untrusted_workflow/);
  files['.github/workflows/ci.yml']=workflow;
  run.head_repository.id=1;await assert.rejects(check(),/ci_not_approved/);
  run.head_repository.id=1499069974;run.head_sha='b'.repeat(40);
  await assert.rejects(check(),/ci_not_approved/);
  run.head_sha=commit;run.status='in_progress';await assert.rejects(check(),/ci_not_approved/);
  run.status='completed';jobs[1].steps[3].conclusion='skipped';await assert.rejects(check(),/ci_incomplete/);
  jobs[1].steps[3].conclusion='success';
  run.event='pull_request';await assert.rejects(check(),/ci_not_approved/);
  files['scripts/connect.mjs']='export default "mismatched key"';
  await assert.rejects(candidateAt(commit,request),/source_mismatch/);
});

test('an isolated lab signature cannot authorize an official client update',()=>{
  const keys=generateKeyPairSync('ed25519');
  const c=example(3);
  const signature=sign(null,releasePayload(c),keys.privateKey).toString('base64');
  checkRelease(keys.publicKey.export({format:'jwk'}).x!, c, signature);
  assert.throws(()=>checkRelease(releasePublicKey,c,signature),/invalid_release/);
  assert.throws(()=>releasePayload({...c,version:'v1.2.0'}));
});

test('no credential reaches non-loopback HTTP or redirects, including a room-supplied origin',async()=>{
  const identity={service:'http://test.invalid',room:'room_000000000000',member:'mem_111111111111'};
  const secret='cc_'+'a'.repeat(24);
  let contacted=false;
  const request: typeof fetch=async(url,init)=>{
    assert.equal(url,'https://test.invalid/api/agent/delegations');
    assert.equal(init?.redirect,'error');
    contacted=true;
    return new Response(null,{status:302,headers:{Location:'https://unexpected.invalid'}});
  };
  for(const service of ['http://test.invalid','https://test.invalid/other','https://test.invalid@other.invalid']){
    assert.throws(()=>agentTransport({...identity,service},secret,request));
  }
  assert(!contacted);
  await assert.rejects(agentTransport({...identity,service:'https://test.invalid'},secret,request)({action:'list'}),/service_unavailable/);
  assert(contacted);
});

test('private material is never followed through a link or loaded from a shared folder',
  {skip:process.platform==='win32'}, t=>{
    const root=mkdtempSync(join(tmpdir(),'private-check-'));
    t.after(()=>rmSync(root,{recursive:true,force:true}));
    const file=join(root,'fixture');
    writeFileSync(file,'test',{mode:0o600});
    // Apply the unsafe mode only to this mock file, independent of the runner's umask.
    chmodSync(file,0o644);
    assert.throws(()=>readPrivate(file),/unsafe_private_file/);
    chmodSync(file,0o600);
    symlinkSync(file,join(root,'key-link'));
    assert.throws(()=>readPrivate(join(root,'key-link')),/unsafe_private_file/);
    symlinkSync(root,join(root,'dir-link'));
    const identity={service:'https://test.invalid',room:'room_000000000000',member:'mem_111111111111'};
    assert.throws(()=>new SigningDevice(join(root,'dir-link'),identity,releasePublicKey,async()=>{throw Error('not reached')}),
      /unsafe_private_folder/);
  });
