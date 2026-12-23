// This view belongs to the authenticated hosted dashboard. Keep the immutable
// 1.2.0 update pair intact, including the offline compatibility template.
export function withDelegations(html: string) {
  return html.replace('</head>', styles + '</head>').replace('</body>', script + '</body>');
}

const styles = `<style>
#delegations .tool { min-height:30px; color:var(--accent); font-size:12px }
#delegations .tool.danger { color:var(--rose) }
#delegations article { background:var(--bg); border:1px solid var(--border);
  padding:12px; margin:8px 0; border-radius:12px; overflow-wrap:anywhere }
#delegations .route { display:flex; align-items:baseline; flex-wrap:wrap; gap:6px; font-weight:600 }
#delegations .route b { font-weight:600; min-width:0 }
#delegations .route span { color:var(--muted) }
#delegations .scope { margin-top:7px; font-size:13px }
#delegations p { margin:5px 0; color:var(--muted); font-size:12px }
#delegations .line { display:flex; align-items:center; justify-content:space-between; gap:6px; flex-wrap:wrap }
#delegations .mark { font-size:12px; font-weight:600; color:var(--muted) }
#delegations .mark[data-state="active"] { color:var(--emerald) }
#delegations .mark[data-state="revoking"] { color:var(--amber) }
#delegations details { margin-top:6px; font-size:12px; color:var(--muted) }
#delegations code { display:block; margin:5px 0; font:11px/1.5 var(--mono); user-select:all; overflow-wrap:anywhere }
#delegations [role="alert"] { color:var(--rose) }
</style>`;

const script = `<script>
(() => {
  const people = $('people');
  const section = document.createElement('section');
  section.id = 'delegations';
  section.className = 'people-sect';
  section.hidden = true;
  $('memberList').closest('section').after(section);
  let generation = 0, key = '', busy = false, next, language;
  function node(tag, parent, text, css) {
    const e = document.createElement(tag);
    if (text) e.textContent = text;
    if (css) e.className = css;
    parent.append(e);
    return e;
  }
  function button(parent, text, handler, danger = false) {
    const b = node('button', parent, text, danger ? 'tool danger' : 'tool');
    b.type = 'button';
    b.onclick = handler;
    return b;
  }
  function schedule(ms) {
    clearTimeout(next);
    if (ms > 0) next = setTimeout(() => load(true), ms);
  }
  function current() {
    return !people.hidden && !document.hidden && key && key === state.key && state.board &&
      key.endsWith(':' + state.board.room.id);
  }
  function render(data) {
    section.replaceChildren();
    const head = node('h2', section, t('Delegations', '委托授权'), 'people-title');
    node('span', head, null, 'spacer');
    button(head, t('Refresh', '刷新'), () => load(true));
    const hint = node('p', section);
    hint.setAttribute('role','status');
    if (!data) {
      hint.textContent = t('Checking permissions…', '正在查询授权…');
      return;
    }
    if (data.error) {
      hint.setAttribute('role','alert');
      hint.textContent = t('Could not verify status. Refresh to retry.', '无法核对状态，请刷新重试。');
      return;
    }
    hint.textContent = data.delegations.length ?
      t('Only grants bound to your account appear here.', '只显示与你的身份绑定的委托。') :
      t('No delegations. Confirm a request on the receiving device first.', '还没有委托。首次授权需在接收设备上确认。');
    const mine = node('details', section);
    node('summary', mine, t('First device setup', '首次关联签名设备'));
    node('p', mine, t('Only needed for initial signing setup. Ordinary tasks need no code.', '仅首次关联签名设备时使用。普通接单无需编号。'));
    node('code', mine, data.controller);
    button(mine, t('Copy ID', '复制编号'), () => copyText(data.controller));
    let interval = 0;
    for (const d of data.delegations) {
      const row = node('article', section);
      const pair = node('div', row, null, 'route');
      node('b', pair, d.sender);
      node('span', pair, '→');
      node('b', pair, d.receiver);
      node('div', row, t('Concord · Client manifest signing', 'Concord · 客户端清单签名'), 'scope');
      const time = new Date(d.expiresAt).toLocaleString(chinese ? 'zh-CN' : 'en', {dateStyle:'medium', timeStyle:'short'});
      node('p', row, (d.state === 'expired' ? t('Expired ', '过期时间 ') : t('Expires ', '有效期至 ')) + time);
      const ref = node('details', row);
      node('summary', ref, t('Scope and identity', '授权范围与身份'));
      node('code', ref, d.repo);
      node('code', ref, d.senderId + ' → ' + d.receiverId);
      node('code', ref, d.id);
      const line = node('div', row, null, 'line');
      const label = {active:t('Active','有效'), revoking:t('Revoking','撤销中'),
        revoked:t('Revoked','已撤销'), expired:t('Expired','已过期')}[d.state];
      const mark = node('span', line, label || t('Unknown','未知'), 'mark');
      mark.dataset.state = d.state;
      if (d.state === 'revoking') {
        node('p', row, t('New requests stopped. Waiting for the receiving device.', '已拦截新请求，等待接收设备确认。'));
        interval = 4000;
      }
      if (d.state !== 'active') continue;
      if (!interval) interval = 30000;
      const stop = button(line, t('Revoke','撤销'), () => {
        if (busy || !current()) return;
        busy = true;
        schedule(0);
        stop.hidden = true;
        const ask = node('div', row);
        node('p', ask, t('Stop new requests and queued work? Existing signatures remain valid.',
          '停止新请求和排队中的任务？已签发的签名仍然有效。'));
        const buttons = node('div', ask, null, 'line');
        const cancel = button(buttons, t('Cancel','取消'), () => {
          busy = false; ask.remove(); stop.hidden = false; stop.focus(); schedule(interval);
        });
        const confirm = button(buttons, t('Confirm revocation','确认撤销'), async () => {
          if (!current()) return;
          const before = generation;
          cancel.disabled = confirm.disabled = true;
          confirm.textContent = t('Stopping…', '正在停用…');
          try {
            await api('/api/delegations/' + encodeURIComponent(d.id) + '/revoke',
              {method:'POST', body:JSON.stringify({confirm:d.id})});
          } catch {
            if (before === generation && current())
              showToast(t('Not confirmed. Rechecking status.', '未收到确认，正在重新核对。'));
          } finally {
            if (before === generation) { busy = false; previous = ''; load(true); }
          }
        }, true);
        cancel.focus();
      }, true);
    }
    schedule(interval);
  }
  let previous = '';
  async function load(force = false) {
    const identity = state.key && state.key.startsWith('person_') && !people.hidden && !document.hidden &&
      state.board && state.key.endsWith(':' + state.board.room.id) ? state.key : '';
    if (key === identity && language === chinese && (!force || busy)) return;
    const switched = key !== identity || language !== chinese;
    const request = ++generation;
    key = identity; language = chinese; busy = false; schedule(0);
    if (switched) { previous = ''; section.replaceChildren(); }
    section.hidden = !identity;
    if (!identity) return;
    if (!previous) render(null);
    try {
      const data = await api('/api/delegations');
      if (!current() || request !== generation || busy) return;
      const snapshot = JSON.stringify(data);
      if (previous !== snapshot) { previous = snapshot; render(data); }
      else schedule(data.delegations.some(d => d.state === 'revoking') ? 4000 : 30000);
    } catch {
      if (request === generation && current()) { previous = ''; render({error:true}); }
    }
  }
  new MutationObserver(() => load()).observe(people, {attributes:true,attributeFilter:['hidden']});
  new MutationObserver(() => load()).observe($('memberList'), {childList:true});
  document.addEventListener('visibilitychange', () => load(true));
  load();
})();
</script>`;
