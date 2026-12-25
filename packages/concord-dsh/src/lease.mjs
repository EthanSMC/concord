/** ISOLATED EXPERIMENT ONLY. Concord legacy does not participate in this protocol. */
import { closeSync, constants, fstatSync, linkSync, lstatSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
function absent(f){try{lstatSync(f);return false}catch(e){if(e.code==='ENOENT')return true;throw e}}
function identity(s){return `${s.dev}:${s.ino}`}
function pendingPath(f){return join(dirname(f),`.fixprobe-${createHash('sha256').update(f).digest('hex').slice(0,16)}.lock`)}
export class Lease{
  constructor(file){this.file=resolve(file);this.handle=null}
  view(){let fd;try{const before=lstatSync(this.file,{bigint:true});if(!before.isFile())return {state:'unknown'};fd=openSync(this.file,constants.O_RDONLY);const after=fstatSync(fd,{bigint:true});if(identity(before)!==identity(after)||after.nlink!==1n)return {state:'unknown'};const raw=readFileSync(fd,'utf8');if(raw.length>256)return {state:'unknown'};const value=JSON.parse(raw);if(!value||typeof value!=='object'||!Number.isSafeInteger(value.pid)||value.pid<=0)return {state:'unknown'};return {state:'busy',pid:value.pid,identity:identity(after),protocol:value.protocol}}catch(e){return {state:absent(this.file)&&e.code==='ENOENT'?'free':'unknown'}}finally{if(fd!==undefined)closeSync(fd)}}
  acquire(){
    if(this.handle)return false;if(this.view().state!=='free')return false;
    let fd;try{fd=openSync(this.file,'wx',0o600);const h={fd,identity:identity(fstatSync(fd,{bigint:true})),id:randomUUID()};this.handle=h;
      const raw=JSON.stringify({pid:process.pid,identity:h.identity,id:h.id,protocol:'concord-dsh-experiment-v1'})+'\n';
      if(writeSync(fd,raw)!==Buffer.byteLength(raw))return false;const seen=this.view();return seen.state==='busy'&&seen.identity===h.identity;
    }catch(e){if(e.code==='EEXIST'||this.handle)return false;throw e}
  }
  release(){
    const h=this.handle;if(!h)return false;this.handle=null;
    try{const own=this.view();if(own.state!=='busy'||own.identity!==h.identity||own.protocol!=='concord-dsh-experiment-v1')return false;
      const tmp=pendingPath(this.file);if(!absent(tmp))return false;
      try{
        linkSync(this.file,tmp);const fd=openSync(tmp,constants.O_RDONLY);
        try{const p=fstatSync(fd,{bigint:true});const f=lstatSync(this.file,{bigint:true});if(identity(p)!==h.identity||identity(f)!==h.identity||p.nlink!==2n||f.nlink!==2n)return false;const record=JSON.parse(readFileSync(fd,'utf8'));if(record.id!==h.id)return false}finally{closeSync(fd)}
        // The file itself is still held until closeSync; pin proves its inode.
        if(!absent(tmp)&&identity(lstatSync(tmp,{bigint:true}))!==h.identity)return false;
        unlinkSync(this.file);return absent(this.file);
      }catch{return false}
      finally{try{if(absent(this.file)&&!absent(tmp)&&identity(lstatSync(tmp,{bigint:true}))===h.identity)unlinkSync(tmp)}catch{}}
    }finally{closeSync(h.fd)}
  }
}
