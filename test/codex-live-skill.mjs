// Optional macOS/Linux regression. Start a busy App Server before the new
// handler exists, then end the turn immediately after observing its queue.
// Only the loopback fixture sees the disposable conversation.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

// Optionally pass the pinned 2.5.2 client as argv[2] to exercise an upgrade.
const previousSource = process.argv[2] && fs.readFileSync(process.argv[2], 'utf8');
if (previousSource !== undefined) assert.equal(createHash('sha256').update(previousSource).digest('hex'),
  'b6a982553ab83d320584d3829abd83f41a3a7c2d100aea1645c09744bd0bd26a');
const cli = process.env.CODEX_APP_RUNTIME_CLI_PATH;
assert(cli && process.platform !== 'win32', 'Set CODEX_APP_RUNTIME_CLI_PATH on a Unix host');
const source = fs.readFileSync(new URL('../scripts/connect.mjs', import.meta.url), 'utf8');
async function until(read) {
  for (let i=0;i<500;i++) {
    const result = await read();
    if (result) return result;
    await sleep(20);
  }
  throw Error('Fixture timed out');
}
async function check(name, stdio, warm=false) {
  const root = fs.realpathSync(fs.mkdtempSync('/tmp/cq-'));
  const home = join(root,'.codex'), dir = join(home,'app-server-control');
  const sock = join(dir,'app-server-control.sock');
  const requests = [];
  const fixture = http.createServer(async (req,res)=>{
    if (req.method !== 'POST' || !req.url.endsWith('/responses')) {
      res.writeHead(200,{'Content-Type':'application/json'}).end('{"data":[],"models":[]}');
      return;
    }
    let raw='';
    for await (const chunk of req) raw+=chunk;
    const input=JSON.parse(raw).input;
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const send=(type,status)=>res.write('event: '+type+'\ndata: '+JSON.stringify({
      type,response:{id:'response_'+requests.length,status,output:[]}
    })+'\n\n');
    send('response.created','in_progress');
    requests.push({input,complete:()=>{send('response.completed','completed');res.end();}});
  });
  let child,rpc;
  try {
    await new Promise(resolve=>fixture.listen(0,'127.0.0.1',resolve));
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
    fs.writeFileSync(join(home,'config.toml'),[
      'model="gpt-5.4"','model_provider="fixture"','[model_providers.fixture]',
      'name="Offline fixture"','base_url="http://127.0.0.1:'+fixture.address().port+'/v1"',
      'wire_api="responses"','requires_openai_auth=false','[analytics]','enabled=false',
    ].join('\n'));
    const file=join(root,'client.mjs');
    fs.writeFileSync(file,source+'\nexport {localTurnConnection,codexConnection,submitBoundNotice,ensureSkill,save};\n');
    const client=await import(pathToFileURL(file).href);
    process.env.HOME=root;
    process.env.CODEX_HOME=home;
    const env={HOME:root,CODEX_HOME:home,PATH:process.env.PATH,USER:'fixture',LANG:'en_US.UTF-8',
      CODEX_APP_RUNTIME_CLI_PATH:cli};
    const old=join(root,'previous.mjs');
    fs.writeFileSync(old,(previousSource || source)+'\nexport {ensureSkill};\n');
    const previous=await import(pathToFileURL(old).href);
    for (const existing of ['concord','concord-mention','concord-observe','concord-task']) {
      if (existing!==name||warm) assert(previous.ensureSkill(root,env,existing));
    }
    if(stdio) {
      rpc=await client.codexConnection('',env);
    } else {
      child=spawn(cli,['app-server','--listen','unix://'+sock],{env,cwd:root,stdio:'ignore'});
      await until(()=>fs.existsSync(sock));
      rpc=await client.localTurnConnection(home);
    }
    const {thread}=await rpc.call('thread/start',{cwd:root,modelProvider:'fixture',model:'gpt-5.4',
      ephemeral:false,approvalPolicy:'never',sandbox:'read-only'});
    const threadId=thread.id;
    await rpc.call('turn/start',{threadId,input:[{type:'text',text:'Hold this turn',text_elements:[]}]});
    const first=await until(()=>requests[0]);
    client.refreshGuides(root,env);
    const pre=await rpc.call('skills/list',{cwds:[root],forceReload:true});
    assert.equal(pre.data[0].skills.some(s=>s.name===name),warm);
    const binding={enabled:true,threadId,codexHome:home};
    const notice=join(root,'notice.json');
    const submission=randomUUID();
    client.save(notice,{submission});
    const skill=client.ensureSkill(root,env,name);
    assert(skill);
    const text=name==='concord-observe'?'👀 刷一刷 Concord 群 · #48':name==='concord-task'?'Concord · 任务通知 · #42':'Concord · 计划进度 #'+randomUUID();
    const delivery=client.submitBoundNotice({binding,file:notice,text,skill,name,current:()=>true,verify:()=>true});
    let failure;
    delivery.catch(error=>{ failure=error; });
    const row=await until(async()=>{
      if (failure) throw failure;
      return (await rpc.call('thread/queue/list',{threadId,limit:10})).data?.[0];
    });
    first.complete();
    assert.equal(row.clientUserMessageId,submission);
    const next=await until(()=>requests[1]);
    next.complete();
    const serialized=JSON.stringify(next.input);
    assert.equal(row.input?.[0]?.text,text);
    assert.equal(row.input?.[1]?.name,name);
    const body=fs.readFileSync(skill,'utf8').split('---\n').at(-1).trim();
    const got=next.input.some(item=>item.role==='user' && item.content?.some(part=>
      part.text?.includes('<name>'+name+'</name>') && part.text.includes(body)));
    const note=next.input.some(item=>item.role==='user' && item.content?.some(part=>
      part.text?.includes('Local verification only · '+name) && part.text.includes(body)));
    console.log({name,stdio,warm,queued:row.input?.[1]?.name===name,reference:serialized.includes(text),native:got,verifiedNote:note});
    assert.equal((await delivery)?.method,'queued');
    assert.equal(row.input?.[1]?.path,skill);
    assert(serialized.includes(text));
    assert(!first.input.some(item=>item.content?.some?.(part=>part.text?.includes(body))));
    if (name==='concord-observe'){
      assert.equal(row.input.length,2);
      assert(got && !note, 'private observer handler missing or technical fallback visible');
      assert(!serialized.includes('每小时汇总'));
    } else if (stdio) {
      assert(note,'verified local handler note missing from stdio input');
      assert.equal(row.input[2].type,'text');
      assert(!row.input[2].text.includes(root));
    } else {
      assert(got,'native handler body missing from socket host input');
      assert(!note);
    }
  } finally {
    fixture.closeAllConnections();
    fixture.close();
    rpc?.close();
    if(child?.pid && child.exitCode===null && child.signalCode===null) {
      child.kill();
      for (let i=0;i<50 && child.exitCode===null && child.signalCode===null;i++) await sleep(20);
      if (child.exitCode===null && child.signalCode===null) child.kill('SIGKILL');
      await until(()=>child.exitCode!==null||child.signalCode!==null);
    }
    fs.rmSync(root,{recursive:true,force:true,maxRetries:3});
  }
}
// Run both cases even when the baseline fails one of them.
for (const stdio of [false,true]) for (const name of ['concord-it-progress','concord-task','concord-observe']) {
  try {
    await check(name,stdio);
    if(name==='concord-observe')await check(name,stdio,true);
  }
  catch (error) {
    console.error(name, error);
    process.exitCode = 1;
  }
}
