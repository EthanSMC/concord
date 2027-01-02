/** Isolated lifecycle bridge. No installation, profile/network/credential or update path. */
import {MentionQueue} from './mention.mjs';
export const name='concord-dsh-experiment';
export const inject=[];
export function apply(ctx,config={}){
  const queue=new MentionQueue();
  const matches=config.sessionId&&config.roomId&&config.ownerId&&config.adapter
    ? candidate=>candidate?.session?.id===config.sessionId && candidate?.session?.ownerId===config.ownerId && candidate?.session?.adapter===config.adapter && candidate?.session?.roomId===config.roomId
    : ()=>false;
  let watched=null;let phase='idle';let active=true;
  // Session headers do not carry room or owner. Synthetic metadata used here is an explicit host-side prerequisite.
  const stop=ctx.on('agent/created',({agent,source})=>{
    if(!active||!matches(agent)||source!=='startup'&&source!=='resume')return;
    const prior=watched;watched=agent;phase='attached';
    ctx.emit('concord.experiment/changed',{phase,sessionId:config.sessionId});
    if(prior&&prior!==agent)ctx.emit('concord.experiment/changed',{phase:'superseded',sessionId:config.sessionId});
  });
  const remove=()=>{if(!active)return;active=false;stop();watched=null;phase='stopped'};
  if(typeof ctx.effect==='function')ctx.effect(()=>remove);
  return {remove,watched:()=>watched,queue};
}
