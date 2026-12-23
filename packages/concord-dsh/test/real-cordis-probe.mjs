import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {apply} from '../src/dsh-plugin.mjs';
try {
  const dsh=process.env.DSH_RUNTIME_PACKAGE_JSON;
  if(!dsh)throw new Error('Set DSH_RUNTIME_PACKAGE_JSON to the installed @deepseek-ai/dsh package.json (or package.json inside its app archive); run with Electron as Node.');
  const req=createRequire(resolve(dsh));
  const {Context}=await import(pathToFileURL(req.resolve('@deepseek-ai/cordis')).href);
  const root=new Context();
  const sessionId='session-11111111-2222-4333-8444-555555555555';
  const config={sessionId,roomId:'r',ownerId:'owner',adapter:'dsh'};
  // Synthetic headers and in-memory Cordis only; no AgentRegistry, profile, model, or scope filter proof.
  const agent={session:{id:sessionId,roomId:'r',ownerId:'owner',adapter:'dsh'}};
  const events=[];root.on('concord.experiment/changed',e=>events.push(e));
  const wired=root.plugin(apply,config);await wired;
  const created=(a=agent,source='startup')=>root.serial('agent/created',{agent:a,source});
  await created();assert.equal(events.length,1);
  await created({session:{...agent.session,ownerId:'other'}});assert.equal(events.length,1);
  await root.serial('agent/created',{agent,source:'clear'});assert.equal(events.length,1);
  await wired.dispose();await created();assert.equal(events.length,1);
  const second=root.plugin(apply,config);await second;await created(agent,'resume');assert.equal(events.length,2);assert.deepEqual(events.map(e=>e.phase),['attached','attached']);await second.dispose();
  console.log('PASS real packaged Cordis 4.2.1 startup/dispatch/disposal; synthetic metadata only, NOT real DSH Agent or scoped filtering');
} catch(e){console.error(e);process.exitCode=1}
