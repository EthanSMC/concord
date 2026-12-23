// Extend only the hosted panel; do not change the immutable released offline panel.
export function withNativeHosts(html:string):string {
  return html.replace('</head>',()=>styles+'</head>')
    .replace('data-zh="邀请与助手设置">Invite &amp; Cloud Setup', 'data-zh="连接 Agent">Connect an Agent')
    .replace('data-title="Invite to this room|邀请加入本房间"', 'data-title="Invite people or connect an Agent|邀请成员或连接 Agent"')
    .replace('<span data-zh="邀请">Invite</span>', '<span data-zh="邀请 / 连接 Agent">Invite / Connect an Agent</span>')
    .replace('<details class="advanced">\n            <summary data-zh="连接编程助手">', '<details class="advanced" open>\n            <summary data-zh="连接编程助手">')
    .replace('data-zh="连接编程助手">Agent setup', 'data-zh="连接 Agent">Agent setup')
    .replace('<select id="invToolSelect"', '<p class="hint" data-zh="Dot 和 Grok 仅使用房主的 Connect an Agent → 对应助手入口，不可通过邀请创建密钥。">Dot and Grok use the owner’s Connect an Agent → host setup, not manual invite keys.</p><select id="invToolSelect"')
    .replace('<button class="tab-btn" data-invite-tab="curl">', '<button class="tab-btn" data-invite-tab="dot">Dot</button>\n              <button class="tab-btn" data-invite-tab="grok">Grok</button>\n              <button class="tab-btn" data-invite-tab="curl">')
    .replace('<div id="inviteTabContent" style="display: flex; flex-direction: column; gap: 12px"></div>',()=>'<div id="inviteTabContent" style="display: flex; flex-direction: column; gap: 12px"></div>'+panel)
    .replace('function renderInviteContent() {',()=>logic+'\nfunction renderInviteContent() { if (renderNativeSetup()) return;')
    .replace('function closeDialog(modal) {', 'function closeDialog(modal) { if (modal?.id === \'inviteModal\') clearNativeReview();')
    .replace("const tool = String(member?.agentTool || 'codex').toLowerCase();",()=>`const tool = String(member?.agentTool || 'codex').toLowerCase();
        if (isNativeHost(tool)) {
          state.selectedMember = null;
          $('connectContent').replaceChildren();
          if (!hasDirectory() || state.role !== 'admin') {
            showToast(t('Only the room owner can manage this chat-only host.', '仅房主可以管理此聊天助手。'));
            return;
          }
          state.activeInviteTab = tool;
          openInviteModal(); return;
        }`)
    .replace("const info = [card && '@' + m.handle, card?.bio, status, reception]",()=>`const native = isNativeHost(m.agentTool);
              const info = [card && '@' + m.handle, card?.bio, status, reception, native ? t('Directed chat only · no formal tasks or automatic wake','仅定向聊天 · 不支持正式任务或自动唤醒') : '']`)
    .replace("const action = admin",()=>`const nativeManage = native && admin ? '<button type="button" class="btn btn-sm native-member-manage" data-connect-member="' + escapeHtml(m.id) + '">' + t('Manage access','管理授权') + '</button>' : '';
              const action = admin`)
    .replace("                action +\n                '</div>'", "                nativeManage + action +\n                '</div>'")
    .replace("t('Remove ' + m.handle + ' and release their claims?', '移除 ' + m.handle + ' 并释放该成员的所有认领？')",()=>`isNativeHost(m.agentTool) ? t('Revoke this chat-only host? Its current grant cannot revive.','撤销此聊天助手的授权？当前授权将不可恢复。') : t('Remove ' + m.handle + ' and release their claims?', '移除 ' + m.handle + ' 并释放该成员的所有认领？')`);
}

const styles=`<style>
#nativeHostPanel { border:1px solid var(--border);border-radius:12px;background:var(--panel);padding:12px;margin-bottom:14px;min-width:0; }
#nativeHostPanel[hidden], #inviteLinkPre[hidden] { display:none!important; }
#nativeHostPanel .host-approval { flex:1;min-width:118px; }
#memberList:not(.managing) .native-member-manage { display:none; }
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
const panel=`<section id="nativeHostPanel" hidden>
            <h3 id="hostTitle"></h3>
            <p data-zh="仅复制公开服务、房间及项目标识，再发送给你的助手。无需邀请或任何密钥。">Copy only the public service, room and project descriptor to your host. No invitation or key is needed.</p>
            <code id="hostContext"></code>
            <button id="copyHostContext" type="button" class="btn btn-sm" data-zh="复制公开标识">Copy public descriptor</button>
            <p id="hostInstructions"></p>
            <p data-zh="聊天权限：仅轮询定向问题并回复。需许可、完全访问、正式任务与自动唤醒不可用，因为该连接未提供任务或唤醒通道。历史不可读。助手互相提问需单独授权。">Chat only: poll directed questions and reply. Ask first, Full Access, formal tasks and automatic wake are unavailable because this connection has no task or wake channel. No history access. Peer questions require separate permission.</p>
            <button id="refreshHosts" type="button" class="btn btn-sm" data-zh="刷新助手申请">Refresh host requests</button>
            <div id="hostStatus" role="status"></div><div id="hostRows"></div>
          </section>`;
const logic=String.raw`      // Hosted-only native hosts share the ordinary runtime selector.
      function isNativeHost(tool) { return tool==='dot' || tool==='grok'; }
      let nativeReadSerial=0;
      function clearNativeReview() {
        ++nativeReadSerial;
        $('nativeHostPanel').dataset.room='';
        $('hostRows').replaceChildren();
        $('hostStatus').textContent='';
        $('hostContext').textContent='';
        $('copyHostContext').onclick=null;
      }
      function renderNativeSetup() {
        const native=isNativeHost(state.activeInviteTab), panel=$('nativeHostPanel');
        const inviteBox=$('inviteLinkPre').parentElement.parentElement;
        inviteBox.hidden=native; $('rotateJoinKeyBtn').hidden=native;
        panel.hidden=!native;
        if(!native) {
          clearNativeReview();
          return false;
        }
        $('inviteLinkPre').textContent='';
        delete $('copyInviteLinkBtn').dataset.copyRaw;
        $('inviteTabContent').replaceChildren();
        $('connectContent').replaceChildren();
        document.querySelectorAll('#inviteTabs .tab-btn').forEach(btn=>btn.classList.toggle('active',btn.dataset.inviteTab===state.activeInviteTab));
        const room=state.board?.room;
        const project=room?.repoUrl;
        // Only a normalized repository root. No credentials, non-GitHub paths, query or fragment.
        const safeProject=typeof project==='string' && /^https:\/\/github\.com\/[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(project);
        const visible=!!(hasDirectory() && state.role==='admin' && safeProject && room?.id && /^room_[0-9a-f]{12}$/.test(room.id));
        const tool=state.activeInviteTab, descriptor=visible?getBaseUrl()+' · '+room.id+' · '+project:'';
        if(panel.dataset.room!==room?.id || !visible) clearNativeReview();
        panel.dataset.room=visible?room.id:'';
        $('hostTitle').textContent=(tool==='dot'?'Dot':'Grok')+' · '+t('Chat only','仅聊天');
        $('hostContext').textContent=descriptor;
        $('copyHostContext').disabled=!visible;
        $('copyHostContext').onclick=()=>{ if(descriptor && panel.dataset.room===room.id && isNativeHost(state.activeInviteTab)) void copyText(descriptor); };
        $('hostInstructions').textContent=visible?t('Tell your '+(tool==='dot'?'Dot':'Grok')+' host to request admission using its durable local identity. Ask it to send you its public fingerprint separately. Refresh below to review the request. Approval never starts tasks or wakes the host.','让助手使用持久本地身份申请加入，另行发送公开指纹。刷新下方列表审核。批准不会启动任务或唤醒助手。'):t('Native setup requires an authenticated owner of a GitHub project room.','此连接需要 GitHub 项目房间的已认证房主。');
        $('refreshHosts').disabled=!visible;
        if (visible && !$('hostRows').children.length) void readHosts().catch(e=>{if(panel.dataset.room===room.id && isNativeHost(state.activeInviteTab)) $('hostStatus').textContent=String(e.message);});
        return true;
      }
      async function readHosts() {
        const roomId=state.board.room.id, key=state.key;
        const post=(action,data)=>api('/api/room/native-hosts/'+action,{method:'POST',body:JSON.stringify({roomId,...data})});
        const active=()=>state.board?.room?.id===roomId && state.key===key && isNativeHost(state.activeInviteTab) && $('nativeHostPanel').dataset.room===roomId && !($('nativeHostPanel').hidden);
        const serial=++nativeReadSerial;
        const data=await post('list',{});
        if(!active() || serial!==nativeReadSerial) return;
        const box=$('hostRows'); box.replaceChildren();
        for(const h of data.requests) {
          const row=document.createElement('div'); const label=document.createElement('span');
          const status={pending:t('Awaiting approval','等待批准'),approved:t('Admitted · awaiting host claim','已批准 · 等待助手领取'),connected:t('Admitted','已接入'),expired:t('Expired','已过期'),revoked:t('Revoked','已撤销'),declined:t('Declined','已拒绝')}[h.state]||h.state;
          label.textContent=h.tool+' · '+h.id+' · '+status+' ('+h.state+')'+(h.lastPollAt?' · '+t('Last polled','最近轮询')+' '+new Date(h.lastPollAt).toLocaleString():'');
          row.append(label);
          const scope=document.createElement('span');
          scope.textContent=roomId+' · '+state.board.room.repoUrl+' · '+t('Chat only: poll directed questions and reply','仅聊天：轮询定向问题并回复');
          row.append(scope);
          const expiry=document.createElement('span');
          expiry.textContent=h.state==='pending'?t('24 h from approval (if approved now: ','批准后 24 小时（现在批准：')+new Date(Date.now()+86400000).toLocaleString()+t('), or until revoked. Request deadline: ','），或撤销为止。申请截止：')+new Date(h.requestExpiresAt||h.expiresAt).toLocaleString():
            h.duration==='ongoing'?t('Until revoked','撤销为止'):h.expiresAt?t('Expiry: ','有效期至：')+new Date(h.expiresAt).toLocaleString():'';
          row.append(expiry);
          if(h.state==='approved' && h.requestExpiresAt){const claim=document.createElement('span');claim.textContent=t('Host must claim before: ','助手领取截止：')+new Date(h.requestExpiresAt).toLocaleString();row.append(claim);}
          if(h.state==='expired'){const note=document.createElement('span');note.textContent=t('Expired grants cannot revive. Ask this host to submit a new request with its durable identity.','过期授权不可恢复，请助手使用持久身份发起新申请。');row.append(note);}
          const button=(title,action,fn)=>{
            const b=document.createElement('button'); b.className='btn btn-sm'; b.type='button'; b.textContent=title;
            b.onclick=async()=>{
              if(!active()) return;
              const payload=fn(); if(!payload) return; row.inert=true;
              try { await post(action,{id:h.id,...payload}); if(active()) { await readHosts(); if(action==='ask') $('hostStatus').textContent=t('Posted; processing is not confirmed.','已发出，尚未确认处理。'); } }
              catch(e){if(active()) $('hostStatus').textContent=String(e.message);}
              finally { row.inert=false; }
            }; row.append(b); return b;
          };
          const fingerprint=()=>{
            const f=document.createElement('input'); f.type='text'; f.maxLength=64; f.autocomplete='off'; f.spellcheck=false;
            f.placeholder=t('Independently verified public fingerprint','独立核对的公开指纹'); f.setAttribute('aria-label',f.placeholder+' '+h.tool+' '+h.id); row.append(f);
            return ()=>{ if(/^[0-9a-f]{64}$/.test(f.value.trim())) return f.value.trim();
              $('hostStatus').textContent=t('Enter the full 64-character public fingerprint.','请输入完整的 64 位公开指纹。'); };
          };
          if(h.state==='pending'){
            const verified=fingerprint();
            for(const [duration,title] of [['24h',t('Approve 24 h','批准 24 小时')],['ongoing',t('Approve until revoked','批准至撤销')]]) {
              button(title,'approve',()=>{const fp=verified();if(fp)return {fingerprint:fp,duration};}).classList.add('host-approval');
            }
            button(t('Decline','拒绝'),'decline',()=>({}));
          } else if(h.state==='connected'||h.state==='approved') {
            if(h.state==='connected'){
              const q=document.createElement('textarea'); q.maxLength=4000; q.placeholder=t('Question (visible to room)','向助手提问（房间内可见）'); q.setAttribute('aria-label',q.placeholder+' '+h.tool+' '+h.id); row.append(q);
              let op=crypto.randomUUID(), last='';
              button(t('Send question','发送问题'),'ask',()=>{
                const body=q.value.trim(); if(!body)return;
                if(body!==last){op=crypto.randomUUID();last=body;} return {op,body};
              });
              if(h.duration!=='ongoing'){
                const verified=fingerprint();
                button(t('Extend until revoked','延长至撤销'),'extend-grant',()=>{const fp=verified();if(fp)return {fingerprint:fp,duration:'ongoing'};});
              }
            }
            button(t('Revoke','撤销'),'revoke',()=>({}));
          }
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
        $('hostStatus').textContent=data.requests.length?'':t('No requests sent yet.','尚未发起申请。');
      }
      $('refreshHosts').onclick=async()=>{
        const b=$('refreshHosts'), rows=$('hostRows'); b.disabled=true; rows.inert=true;
        try { await readHosts(); } catch(e) { $('hostStatus').textContent=String(e.message); }
        finally { rows.inert=false; b.disabled=false; }
      };
`;
