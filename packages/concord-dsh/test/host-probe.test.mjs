import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,existsSync,unlinkSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {Lease} from '../src/lease.mjs';
const created=[];
const temp=()=>{const dir=mkdtempSync(join(tmpdir(),'concord-probe-'));created.push(dir);return dir};
test.after(()=>{for(const dir of created)rmSync(dir,{recursive:true,force:true})});
test('same-process withdrawal does not unlock another inode',()=>{
  const f=join(temp(),'mem_111111.pid');const l=new Lease(f);assert.equal(l.acquire(),true);assert.equal(new Lease(f).acquire(),false);assert.equal(l.release(),true);const b=new Lease(f);assert.equal(b.acquire(),true);assert.equal(l.release(),false);b.release();
});
test('foreign replacement fails closed and is not removed',()=>{
  const f=join(temp(),'mem_111111.pid');const l=new Lease(f);assert.equal(l.acquire(),true);unlinkSync(f);assert.equal(l.release(),false);assert.equal(existsSync(f),false);writeFileSync(f,'{}');assert.equal(new Lease(f).acquire(),false);unlinkSync(f);
});
test('cross-process mutual exclusion and preserved legacy lock',async()=>{
  const f=join(temp(),'mem_111111.pid');
  const mod=pathToFileURL(fileURLToPath(new URL('../src/lease.mjs',import.meta.url))).href;
  const source=`import {Lease} from ${JSON.stringify(mod)};const l=new Lease(${JSON.stringify(f)});if(!l.acquire())process.exit(2);console.log('held');process.stdin.once('data',()=>{console.log('released:'+l.release());process.exit(0)});setInterval(()=>{},10000)`;
  const child=spawn(process.execPath,['--input-type=module','-e',source],{stdio:['pipe','pipe','inherit'],windowsHide:true});
  const output=[];const done=new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error(output.join(''))),4000);child.stdout.on('data',s=>{output.push(s.toString());if(output.join('').includes('released:')){clearTimeout(timer);resolve()}});child.once('error',reject);child.once('exit',c=>{if(!output.join('').includes('released:'))reject(new Error('early exit '+c+' '+output.join('')))})});
  try {await new Promise(r=>child.stdout.once('data',r));assert.equal(new Lease(f).acquire(),false);writeFileSync(f,JSON.stringify({pid:child.pid,client:'legacy'}),{flag:'r+'});assert.equal(new Lease(f).acquire(),false);child.stdin.write('release\n');await done;assert.match(output.join(''),/released:false/);assert.equal(existsSync(f),true);
  } finally {if(child.exitCode===null)child.kill();if(child.exitCode===null)await new Promise(r=>child.once('close',r))}
});