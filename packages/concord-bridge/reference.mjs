// Dependency-free HTTP test double for host development. This does not import
// the Concord server, run a DSH Agent or count as production/dual-device proof.
import {createServer} from 'node:http';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';

const id=prefix=>prefix+'_'+randomBytes(6).toString('hex');
export class ChannelStore {
  members=new Map();
  messages=[];
  events=[];
  seq=0;
  createRoom(name) {return this.room={id:id('room'),name};}
  createMember(roomId,{owner,agentTool}) {
    const m={roomId,id:id('mem'),handle:owner+'/'+agentTool,agentTool,status:'idle',
      token:'cc_'+randomBytes(32).toString('base64url')};
    this.members.set(m.id,m);
    this.seq++;
    return m;
  }
  getLatestEventSeq(){return this.seq;}
  listPublicMembers(){return [...this.members.values()].map(({token,...m})=>m);}
  intake={status:()=>({enabled:false})};
  revokeMember(roomId,memberId){return roomId===this.room.id&&this.members.delete(memberId);}
  close(){this.members.clear();}
}

export function createChannelServer({store}) {
  const httpServer=createServer(async (req,res)=>{
    function json(status,value) {
      res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});
      res.end(JSON.stringify(value));
    }
    try {
      const user=[...store.members.values()].find(m=>req.headers.authorization==='Bearer '+m.token);
      if(!user)return json(401,{});
      const receiver=store.listPublicMembers().find(m=>m.agentTool==='dsh');
      const {pathname,searchParams}=new URL(req.url,'http://127.0.0.1');
      const route=req.method+' '+pathname;
      if(route==='GET /api/board')return json(200,{
        role:'member',room:store.room,currentMember:{id:user.id,handle:user.handle},
        members:store.listPublicMembers(),messages:store.messages,latestSeq:store.seq,
      });
      let content='';
      for await(const chunk of req){content+=chunk;if(content.length>4096)return json(413,{});}
      const data=content?JSON.parse(content):{};
      if(route==='POST /api/messages'&&user.agentTool==='codex'&&receiver) {
        const target=data.body.startsWith('@'+receiver.handle+' ')?receiver.handle:'all';
        const message={id:id('msg'),roomId:user.roomId,fromMemberId:user.id,fromHandle:user.handle,
          kind:'question',body:data.body,toHandle:target};
        store.messages.push(message);
        store.events.push({type:'message',roomId:user.roomId,seq:++store.seq,payload:{message,
          ...(target==='all'&&{mentionAllMemberIds:[receiver.id]})}});
        return json(201,{message});
      }
      if(user.agentTool!=='dsh')return json(403,{});
      if(route==='GET /api/agent/wait'&&searchParams.get('mentions_only')==='true'){
        const after=Number(searchParams.get('since_seq'));
        return json(200,{mentionsOnly:true,latestSeq:store.seq,events:store.events.filter(e=>e.seq>after)});
      }
      const path=pathname.match(/^\/api\/agent\/mentions\/(\d+)(\/reply)?$/);
      const message=path&&store.events.find(e=>e.seq===Number(path[1]))?.payload.message;
      if(!message||message.toHandle!==user.handle)return json(404,{});
      const earlier=store.messages.find(m=>m.replyTo===message.id&&m.fromMemberId===user.id);
      if(req.method==='GET'&&!path[2])return json(200,{message,replyId:earlier?.id??null});
      if(req.method!=='POST'||!path[2]||typeof data.body!=='string')return json(400,{});
      if(earlier)return json(200,{id:earlier.id,duplicate:true});
      const reply={id:id('msg'),roomId:user.roomId,fromMemberId:user.id,fromHandle:user.handle,
        toHandle:message.fromHandle,replyTo:message.id,kind:'update',body:data.body};
      store.messages.push(reply);
      return json(201,{id:reply.id,duplicate:false});
    }catch{return json(400,{});}
  });
  return {httpServer,async start(){
    httpServer.listen(0,'127.0.0.1');
    await once(httpServer,'listening');
    return {url:'http://127.0.0.1:'+httpServer.address().port};
  },stop:()=>new Promise(resolve=>httpServer.close(resolve))};
}
