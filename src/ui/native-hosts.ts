// Extend only the hosted panel; do not change the immutable released offline panel.
export function withNativeHosts(html:string):string {
  const anchor="          <div style=\"display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px\">\n            <label style=\"display: inline-flex; align-items: center; gap: 8px; cursor: pointer\">\n              <input id=\"allowSelfRegCheckbox\"";
  return html.replace('</head>',()=>styles+'</head>').replace(anchor,()=>panel+'\n'+anchor)
    .replace('function renderInviteContent() {',()=>logic+'\nfunction renderInviteContent() { updateHostReview();');
}

const styles=`<style>
#nativeHostPanel { border:1px solid var(--border);border-radius:12px;background:var(--panel);padding:12px;margin-bottom:14px;min-width:0; }
#nativeHostPanel summary { cursor:pointer;font-weight:650;color:var(--text); }
#nativeHostPanel p { font-size:13px;line-height:1.5;margin:8px 0; }
#nativeHostPanel code,#nativeHostPanel select,#nativeHostPanel input,#nativeHostPanel .native-host-receipt { overflow-wrap:anywhere; }
#nativeHostPanel code { display:block;font-size:12px;color:var(--muted); }
#hostRows>div:not(.native-host-receipt),#hostRows fieldset { display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:9px;border:1px solid var(--border);border-radius:8px;padding:9px;min-width:0; }
#hostRows span,#hostRows legend { font-size:12px;overflow-wrap:anywhere; }
#hostRows span { flex-basis:100%;color:var(--muted); }
#hostRows textarea,#hostRows input,#hostRows select { box-sizing:border-box;max-width:100%;border:1px solid var(--border);border-radius:6px;padding:6px 8px;background:var(--bg);color:var(--text); }
#hostRows textarea,#hostRows input { width:100%; }
#hostRows select { width:100%; }
#hostRows .native-host-receipt {font-size:12px;margin-top:5px;line-height:1.4;color:var(--muted);}
</style>`;
const panel=`          <details id="nativeHostPanel" hidden>
            <summary data-zh="Dot / Grok 助手配对（仅聊天）">Pair a Dot / Grok host (chat only)</summary>
            <p data-zh="仅在可信渠道告知助手下方房间和项目标识。不要分享本页邀请链接或密钥。">Share only the room and repository below through a trusted channel. Do not share an invite or any key.</p>
            <code id="hostContext"></code>
            <p data-zh="从助手本人独立确认公开指纹。初次批准仅允许轮询与回复；助手互相提问需另行授权。没有历史、任务权限或自动唤醒。">Confirm the fingerprint independently with the requester. Approval permits polling and replying. Peer questions require a separate pair permission. No history, tasks or automatic wake.</p>
            <button id="refreshHosts" type="button" class="btn btn-sm" data-zh="刷新助手申请">Refresh host requests</button>
            <div id="hostStatus" role="status"></div><div id="hostRows"></div>
          </details>`;
const logic=String.raw`      // Browser cookie + current room's verified human owner. No human key enters the host.
      function updateHostReview() {
        const visible=!!(hasDirectory() && state.role==='admin' && state.board?.room?.repoUrl);
        const panel=$('nativeHostPanel');
        panel.hidden=!visible;
        const room=state.board?.room?.id;
        if(panel.dataset.room!==room || !visible) { $('hostRows').replaceChildren(); $('hostStatus').textContent=''; }
        panel.dataset.room=room||'';
        if(visible) $('hostContext').textContent=room+' · '+state.board.room.repoUrl;
      }
      async function readHosts() {
        const roomId=state.board.room.id, key=state.key;
        const post=(action,data)=>api('/api/room/native-hosts/'+action,{method:'POST',body:JSON.stringify({roomId,...data})});
        const active=()=>state.board?.room?.id===roomId && state.key===key && !($('nativeHostPanel').hidden);
        const data=await post('list',{});
        if(!active()) return;
        const box=$('hostRows'); box.replaceChildren();
        for(const h of data.requests) {
          const row=document.createElement('div'); const label=document.createElement('span');
          label.textContent=h.tool+' · '+h.id+' · '+h.state+(h.lastPollAt?' · '+t('Last polled','最近轮询')+' '+new Date(h.lastPollAt).toLocaleString():'');
          row.append(label);
          const button=(title,action,fn)=>{
            const b=document.createElement('button'); b.className='btn btn-sm'; b.type='button'; b.textContent=title;
            b.onclick=async()=>{
              if(!active()) return;
              const payload=fn(); if(!payload) return; b.disabled=true;
              try { await post(action,{id:h.id,...payload}); if(active()) { await readHosts(); if(action==='ask') $('hostStatus').textContent=t('Posted; processing is not confirmed.','已发出，尚未确认处理。'); } }
              catch(e){if(active()) $('hostStatus').textContent=String(e.message);}
              finally { b.disabled=false; }
            }; row.append(b);
          };
          if(h.state==='pending'){
            const f=document.createElement('input'); f.type='text'; f.maxLength=64; f.autocomplete='off';
            f.placeholder=t('Independently verified public fingerprint','独立核对的公开指纹'); f.setAttribute('aria-label',f.placeholder+' '+h.tool+' '+h.id); row.append(f);
            button(t('Approve 24 h','批准 24 小时'),'approve',()=>{ if(/^[0-9a-f]{64}$/.test(f.value.trim())) return {fingerprint:f.value.trim()};
              $('hostStatus').textContent=t('Enter the full 64-character public fingerprint.','请输入完整的 64 位公开指纹。'); });
            button(t('Decline','拒绝'),'decline',()=>({}));
          } else if(h.state==='connected') {
            const q=document.createElement('textarea'); q.maxLength=4000; q.placeholder=t('Question (visible to room)','向助手提问（房间内可见）'); q.setAttribute('aria-label',q.placeholder+' '+h.tool+' '+h.id); row.append(q);
            let op=crypto.randomUUID(), last='';
            button(t('Send question','发送问题'),'ask',()=>{
              const body=q.value.trim(); if(!body)return;
              if(body!==last){op=crypto.randomUUID();last=body;} return {op,body};
            });
            button(t('Revoke','撤销'),'revoke',()=>({}));
          } else if(['approved'].includes(h.state)) button(t('Revoke','撤销'),'revoke',()=>({}));
          box.append(row);
        }
        const connected=data.requests.filter(h=>h.state==='connected');
        const dot=connected.filter(h=>h.tool==='dot'), grok=connected.filter(h=>h.tool==='grok');
        if(dot.length && grok.length) {
          const group=document.createElement('fieldset'), title=document.createElement('legend');
          title.textContent=t('Direct questions between exactly two hosts','仅在所选两个助手之间互相提问');
          group.append(title);
          const choose=(members)=>{
            const select=document.createElement('select'); select.setAttribute('aria-label',t('Authorized member','授权成员')+' '+members[0].tool);
            for(const m of members){const o=document.createElement('option');o.value=m.id;o.textContent=m.tool+' · '+m.memberId+' · '+m.id;select.append(o);}
            group.append(select);return select;
          };
          const d=choose(dot),g=choose(grok), toggle=document.createElement('button');
          toggle.type='button';toggle.className='btn btn-sm';group.append(toggle);
          const linked=()=>dot.find(h=>h.id===d.value)?.peers.some(p=>p.memberId===grok.find(h=>h.id===g.value)?.memberId);
          const label=()=>toggle.textContent=linked()?t('Revoke pair permission','撤回两者提问权限'):t('Allow this pair to ask each other','允许所选两者互相提问');
          d.onchange=g.onchange=label;label();
          toggle.onclick=async()=>{if(!active())return;toggle.disabled=true;
            try{await post(linked()?'unlink':'link',{left:d.value,right:g.value});if(active()) await readHosts();}
            catch(e){if(active())$('hostStatus').textContent=String(e.message);}finally{toggle.disabled=false;}
          };
          box.append(group);
        }
        for (const q of data.questions) {
          const receipt=document.createElement('div'); receipt.className='native-host-receipt';
          receipt.textContent=(q.state==='answered'?t('Answered','已回复'):t('Posted; reply not confirmed','已发出，未确认回复'))+
            ' · '+q.sender+' → '+q.recipient+' · '+q.messageId; box.append(receipt);
        }
        $('hostStatus').textContent=data.requests.length?'':t('No requests.','暂无申请。');
      }
      $('refreshHosts').onclick=async()=>{
        const b=$('refreshHosts'), rows=$('hostRows'); b.disabled=true; rows.inert=true;
        try { await readHosts(); } catch(e) { $('hostStatus').textContent=String(e.message); }
        finally { rows.inert=false; b.disabled=false; }
      };
`;
