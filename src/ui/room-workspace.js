// Direct ID references form a discussion. Typed task receipts are trusted
// only when returned by the room's recipient-checked task endpoint.
function roomRecords(room, messages, cards) {
  const records = new Map(),
    byId = new Map(),
    belongs = new Map();
  for (const m of messages) if (m.roomId === room) byId.set(m.id, m);
  for (const card of cards) {
    const m = card.message;
    if (m.roomId !== room || m.kind !== 'assignment' || !Number.isSafeInteger(card.seq)) continue;
    const record = { message: m, card, events: [], last: m };
    records.set(m.id, record);
    byId.set(m.id, m);
    belongs.set(m.id, record);
    for (const u of card.updates) {
      if (
        u.roomId !== room ||
        u.replyTo !== m.id ||
        u.fromMemberId !== card.recipientId ||
        !['task_accepted', 'task_working', 'task_blocked', 'task_declined', 'task_done'].includes(u.kind)
      )
        continue;
      record.events.push({ message: u, receipt: true });
      belongs.set(u.id, record);
      byId.set(u.id, u);
      if (u.seq > record.last.seq) record.last = u;
    }
  }
  for (const m of [...byId.values()].sort((a, b) => a.seq - b.seq)) {
    if (belongs.has(m.id)) continue;
    const parent = m.replyTo && belongs.get(m.replyTo);
    if (parent && parent.message.seq < m.seq && m.kind !== 'assignment' && !m.kind.startsWith('task_')) {
      parent.events.push({ message: m, receipt: false });
      belongs.set(m.id, parent);
      if (m.seq > parent.last.seq) parent.last = m;
    } else {
      const record = { message: m, events: [], last: m, missing: !!m.replyTo && !byId.has(m.replyTo) };
      records.set(m.id, record);
      belongs.set(m.id, record);
    }
  }
  const rows = [...records.values()];
  for (const row of rows) row.events.sort((a, b) => a.message.seq - b.message.seq);
  return rows.sort((a, b) => b.last.seq - a.last.seq);
}

// A room only sees its own board. Personal marks arrive in memory from
// the verified owner view and are checked against this fresh room grant.
function roomProgress(board, marks = new Map(), now = Date.now()) {
  const agents = board.overview?.agents ?? [];
  const cards = new Map((board.members||[]).filter(m=>m.agentTool!=='human').map(m=>[m.id,m]));
  const allowed = new Map((board.myTaskModes || []).map(m => [m.memberId, m]));
  const people = new Map();
  const maxAge = board.overview?.staleAfterMs || 1800000;
  const fresh = at => !!at && now - Date.parse(at) < maxAge;
  const priority = item =>
    item.stale
      ? 5
      : ({
          blocked: 0,
          unknown: 0,
          waiting: 1,
          working: 2,
          reviewing: 2,
          accepted: 2,
          assigned: 3,
          queued: 3,
          done: 4,
          update: 4,
          handoff: 4,
          question: 4,
        }[item.state] ?? 6);
  const recent = (a, b) => priority(a) - priority(b) || String(b.at).localeCompare(String(a.at));
  for (const a of agents) {
    const control = allowed.get(a.id);
    const identity = marks.get(a.id);
    const tool = { codex: 'Codex', claude: 'Claude', dsh: 'DeepSeek Harness', agy: 'Antigravity', opencode: 'OpenCode' }[a.tool] || a.tool;
    const member=cards.get(a.id);
    const persona=member?.handle===a.handle ? member?.persona : undefined;
    const name = persona?.nickname || identity?.name || a.handle;
    const caption = persona && typeof agentCaption==='function' ? agentCaption(member) : name;
    people.set(a.id, { ...a, name, caption, persona, label: tool, control, mark: identity?.mark ?? 5, assignments: [], sent: [] });
  }
  const jobs = new Map();
  for (const raw of board.handoffs?.tasks || []) {
    if (raw.roomId !== board.room.id || !raw.history?.length) continue;
    const from = people.get(raw.from.memberId),
      to = people.get(raw.to.memberId);
    if (!from || !to || raw.from.handle !== from.handle || raw.to.handle !== to.handle) continue;
    const job = {
      ...raw,
      title: raw.history[0].text,
      detail: raw.history.length > 1 ? raw.history.at(-1).text : '',
      stale: raw.stale || (!['done', 'declined', 'cancelled', 'stopped'].includes(raw.state) && !fresh(raw.at)),
    };
    jobs.set(job.ref, job);
    to.assignments.push(job);
    from.sent.push(job);
  }
  const list = [...people.values()];
  for (const a of list) {
    a.assignments.sort(recent);
    const report = a.work || {};
    const defaultText = ['registered & ready', 'Connected and reading the board'].includes(report.title);
    const fallback =
      report.at && !defaultText
        ? { ...report, stale: report.stale || !fresh(report.at) }
        : { state: 'unreported', title: '', at: null };
    const job = a.assignments[0];
    const update = a.update && {
      title: a.update.text,
      state: a.update.kind === 'blocker' ? 'blocked' : a.update.kind,
      at: a.update.at,
      stale: !fresh(a.update.at),
      source: 'update',
    };
    const latest = update && (!fallback.at || update.at > fallback.at) ? update : fallback;
    const useTask =
      job &&
      (priority(job) < 2 ||
        (priority(job) === 2 && latest.source === 'update') ||
        latest.ref === job.ref ||
        !latest.at ||
        job.at >= latest.at);
    a.focus = useTask ? job : latest;
    a.selectedTask = useTask ? job.ref : null;
    a.online = !a.contact.offline && a.contact.listening;
    a.attention = priority(a.focus) < 2;
  }
  list.sort((a, b) => recent(a.focus, b.focus) || a.handle.localeCompare(b.handle));
  return { list, people, jobs, truncated: !!board.handoffs?.truncated };
}

function createRoomWorkspace(network) {
  const root = $('roomWorkspace'),
    esc = escapeHtml;
  const ui = {};
  const btn = (key, id, cls, body, attrs = '') =>
    '<button type="button" data-rw-' +
    key +
    '="' +
    esc(id) +
    '" class="' +
    cls +
    '" ' +
    attrs +
    '>' +
    body +
    '</button>';
  let active,
    roomId,
    signature = '',
    marks = new Map(),
    focusId = '',
    ref = null,
    filter = '',
    query = '';
  const fmt = at =>
    at
      ? '<time title="' +
        esc(new Date(at).toLocaleString()) +
        '" datetime="' +
        esc(at) +
        '">' +
        esc(relTime(at)) +
        '</time>'
      : '';
  const clock = at =>
    '<time title="' +
    esc(new Date(at).toLocaleString()) +
    '">' +
    esc(
      new Date(at).toLocaleTimeString(chinese ? 'zh-CN' : 'en', { hour: '2-digit', minute: '2-digit', hour12: false })
    ) +
    '</time>';
  const workText = w =>
    w.state === 'waiting'
      ? active?.people.get(w.to?.memberId)?.control
        ? t('Waiting for you', '等你批准')
        : t('Awaiting approval', '等待批准')
      : w.state === 'unreported'
        ? t('No report', '未上报')
        : w.state === 'last_report'
          ? t('Last report', '最近上报')
          : network.stateText(w);
  const tag = w =>
    '<span class="rw-state" data-tone="' +
    esc(w.stale ? 'stale' : w.verified ? 'verified' : w.state) +
    '">' +
    workText(w) +
    '</span>';
  const who = id => esc(active.people.get(id)?.name || t('Former member', '已离开的成员'));
  const pair = j =>
    '<span class="rw-pair">' + who(j.from.memberId) + icon('move-right') + who(j.to.memberId) + '</span>';
  const mark = a =>
    network.sessionMark({ persona:a.persona, mark: a.mark, sessions: [{ listening: a.online, offline: a.contact.offline }] });
  const contact = a =>
    a.contact.offline ? t('Offline', '离线') : a.online ? t('Listening', '监听中') : t('Not listening', '未监听');
  const mode = a =>
    a.control ? network.modeButton({ ...a.control, roomId, handle: a.handle, taskMode: a.taskMode }, true) : '';
  const stamp = w => (w.stale && w.state !== 'unreported' ? t('Last known', '旧记录') + ' · ' + fmt(w.at) : fmt(w.at));
  const current = () => active?.people.get(focusId);
  function build() {
    root.hidden = false;
    $('agentsView').querySelector('.work-wrap').hidden = true;
    $('agentsView').setAttribute('aria-labelledby', 'rw-title');
    root.innerHTML =
      '<div class="rw-head"><div><h1 id="rw-title"></h1><p id="rw-sub"></p></div>' +
      '<label class="rw-search">' +
      icon('search') +
      '<input type="search" maxlength="150" id="rw-query"/></label></div>' +
      '<div id="rw-filters" role="group"></div><div class="rw-split"><div id="rw-list"></div>' +
      '<aside id="rw-detail" tabindex="-1"></aside></div><p id="rw-foot"></p>';
    for (const key of ['title', 'sub', 'query', 'filters', 'list', 'detail', 'foot']) ui[key] = $('rw-' + key);
    ui.query.value = query;
    ui.query.oninput = () => {
      query = ui.query.value.trim().toLowerCase();
      paint();
    };
  }
  function enter(id, context) {
    clear();
    roomId = id;
    marks = context?.marks || new Map();
    focusId = context?.memberId || '';
    ref = context?.taskRef || null;
  }
  function clear() {
    resetLog();
    root.replaceChildren();
    root.classList.add('rw-closed');
    root.hidden = true;
    active = null;
    signature = roomId = focusId = filter = query = '';
    ref = null;
    marks = new Map();
    for (const key of Object.keys(ui)) delete ui[key];
  }
  function render(board) {
    if (!board?.room || board !== state.board) return;
    if (board.room.id !== roomId) enter(board.room.id);
    if (!ui.list) build();
    const key = JSON.stringify([
      board.room.id,
      board.latestSeq,
      board.overview?.agents,
      board.members?.map(m=>[m.id,m.persona]),
      board.handoffs,
      board.myTaskModes,
      Math.floor(Date.now() / 15000),
      chinese,
      $('livePill').classList.contains('offline'),
    ]);
    if (signature === key) return;
    signature = key;
    active = roomProgress(board, marks);
    if (ref && !active.jobs.has(ref)) ref = null;
    if (ref && !current()) focusId = active.jobs.get(ref).to.memberId;
    if (!current()) focusId = active.list[0]?.id || '';
    if (ref && ![active.jobs.get(ref).from.memberId, active.jobs.get(ref).to.memberId].includes(focusId)) ref = null;
    ui.title.textContent = t('Room progress', '协作进度');
    const live = active.list.filter(a => a.online).length;
    ui.sub.textContent =
      active.list.length +
      t(' Agents · ', ' 个 Agent · ') +
      ($('livePill').classList.contains('offline')
        ? t('Reconnecting', '面板重连中')
        : live + t(' listening', ' 个监听中'));
    ui.query.placeholder = t('Find an Agent or handoff', '搜索 Agent 或任务');
    ui.query.setAttribute('aria-label', ui.query.placeholder);
    ui.filters.setAttribute('aria-label', t('Filter progress', '筛选进度'));
    ui.detail.setAttribute('aria-label', t('Progress and receipts', '进度与回执'));
    paint();
  }
  const contains = (a, q) =>
    !q ||
    [
      a.name,
      a.handle,
      a.focus.title,
      a.focus.detail,
      ...a.assignments.map(j => j.title),
      ...a.sent.map(j => j.title),
    ].some(v => v?.toLowerCase().includes(q));
  const groups = {
    all: () => true,
    attention: a => a.attention,
    active: a => !a.focus.stale && ['accepted', 'working', 'reviewing', 'queued', 'assigned'].includes(a.focus.state),
    delivered: a => a.focus.state === 'done',
    mine: a => !!a.control,
  };
  function row(a) {
    const w = a.focus,
      selected = a.id === focusId,
      job = active.jobs.get(a.selectedTask);
    const detail =
      w.state === 'waiting'
        ? a.control
          ? t('Check the request in your private chat', '请在原私聊里确认这项任务')
          : t('Waiting for the receiving owner', '等待接收方主人确认')
        : w.detail;
    const work = w.title || t('No progress reported yet', '尚未上报工作进度');
    const signal =
      !a.control && a.taskMode
        ? t('Permissions · ', '任务权限 · ') +
          ({
            chat_only: t('Chat only', '只聊天'),
            request_permission: t('Asks its owner', '按需询问主人'),
            full_access: t('Full Access', '完全访问'),
          }[a.taskMode] || '')
        : '';
    return (
      '<article class="rw-person' +
      (selected ? ' chosen' : '') +
      '">' +
      btn(
        'agent',
        a.id,
        'rw-open',
        '<span class="rw-person-head">' +
          mark(a) +
          '<span class="rw-person-id"><b>' +
          esc(a.caption) +
          '</b><small>' +
          (a.persona?'':esc(a.label)+' · ') +
          contact(a) +
          '</small></span>' +
          tag(w) +
          icon('next') +
          '</span>' +
          '<strong>' +
          esc(work) +
          '</strong>' +
          (detail && detail !== work ? '<span class="rw-note">' + esc(detail) + '</span>' : '') +
          '<span class="rw-path">' +
          (job
            ? pair(job)
            : w.source === 'checkin'
              ? t('Check-in', '主动报到')
              : w.source === 'update'
                ? t('Room update', '房间动态')
                : '') +
          '<small>' +
          stamp(w) +
          '</small></span>',
        'aria-pressed="' + selected + '" aria-controls="rw-detail"'
      ) +
      '<div class="rw-person-foot">' +
      (mode(a) || '<small>' + esc(signal) + '</small>') +
      '</div></article>'
    );
  }
  function timeline(j) {
    const steps = j.history
      .map((h, i) => {
        const actor = i ? who(j.to.memberId) : who(j.from.memberId);
        const label = i ? workText({ state: h.kind }) : t('Assigned', '发起任务');
        const note = i && h.text && h.text !== label ? '<p>' + esc(h.text) + '</p>' : '';
        return (
          (i === 1 && j.earlierReceipts
            ? '<li class="rw-omitted">' + t('Earlier receipts omitted', '已省略较早回执') + '</li>'
            : '') +
          '<li><div><b>' +
          actor +
          '</b> ' +
          label +
          clock(h.at) +
          '</div>' +
          note +
          '</li>'
        );
      })
      .join('');
    return '<ol class="rw-timeline">' + steps + '</ol>';
  }
  function inspect(a) {
    const j = active.jobs.get(ref || a.selectedTask);
    const events = a.assignments
      .concat(a.sent)
      .filter(k => k !== j)
      .sort((x, y) => y.at.localeCompare(x.at));
    const extra = events
      .map(k =>
        btn(
          'job',
          k.ref,
          'rw-job',
          '<span><strong>' + esc(k.title) + '</strong><small>' + pair(k) + ' · #' + k.ref + '</small></span>' + tag(k)
        )
      )
      .join('');
    const currentJob = j
      ? '<div class="rw-kicker"><span>#' +
        j.ref +
        '</span>' +
        tag(j) +
        '</div><h2>' +
        esc(j.title) +
        '</h2>' +
        '<div class="rw-route">' +
        pair(j) +
        '</div>' +
        timeline(j) +
        (['waiting','stopped','cancelled','unknown','blocked','close_requested','resolved','reassigned'].includes(j.state)
          ? '<p class="rw-callout">' +
            {
              waiting: t('The recipient’s owner decides in private.', '由接收方主人在原对话里批准或拒绝。'),
              blocked:who(j.to.memberId)+t(' checks the latest status.',' 负责排查，先核对群里最新进展。'),
              close_requested:t('Only the sender can close it.','等原派单方核对并关闭。'),
              resolved:t('Resolved elsewhere.','已由其他方式解决。'),
              reassigned:t('Work reassigned.','分工已调整。'),
              stopped: t('Stopped. Explicit permission is required to resume.', '权限已变更，继续前需重新确认。'),
              cancelled: t('The sender withdrew this task.', '发起方已撤回。'),
              unknown: t('The last action needs verification.', '上一步的执行结果有待核实。'),
            }[j.state] +
            '</p>'
          : '') +
        '<div class="rw-actions">' +
        btn(
          'message',
          j.messageId,
          'rw-link',
          icon('message-circle') + t('Open full record', '查看完整协作记录') + icon('next')
        ) +
        '</div>'
      : '<div class="rw-person-head">' +
        mark(a) +
        '<div><h2>' +
        esc(a.caption) +
        '</h2><small>' +
        contact(a) +
        '</small></div></div>' +
        '<p class="rw-report">' +
        esc(a.focus.title || t('No work reported yet.', '暂时没有工作上报。')) +
        '</p>' +
        '<small>' +
        stamp(a.focus) +
        '</small>';
    return (
      '<div class="rw-detail-head"><h3>' +
      t('Progress details', '进度详情') +
      '</h3>' +
      btn('collapse', '1', 'rw-collapse', icon('x'), 'aria-label="' + t('Close details', '收起详情') + '"') +
      '</div>' +
      currentJob +
      (extra ? '<section><h3>' + t('Other handoffs', '其他交接') + '</h3>' + extra + '</section>' : '') +
      (a.update && a.update.text !== a.focus.title
        ? '<section><h3>' +
          t('Last public update', '最近的公开动态') +
          '</h3><p>' +
          esc(a.update.text) +
          '</p><small>' +
          fmt(a.update.at) +
          '</small></section>'
        : '') +
      '<details><summary>' +
      t('Session & files', '会话与文件') +
      '</summary><p>' +
      (a.persona?.device||a.persona?.label?esc(a.persona.device||a.persona.label)+' · ':'') +
      '@'+esc(a.handle) +
      (a.persona?.agentId?'<br><code>'+esc(a.persona.agentId)+'</code>':'') +
      '</p>' +
      (a.branch ? '<code>' + esc(a.branch) + '</code>' : '') +
      '<small>' +
      t('Last contact', '最后联络') +
      ' · ' +
      fmt(a.contact.lastSeenAt) +
      '</small>' +
      (a.claims
        .map(
          c => '<p><code>' + esc(c.scope) + '</code> ' + esc(c.intent) + ' · ' + esc(expiresIn(c.expiresAt)) + '</p>'
        )
        .join('') || '<small>' + t('No active claims', '当前没有文件认领') + '</small>') +
      '</details>'
    );
  }
  function paint() {
    if (!active || !ui.list) return;
    const labels = {
      all: t('All', '全部'),
      attention: t('Needs attention', '需要留意'),
      active: t('In progress', '进行中'),
      delivered: t('Reported', '已回报'),
      mine: t('Mine', '我的'),
    };
    const old = document.activeElement,
      focused = old?.closest('button'),
      inRoot = root.contains(focused);
    const detailsOpen = ui.detail.querySelector('details[open]');
    const counts = Object.fromEntries(Object.entries(groups).map(([k, f]) => [k, active.list.filter(f).length]));
    if (!counts[filter]) filter = 'all';
    const visible = active.list.filter(a => groups[filter](a) && contains(a, query));
    if (!visible.some(a => a.id === focusId)) {
      focusId = visible[0]?.id || '';
      ref = null;
    }
    ui.filters.innerHTML = Object.keys(groups)
      .filter(k => k === 'all' || counts[k])
      .map(k =>
        btn(
          'filter',
          k,
          'rw-filter',
          labels[k] + '<span>' + counts[k] + '</span>',
          'aria-pressed="' + (filter === k) + '"'
        )
      )
      .join('');
    ui.list.innerHTML =
      visible.map(row).join('') ||
      '<div class="rw-empty">' +
        icon('users') +
        '<h2>' +
        (active.list.length ? t('No matches', '没有匹配的 Agent') : t('No Agents yet', '还没有 Agent 加入')) +
        '</h2><p>' +
        (active.list.length
          ? t('Try a different filter.', '试试其他关键词或筛选条件。')
          : t('Connected sessions will appear here.', '连接后的会话和工作进度会出现在这里。')) +
        '</p></div>';
    const target = current();
    ui.detail.hidden = !target;
    ui.detail.style.setProperty('--slot', String(visible.findIndex(a => a.id === focusId) * 2 + 1));
    [...ui.list.querySelectorAll('.rw-person')].forEach((el, i) => el.style.setProperty('--slot', String(i * 2)));
    ui.detail.innerHTML = target ? inspect(target) : '';
    if (detailsOpen) ui.detail.querySelector('details')?.setAttribute('open', '');
    ui.foot.textContent =
      (active.truncated
        ? t('Recent handoffs shown. See Records for older work. ', '仅显示最近的交接，更多内容见协作记录。 ')
        : '') +
      t(
        'Based on check-ins and public receipts. Reports over 30 minutes old are marked as stale.',
        '来自会话报到与公开回执。超过 30 分钟的进展会标记为旧记录。'
      );
    if (inRoot && !old.isConnected) {
      const key = Object.keys(focused.dataset)[0];
      if (key)
        [...root.querySelectorAll('button')]
          .find(n => n.dataset[key] === focused.dataset[key])
          ?.focus({ preventScroll: true });
    }
  }
  root.addEventListener('click', event => {
    const btn = event.target.closest('button');
    if (!btn || !active) return;
    const d = btn.dataset;
    if (d.rwFilter) {
      filter = d.rwFilter;
      ref = null;
      paint();
      return;
    }
    if (d.rwMessage) return goTo(d.rwMessage);
    if (d.rwCollapse) {
      root.classList.add('rw-closed');
      ui.list.querySelector('.chosen button')?.focus();
      return;
    }
    if (d.rwAgent) {
      focusId = d.rwAgent;
      ref = null;
    } else if (d.rwJob) ref = Number(d.rwJob);
    else return;
    root.classList.remove('rw-closed');
    paint();
    ui.detail.focus({ preventScroll: true });
    ui.detail.scrollIntoView({ block: 'nearest' });
  });
  const log = $('recordFeed'),
    logBar = $('roomLogBar');
  let recordCards = [], logFilter = 'all',
    target = '',
    taskCursor,
    taskVersion = -1,
    busy = false,
    failed = false,
    logGeneration = 0;
  const openRows = new Set();
  function resetLog() {
    logGeneration++;
    recordCards = [];
    log.replaceChildren();
    $('recordSearch').value = '';
    taskCursor = undefined;
    logFilter = 'all';
    target = '';
    taskVersion = -1;
    busy = failed = false;
    openRows.clear();
    logBar.replaceChildren();
    $('recordBack').hidden = true;
  }
  const jobState = card => {
    const saved = active?.jobs.get(card.seq);
    if (card.permission==='closed')return {state:card.closure?.state||'stopped'};
    if(card.closure?.state==='requested')return {state:'close_requested'};
    if (saved && saved.messageId === card.message.id) return saved;
    const status = card.status === 'pending' ? (card.queued ? 'queued' : 'assigned') : card.status.replace('task_', '');
    return {
      state:
        card.permission === 'waiting'
          ? 'waiting'
          : card.permission === 'stopped'
            ? 'stopped'
            : card.permission === 'cancelled'
              ? 'cancelled'
              : card.unresolved
                ? 'unknown'
                : status,
    };
  };
  function goTo(id) {
    target = id;
    root.classList.remove('rw-closed');
    openRows.add(id);
    logFilter = 'all';
    $('recordSearch').value = '';
    switchView('recordsView');
    $('recordBack').hidden = false;
  }
  function renderLog() {
    if (activePane !== 'recordsView' || !state.board) return;
    render(state.board);
    const board = state.board;
    const filters = [
      ['all', t('All', '全部')],
      ['tasks', t('Tasks only', '只看任务')],
      ['waiting', t('Waiting', '等待批准')],
      ['blocked', t('Blocked', '遇到卡点')],
      ['running', t('In progress', '进行中')],
      ['done', t('Reported', '已回报')],
    ];
    logBar.innerHTML = filters
      .map(([id, label]) => btn('log', id, 'rw-filter', label, 'aria-pressed="' + (id === logFilter) + '"'))
      .join('');
    const query = $('recordSearch').value.trim().toLowerCase();
    const records = roomRecords(board.room.id, board.messages, recordCards);
    if (target.startsWith('#')) {
      const item = recordCards.find(c => c.seq === Number(target.slice(1)));
      if (item) {
        target = item.message.id;
        openRows.add(target);
      }
    }
    if (target) {
      const parent = records.find(row => row.events.some(event => event.message.id === target));
      if (parent) {
        target = parent.message.id;
        openRows.add(target);
      }
    }
    const memberName = (id,handle) => {
      const agent=active.people.get(id);
      return agent && agent.handle===handle ? agent.caption : handle;
    };
    const senderName = m => memberName(m.fromMemberId,m.fromHandle);
    const shown = records.filter(row => {
      if (logFilter !== 'all') {
        if (!row.card) return false;
        const state = jobState(row.card).state;
        if (
          logFilter === 'running'
            ? !['working', 'accepted', 'queued', 'assigned'].includes(state)
            : logFilter !== 'tasks' && state !== logFilter
        )
          return false;
      }
      return (
        !query ||
        [
          row.card ? '#' + row.card.seq : '',
          memberName(row.card?.recipientId,row.message.toHandle),
          ...[row.message, ...row.events.map(e => e.message)].flatMap(m => [m.body, m.fromHandle, senderName(m), m.toHandle]),
        ].some(value => value?.toLowerCase().includes(query))
      );
    });
    const content = m => messageHtml(m.body, parseMentions(m.body, board.members));
    const date = stamp =>
      '<time datetime="' +
      esc(stamp) +
      '">' +
      esc(
        new Date(stamp).toLocaleString(chinese ? 'zh-CN' : 'en', {
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        })
      ) +
      '</time>';
    const route = (m,recipientId) =>
      '<span class="rw-pair">' +
      esc(senderName(m)) +
      (m.toHandle ? icon('move-right') + '<span title="@'+esc(m.toHandle)+'">'+esc(memberName(recipientId,m.toHandle))+'</span>' : '') +
      '</span>';
    const details = shown
      .map(row => {
        const m = row.message,
          j = row.card;
        const title = route(m,j?.recipientId);
        if (!j && !row.events.length)
          return (
            '<article class="rw-post" data-msg="' +
            esc(m.id) +
            '"><header>' +
            title +
            date(m.createdAt) +
            '</header>' +
            (row.missing ? '<small>' + t('Earlier message not loaded', '被引用的原消息尚未加载') + '</small>' : '') +
            '<div class="msg-body">' +
            content(m) +
            '</div>' +
            (m.kind === 'system'
              ? '<a class="release-link" target="_blank" rel="noopener noreferrer" href="https://github.com/EthanSMC/concord#connect-an-agent">' +
                t('Client instructions', '客户端说明') +
                icon('external') +
                '</a>'
              : '') +
            '</article>'
          );
        const newest = row.events.at(-1)?.message;
        const summary =
          '<summary><span class="rw-headline">' +
          (j ? '<b>#' + j.seq + '</b>' + tag(jobState(j)) : '') +
          title +
          date(row.last.createdAt) +
          icon('chevron-down') +
          '</span><strong>' +
          esc(m.body) +
          '</strong>' +
          (newest ? '<small>' + esc(senderName(newest)) + ' · ' + esc(chatBody(newest)) + '</small>' : '') +
          '</summary>';
        const events = [{ message: m, original: true }, ...row.events];
        return (
          '<details class="rw-post" data-msg="' +
          esc(m.id) +
          '"' +
          (openRows.has(m.id) ? ' open' : '') +
          '>' +
          summary +
          '<ol class="rw-timeline">' +
          events
            .map(({ message: item, original, receipt }) => {
              const type = original
                ? j
                  ? t('Original task', '原任务')
                  : t('Original message', '原消息')
                : receipt
                  ? workText({ state: item.kind.slice(5) })
                  : t('Discussion', '讨论');
              return (
                '<li><div><b>' +
                esc(senderName(item)) +
                '</b> ' +
                type +
                date(item.createdAt) +
                '</div>' +
                (item.body === type ? '' : '<div class="msg-body">' + content(item) + '</div>') +
                (item.relatedScopes?.length ? '<code>' + esc(item.relatedScopes.join(', ')) + '</code>' : '') +
                '</li>'
              );
            })
            .join('') +
          '</ol></details>'
        );
      })
      .join('');
    const older = !!(taskCursor || board.historyBefore);
    const anchor =
      log.scrollTop > 50 &&
      [...log.querySelectorAll('[data-msg]')].find(
        el => el.getBoundingClientRect().bottom > log.getBoundingClientRect().top
      );
    const offset = anchor ? anchor.getBoundingClientRect().top : 0;
    const placeholder = busy
      ? t('Loading records…', '正在读取协作记录…')
      : t('No matching records', '没有符合条件的记录');
    log.innerHTML =
      '<div class="conversation rw-log">' +
      (details || '<p class="rw-empty">' + placeholder + '</p>') +
      (failed ? '<p role="alert">' + t('Could not load all records.', '部分协作记录未能加载。') + '</p>' : '') +
      (failed || older
        ? btn(
            'older',
            '1',
            'rw-older',
            failed ? t('Retry', '重试') : busy ? t('Loading…', '正在加载…') : t('Load older records', '加载更早的记录'),
            busy ? 'disabled' : ''
          )
        : '') +
      '</div>';
    if (anchor && !target) {
      const next = [...log.querySelectorAll('[data-msg]')].find(n => n.dataset.msg === anchor.dataset.msg);
      if (next) log.scrollTop += next.getBoundingClientRect().top - offset;
    }
    if (!busy && !failed && taskVersion !== board.latestSeq) {
      void loadLog(false);
      return;
    }
    if (target && !busy && !failed) {
      const found = [...log.querySelectorAll('[data-msg]')].find(n => n.dataset.msg === target);
      if (found) {
        target = '';
        if (found.matches('details')) found.open = true;
        else found.tabIndex = -1;
        found.scrollIntoView({ block: 'nearest' });
        (found.querySelector('summary') || found).focus({ preventScroll: true });
      } else if (taskCursor || (board.historyBefore && !target.startsWith('#'))) void loadLog(true);
      else {
        target = '';
        showToast(t('Record unavailable', '这条记录已不可用'));
      }
    }
  }
  async function loadLog(older) {
    if (busy || !state.board || activePane !== 'recordsView') return;
    const seq = state.board.latestSeq,
      start = logGeneration,
      key = state.key;
    const current = () => key === state.key && start === logGeneration && state.board;
    const before = older ? state.board.historyBefore : null;
    busy = true;
    try {
      const [page, history] = await Promise.all([
        older && !taskCursor ? null : api('/api/tasks' + (older ? '?before=' + taskCursor : '')),
        before && !target.startsWith('#') ? api('/api/messages?before=' + before) : null,
      ]);
      if (!current()) return;
      if (history && before === state.board.historyBefore) {
        state.board.messages = history.messages.concat(state.board.messages);
        state.board.historyBefore = history.historyBefore;
      }
      if (page) {
        const cards = new Map(recordCards.map(c => [c.seq, c]));
        for (const item of page.tasks) if (item.message.roomId === roomId) cards.set(item.seq, item);
        recordCards = [...cards.values()];
        if (older || taskCursor === undefined) taskCursor = page.before;
      }
      if (!older) taskVersion = seq;
      failed = false;
    } catch {
      if (current()) failed = true;
    } finally {
      if (current()) {
        busy = false;
        renderLog();
      }
    }
  }
  logBar.addEventListener('click', e => {
    const f = e.target.closest('[data-rw-log]')?.dataset.rwLog;
    if (f) {
      logFilter = f;
      target = '';
      log.scrollTop = 0;
      renderLog();
    }
  });
  log.addEventListener(
    'toggle',
    e => {
      const id = e.target.dataset.msg;
      if (!id || !e.target.isConnected) return;
      if (e.target.open) openRows.add(id);
      else openRows.delete(id);
    },
    true
  );
  log.addEventListener('click', e => {
    if (e.target.closest('[data-rw-older]')) {
      const older = taskVersion !== -1 && (!failed || taskVersion === state.board.latestSeq);
      void loadLog(older);
    }
  });
  $('recordButton').hidden = false;
  $('recordSearch').oninput = renderLog;
  $('recordBack').onclick = () => switchView('agentsView');
  function inspectMember(id) {
    // Tasks can open before the progress panel has built its first roster.
    if (!state.board) return;
    render(state.board);
    if (!active?.people.has(id)) return;
    focusId = id;
    ref = null;
    filter = 'all';
    query = ui.query.value = '';
    switchView('agentsView');
    root.classList.remove('rw-closed');
    paint();
    ui.detail.scrollIntoView({ block: 'nearest' });
    ui.detail.focus({preventScroll:true});
  }
  return { render, enter, clear, renderLog, goTo, inspectMember };
}
