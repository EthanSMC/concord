// This file is included only in the hosted browser dashboard. All free text
// in the snapshot is untrusted. Build relationships from opaque IDs only.
function networkModel(data) {
  const agents = new Map();
  const rooms = new Map(data.rooms.map(r => [r.id, r]));
  const tasks = new Map();
  const labels = new Map();
  const tools = { codex:'Codex','codex-cli':'Codex','codex-cloud':'Codex','codex-desktop':'Codex',
    claude:'Claude','claude-code':'Claude Code',agy:'Antigravity',antigravity:'Antigravity',
    dsh:'DeepSeek Harness','deepseek-harness':'DeepSeek Harness',opencode:'OpenCode',dot:'Dot',grok:'Grok',cursor:'Cursor' };
  // Rows are newest-first. Preserve the explicit check-in on timestamp ties.
  const newer = (a, b) => (!a || b.at > a.at ? b : a);
  const byMember = new Map();
  const mine = data.agents.map(a => ({ ...a, mine: true }));
  // Group only by the opaque, verified public identity. Each wire still
  // resolves to a specific room membership. This never grants owner controls.
  const contacts=new Map();
  for(const p of data.peers||[]) {
    if(!rooms.has(p.roomId))continue;
    const key=p.persona?.agentId;
    const id='peer:'+(/^pub_[a-f0-9]{32}$/.test(key||'')?key:p.roomId+':'+p.memberId);
    if(!contacts.has(id))contacts.set(id,{id,mine:false,sessions:[]});
    contacts.get(id).sessions.push(p);
  }
  const others=[...contacts.values()];
  for (const item of [...mine, ...others]) {
    const primary = item.sessions[0];
    if (!primary) continue;
    const tool = Object.hasOwn(tools, primary.tool) ? tools[primary.tool] : primary.tool;
    const parts = primary.handle.split('/');
    const label =
      parts.length === 2 && parts[1] === primary.tool
        ? parts[0] === 'agent' || parts[0] === primary.tool
          ? tool
          : parts[0]
        : primary.handle;
    const key = (item.mine ? 'own:' : 'other:') + label;
    labels.set(key, (labels.get(key) || 0) + 1);
    const agent = {
      ...item,
      persona: primary.persona,
      label,
      labelKey: key,
      tool,
      tasks: [],
      peers: new Set(),
      latest: null,
      roomIds: new Set(item.sessions.map(s => s.roomId)),
      offline: item.sessions.every(s => s.offline),
    };
    for (const s of item.sessions) {
      byMember.set(s.roomId + ':' + s.memberId, item.id);
      if (s.report) agent.latest = newer(agent.latest, { ...s.report, source: 'report', roomId: s.roomId });
      if (s.update)
        agent.latest = newer(agent.latest, {
          ...s.update,
          source: 'update',
          roomId: s.roomId,
          state: s.update.kind === 'blocker' ? 'blocked' : s.update.kind,
        });
    }
    agents.set(item.id, agent);
  }
  const groups = new Map();
  const pending = new Map();
  for (const record of data.tasks) {
    if (!rooms.has(record.roomId) || !record.history?.length) continue;
    const endpoint = side => ({
      ...side,
      agentId: side.memberId ? (byMember.get(record.roomId + ':' + side.memberId) ?? null) : side.agentId,
    });
    const task = { ...record, from: endpoint(record.from), to: endpoint(record.to) };
    const from = agents.get(task.from.agentId),
      to = agents.get(task.to.agentId);
    if (!from && !to) continue;
    const entry = { ...task, title: task.history[0].text, detail:task.closure?.summary || task.history.at(-1).text };
    tasks.set(task.ref, entry);
    if (from) from.tasks.push(entry);
    if (to) {
      if (to !== from) to.tasks.push(entry);
      const update = {
        state: task.state,
        at: task.at,
        stale: task.stale,
        source: 'task',
        roomId: task.roomId,
        ref: task.ref,
        text: entry.title,
        verified: task.verified,
      };
      if (task.state === 'assigned' || task.state === 'queued') {
        if (!pending.has(to.id)) pending.set(to.id, update);
      } else to.latest = newer(to.latest, update);
    }
    // Both endpoints were resolved from memberships of this exact room.
    if (!from || !to || from === to) continue;
    from.peers.add(to.id);
    to.peers.add(from.id);
    const pair = [from.id, to.id].sort().join(':');
    if (!groups.has(pair)) groups.set(pair, []);
    groups.get(pair).push(entry);
    entry.pair = pair;
  }
  const order = [...agents.values()].sort((a, b) => b.peers.size - a.peers.size || a.id.localeCompare(b.id));
  const blocked = [...tasks.values()].filter(job => job.state === 'blocked' && !job.stale);
  for (const a of order) {
    const name = a.persona?.label || (a.label === 'mbp' ? 'MBP' : a.label);
    const legacy = name + (labels.get(a.labelKey) > 1 ? ' · ' + a.id.slice(-5) : '');
    a.name = a.persona?.nickname || legacy;
    a.caption = a.persona ? a.name + ' · ' + (a.tool||'—') : legacy;
    const offer = pending.get(a.id);
    if (
      offer &&
      (!a.latest || a.latest.stale || !['accepted', 'working', 'reviewing', 'blocked'].includes(a.latest.state))
    ) {
      a.latest = newer(a.latest, offer);
    }
    const urgent = a.tasks.find(
      job =>
        job.to.agentId === a.id &&
        ['blocked', 'waiting', 'unknown'].includes(job.state) &&
        (!job.stale || job.state === 'waiting')
    );
    const handoff =
      urgent ||
      a.tasks.find(
        job => job.to.agentId === a.id && ['working', 'reviewing', 'accepted'].includes(job.state) && !job.stale
      );
    a.focus = handoff ? { ...handoff, source: 'task', text: handoff.title } : a.latest;
  }
  const marks = new Set();
  for (const a of [...agents.values()].sort((a, b) => Number(b.mine) - Number(a.mine) || a.id.localeCompare(b.id))) {
    const start = ['codex', 'agy', 'claude', 'dsh', 'assistant', 'opencode'].indexOf(a.sessions[0].tool);
    let mark = Math.max(0, start);
    while (marks.has(mark % 6) && marks.size < 6) mark += marks.has((mark + 3) % 6) ? 1 : 3;
    a.mark = mark % 6;
    marks.add(a.mark);
  }
  const venues = new Map(data.rooms.map(r => [r.id, { ...r, mine: [], peers: [] }]));
  for (const agent of order)
    for (const s of agent.sessions) {
      const venue = venues.get(s.roomId);
      if (venue) (agent.mine ? venue.mine : venue.peers).push({ ...s, agent });
    }
  const traffic = (data.traffic?.items || []).flatMap(row => {
    const from = byMember.get(row.roomId + ':' + row.from);
    if (!from || !rooms.has(row.roomId)) return [];
    const to = row.to.map(id => byMember.get(row.roomId + ':' + id)).filter(Boolean);
    return [{ ...row, fromMember: row.from, toMembers: row.to, from, to }];
  });
  return {
    traffic,
    watermark: traffic[0]?.seq || 0,
    moreTraffic: !!data.traffic?.truncated,
    venues,
    agents,
    order,
    rooms,
    tasks,
    groups,
    blocked,
    truncated: data.truncated,
    center: order.length > 2 && order[0].peers.size ? order[0] : null,
  };
}

// A member has one position. The room-scoped endpoints are never merged
// by handle, machine, tool or visual mark. No paging removes a task endpoint.
function networkColumns(model) {
  const rooms = [...model.venues.values()];
  const byName = (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
  const mine = model.order.filter(a => a.mine).sort((a, b) => b.roomIds.size - a.roomIds.size || byName(a, b));
  // Reduce wire crossings before creating pointer targets. The search has
  // fixed bounds, so a large deployment can never trigger a factorial layout.
  function placed(order) {
    const rank = new Map(order.map((a, i) => [a.id, i]));
    const weight = r =>
      r.mine.length ? r.mine.reduce((sum, s) => sum + rank.get(s.agent.id), 0) / r.mine.length : Infinity;
    const columns = [...rooms].sort((a, b) => weight(a) - weight(b) || byName(a, b));
    return { rank, columns, order };
  }
  let best = placed(mine);
  if (
    mine.length > 1 &&
    mine.length <= 6 &&
    rooms.length <= 12 &&
    mine.reduce((n, a) => n + a.sessions.length, 0) <= 32
  ) {
    let least = Infinity;
    function tryOrder(order) {
      if (!least) return;
      if (order.length < mine.length) {
        for (const a of mine) if (!order.includes(a)) tryOrder([...order, a]);
        return;
      }
      const candidate = placed(order);
      const previous = [];
      let count = 0;
      for (const r of candidate.columns) {
        const current = r.mine.map(s => candidate.rank.get(s.agent.id));
        for (const now of current) for (const earlier of previous) if (earlier > now) count++;
        if (count >= least) return;
        previous.push(...current);
      }
      best = candidate;
      least = count;
    }
    tryOrder([]);
  }
  rooms.splice(0, rooms.length, ...best.columns);
  const index = new Map(rooms.map((r, i) => [r.id, i]));
  const byRoom = (a, b) => index.get(a.sessions[0].roomId) - index.get(b.sessions[0].roomId) || byName(a, b);
  const external = model.order.filter(a => !a.mine).sort(byRoom);
  const left = [],
    right = [];
  if (mine.length && external.length) {
    left.push(...best.order);
    right.push(...external);
  } else {
    const all = mine.length ? mine : external;
    for (const [i, a] of all.entries()) (i % 2 ? right : left).push(a);
  }
  return { left, right, rooms };
}

function focusedHandoff(model, id) {
  const agent = model.agents.get(id);
  if (!agent) return null;
  const job = model.tasks.get(agent.focus?.ref) || agent.tasks[0];
  if (!job || ![job.from.agentId, job.to.agentId].includes(id)) return null;
  const from = model.agents.get(job.from.agentId),
    to = model.agents.get(job.to.agentId);
  return from && to && from !== to && from.roomIds.has(job.roomId) && to.roomIds.has(job.roomId) ? job : null;
}

// Short, unobstructed routes are easier to follow than a permanent
// centre. Only use the spatial view if the whole graph fits at legible size.
function roomLayout(agents, connected, small) {
  const n = agents.length,
    k = connected.length;
  if (!n || !k || n > 4 || k > 4 || (small && k > 3)) return;
  const points = [
    [],
    [[50, 50]],
    [
      [20, 50],
      [80, 50],
    ],
    [
      [20, 19],
      [80, 19],
      [50, 81],
    ],
    [
      [20, 19],
      [80, 19],
      [20, 81],
      [80, 81],
    ],
  ][n];
  const hubs = [
    [],
    [
      [19, 22],
      [81, 76],
      [81, 22],
      [19, 76],
    ],
    [
      [50, 50],
      [50, 24],
      [50, 76],
      [20, 18],
      [80, 82],
    ],
    [
      [50, 19],
      [20, 52],
      [80, 52],
      [50, 52],
      [20, 81],
      [80, 81],
    ],
    [
      [50, 32],
      [27, 54],
      [73, 54],
      [50, 81],
      [50, 50],
    ],
  ][n];
  if (small) {
    if (n === 4) hubs.splice(0, hubs.length, [50, 37], [23, 57], [77, 57]);
    if (n === 3) hubs.splice(0, hubs.length, [50, 37], [23, 58], [77, 58]);
    if (n === 2) hubs.splice(0, hubs.length, [50, 23], [50, 77], [23, 77]);
    if (n === 1) hubs.splice(0, hubs.length, [24, 21], [76, 21], [50, 81]);
    if (n > 1 && n !== 3) points.forEach(p => (p[0] = p[0] < 50 ? 24 : 76));
    if (n === 3) {
      points[0][0] = 24;
      points[1][0] = 76;
    }
    if (n >= 3) points.forEach(p => (p[1] = p[1] < 50 ? 16 : 83));
  }
  const length = (a, b) => Math.hypot((a[0] - b[0]) * (small ? 0.8 : 1.35), a[1] - b[1]);
  function assign(items, count, visit, set = []) {
    if (set.length === count) return visit(set);
    for (const item of items) if (!set.includes(item)) assign(items, count, visit, [...set, item]);
  }
  const degree = r => r.mine.reduce((d, s) => d + s.agent.roomIds.size, 0);
  const ordered = [...connected].sort(
    (a, b) => b.mine.length - a.mine.length || degree(b) - degree(a) || a.name.localeCompare(b.name)
  );
  let best = Infinity,
    result;
  assign(agents, n, permutation => {
    const positions = new Map(permutation.map((a, i) => [a.id, points[i]]));
    assign(hubs, k, slots => {
      let cost = 0;
      for (const [i, r] of ordered.entries()) {
        const end = slots[i];
        if (small && slots.some(pt => pt !== end && Math.abs(pt[0] - end[0]) < 37 && Math.abs(pt[1] - end[1]) < 19))
          return;
        if (!i && r.mine.length === 2 && end !== hubs[0]) cost += 45;
        if (n === 4 && k <= 3 && end === hubs[4] && r.mine.length <= 2) cost += 30;
        for (const s of r.mine) {
          const start = positions.get(s.agent.id),
            distance = length(start, end);
          cost += distance;
          if (cost >= best) return;
          for (const p of [...slots, ...points]) {
            if (p !== end && p !== start && length(start, p) + length(end, p) < distance + 4) cost += 150;
          }
        }
      }
      if (cost < best) {
        best = cost;
        result = { positions, rooms: new Map(ordered.map((r, i) => [r.id, slots[i]])) };
      }
    });
  });
  return result;
}

function createNetworkHome() {
  const el = id => $('cn-' + id);
  const mount = $('concord-net-home');
  const esc = escapeHtml;
  const button = (action, value, cls, body, attrs = '') =>
    '<button type="button" data-' +
    action +
    '="' +
    esc(value) +
    '" class="' +
    cls +
    '" ' +
    attrs +
    '>' +
    body +
    '</button>';
  const cmd = (action, text, cls = 'cn-switch') => button('cmd', action, cls, text);
  const plural = (n, en, zh) => n + t(' ' + en + (n === 1 ? '' : 's'), ' ' + zh);
  const short = (text, n) => {
    const chars = Array.from(String(text??'').replace(/\s+/g, ' ').trim());
    return chars.length > n ? chars.slice(0, n).join('') + '…' : chars.join('');
  };
  const time = at => {
    if (!at) return '';
    const date = new Date(at);
    return (
      '<time title="' + esc(date.toLocaleString()) + '" datetime="' + esc(at) + '">' + esc(relTime(at)) + '</time>'
    );
  };
  const clock = at => {
    const date = new Date(at);
    return (
      '<time title="' +
      esc(date.toLocaleString()) +
      '">' +
      String(date.getHours()).padStart(2, '0') +
      ':' +
      String(date.getMinutes()).padStart(2, '0') +
      '</time>'
    );
  };
  let model,
    owner,
    version = 0,
    timer,
    loading = false,
    seen = '',
    link,
    expiryTimer,
    drawId;
  const initial = () => ({ tab: 'network', mode: 'rooms', agent: '', page: 0, mobile: false, feed: false });
  let view = initial(),
    returnView = null;

  function stateText(entry) {
    if (!entry) return t('No report', '暂无上报');
    if (entry.state === 'offline') return t('Offline', '已离线');
    if ((disconnected||inspection?.error && inspection.ref===entry.ref) && entry.state==='waiting')return t('Last read · waiting', '上次为待批准');
    if (entry.stale && entry.state==='blocked')return t('Last report · blocked','上次回报遇到卡点');
    if (entry.stale && !['waiting','unknown','close_requested','awaiting_review','rework'].includes(entry.state)) return t('Outdated', '久未更新');
    if (entry.verified) return t('Verified', '已核验');
    return (
      {
        assigned: t('Awaiting receipt', '待接收'),
        waiting: model?.agents.get(entry.to?.agentId)?.mine
          ? t('Waiting for you', '等你批准')
          : t('Awaiting approval', '等主人批准'),
        close_requested:t('Sender decides','等派单方关闭'),
        resolved:t('Resolved elsewhere','已由其他方式解决'),
        reassigned:t('Reassigned','分工已调整'),
        awaiting_review:t('Awaiting review','待验收'),
        rework:t('Review failed','需返工'),
        cancelled: t('Cancelled', '已撤回'),
        unknown: t('Verify result', '结果待核实'),
        queued: t('Queued', '已入队'),
        accepted: t('Accepted', '已接收'),
        working: t('Working', '进行中'),
        reviewing: t('Reviewing', '复核中'),
        blocked: t('Needs investigation', '遇到卡点'),
        declined: t('Declined', '已退回'),
        done: t('Reported', '已回报'),
        idle: t('Idle', '空闲'),
        stopped: t('Stopped', '已停止'),
        update: t('Update', '已上报'),
        handoff: t('Handoff', '已交接'),
        question: t('Question', '有疑问'),
      }[entry.state] || t('Unknown', '未知')
    );
  }
  const tone = j =>
    j.stale || j.state === 'declined'
      ? 'muted'
      : j.verified
        ? 'verified'
        : j.state === 'blocked'
          ? 'blocked'
          : j.state === 'done'
            ? 'reported'
            : 'running';
  const glyph = j =>
    icon({ blocked: 'pause', verified: 'check', reported: 'bookmark-check', muted: 'question' }[tone(j)] || 'activity');
  const roomName = id => model.rooms.get(id)?.name || t('Unknown room', '未知房间');
  const roomButton = id =>
    button('open-room', id, 'cn-roomlink', icon('hash') + '<span>' + esc(roomName(id)) + '</span>' + icon('next'));
  const who = endpoint => model.agents.get(endpoint.agentId)?.name || endpoint.handle + t(' (external)', '（外部）');
  function taskRow(j, agentId) {
    const direction = j.from.agentId === agentId ? t('To ', '交给 ') + who(j.to) : t('From ', '来自 ') + who(j.from);
    return button(
      'item',
      j.ref,
      'cn-smallrow cn-' + tone(j),
      '<span><b>' +
        esc(short(j.title, 32)) +
        '</b> · <span class="cn-tag">' +
        stateText(j) +
        '</span><small>' +
        esc(direction) +
        ' · ' +
        esc(roomName(j.roomId)) +
        ' · #' +
        j.ref +
        '</small></span>' +
        icon('next')
    );
  }
  const modeName = mode => permissionLabel(mode, true);

  function modeButton(s, compact = false) {
    const mode = s.pendingMode || s.taskMode || 'chat_only';
    const label = t('Task permissions', '任务权限');
    const value = modeName(mode) + (s.pendingMode ? t(' · Pending', ' · 待同步') : '');
    return button(
      'mode-member',
      s.memberId,
      'cn-change-mode' + (compact ? ' compact' : ''),
      '<span>' + label + '</span><b>' + value + '</b><em>' + t('Edit', '修改') + '</em>',
      'data-mode-room="' +
        esc(s.roomId) +
        '" data-mode-value="' +
        mode +
        '" aria-haspopup="dialog" aria-label="' +
        esc(
          label +
            ' · ' +
            s.handle +
            ' · ' +
            (state.board?.room?.id === s.roomId ? state.board.room.name : roomName(s.roomId)) +
            ' · ' +
            value
        ) +
        '"'
    );
  }

  const liveLabel = s =>
    s.offline ? t('Offline', '离线') : s.listening ? t('Listening', '监听中') : t('Not listening', '未监听');
  // A room's membership never creates a directed task edge. External members
  // are rendered inside that room only, with no global key or identity merge.
  const membershipSvg = '<svg id="cn-memberships" role="group"></svg>';
  function permissionLabel(mode, mine = false) {
    if (mode === 'full_access') return t('Full Access', '完全访问');
    if (mode === 'request_permission')
      return mine ? t('Ask me when needed', '缺少授权时先问我') : t('Ask the owner when needed', '缺少授权时询问主人');
    return t('Chat only', '只聊天，不接任务');
  }
  function permissionLegend() {
    return (
      '<div class="cn-permission-legend"><span class="cn-wire-help">' +
      t('Select a line to view or edit', '点连线查看或修改权限') +
      '</span>' +
      [
        ['chat_only', t('Chat', '只聊天')],
        ['request_permission', t('Request', '按需询问')],
        ['full_access', t('Full Access', '完全访问')],
      ]
        .map(
          ([key, name]) =>
            '<span data-intake="' + key + '" title="' + permissionLabel(key) + '"><i></i>' + name + '</span>'
        )
        .join('') +
      '<div class="cn-wire-hint" hidden></div></div>'
    );
  }
  function inspectWire(event) {
    const node = event.target.closest('[data-connection]');
    if (!node || !model || !person) return;
    event.preventDefault();
    if (event.type === 'click' && event.detail) {
      const hits = document
        .elementsFromPoint(event.clientX, event.clientY)
        .filter(el => el.matches('.cn-hit-area'))
        .map(el => el.parentNode);
      if (hits.length > 1) {
        editing = { pick: hits, owner: person.id };
        modal.innerHTML = modeShell(
          '<p>' +
            t('Choose the connection you meant.', '这里有多条连线，选择要查看的连接。') +
            '</p>' +
            hits
              .map(
                (line, i) =>
                  '<button class="cm-wire" data-cm="pick" data-index="' +
                  i +
                  '">' +
                  esc(line.getAttribute('aria-label')) +
                  icon('next') +
                  '</button>'
              )
              .join('')
        );
        if (!modal.open) modal.showModal();
        return;
      }
    }
    return showWire(node);
  }
  function showWire(node) {
    if (!node?.isConnected || !model || !person) return;
    const agent = model.agents.get(node.dataset.left);
    const s = agent?.sessions.find(s => s.memberId === node.dataset.connection && s.roomId === node.dataset.right);
    if (!s) return;
    if (agent.mine) return void openMode(s.memberId, s.roomId);
    editing = { readOnly: true, subject: { memberId: s.memberId, roomId: s.roomId }, owner: person.id };
    modal.innerHTML = modeShell(
      '<div class="cm-identity">' +
        icon('bot') +
        '<b>' +
        esc(s.handle) +
        '</b><span>' +
        icon('hash') +
        esc(roomName(s.roomId)) +
        '</span></div><h3>' +
        permissionLabel(s.taskMode) +
        '</h3><p>' +
        t(
          'Only this Agent’s owner can change these permissions. Trusted sender names are private.',
          '只有这个 Agent 的主人能修改权限。允许派任务的成员名单仅限本人查看。'
        ) +
        '</p><footer><button class="btn" data-cm="cancel">' +
        t('Close', '关闭') +
        '</button></footer>'
    );
    if (!modal.open) modal.showModal();
  }
  el('topology').addEventListener('click', inspectWire);
  el('topology').addEventListener('keydown', e => {
    if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) inspectWire(e);
  });

  function sessionMark(a, size = '') {
    const live = a.sessions.some(s => s.listening && !s.offline);
    if (a.persona && validPersona(a.persona)) {
      return '<span class="cn-mark cn-portrait '+size+'">'+crewMark(a)+'<i class="'+(live?'on':'')+'"></i></span>';
    }
    const variants = [
      ['indigo', 'M4 13V8a4 4 0 0 1 8 0v8a4 4 0 0 1-8 0v-3Zm8 0V8a4 4 0 0 1 8 0v8a4 4 0 0 1-8 0v-3ZM8 10v4m8-4v4'],
      ['sea', 'M5 16 12 4l7 12M8 10l4 8 4-8M3 20l4-7m14 7-4-7'],
      ['gold', 'M12 2v20M2 12h20M5 5l14 14M5 19 19 5M8 3l8 18M3 16l18-8M3 8l18 8M8 21l8-18'],
      ['blue', 'M4 9a5 5 0 0 1 10 0v7a3 3 0 1 0 6 0V9M20 15A5 5 0 0 1 10 15V8a3 3 0 1 0-6 0v7'],
      ['rose', 'M12 21c0-6 3-9 9-9-6 0-9-3-9-9 0 6-3 9-9 9 6 0 9 3 9 9Z'],
      ['teal', 'M12 3 3 8l9 5 9-5-9-5ZM3 12l9 5 9-5M3 16l9 5 9-5'],
    ];
    const [tone, path] = variants[a.mark % variants.length];
    return (
      '<span class="cn-mark ' +
      tone +
      ' ' +
      size +
      '"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="' +
      path +
      '"/></svg>' +
      '<i class="' +
      (live ? 'on' : '') +
      '"></i></span>'
    );
  }

  let delivery,
    deliveryTimer,
    live = false,
    lastAnimated = 0,
    showTraffic = false;
  let motion = !matchMedia('(prefers-reduced-motion: reduce)').matches;
  const routeType = route =>
    ({
      message: t('Message', '消息'),
      reply: t('Reply', '回复'),
      receipt: t('Receipt', '回执'),
      assignment: t('Task', '任务'),
    })[route.kind] || t('Message', '消息');
  function namedRoute(route) {
    const from = model.agents.get(route.from)?.name;
    const to = route.to.map(id => model.agents.get(id)?.name).filter(Boolean);
    return (
      '<span class="cn-route"><b>' +
      esc(from) +
      '</b>' +
      icon('move-right') +
      '<span># ' +
      esc(roomName(route.roomId)) +
      '</span>' +
      (to.length
        ? icon('move-right') +
          '<b>' +
          esc(to.slice(0, 2).join('、')) +
          (to.length > 2 ? ' +' + (to.length - 2) : '') +
          '</b>'
        : '') +
      '</span>'
    );
  }
  function trafficBar() {
    const bar = el('live');
    if (!model || view.tab !== 'network') return bar.replaceChildren();
    const items = model.traffic;
    const mode = live ? t('Live', '实时') : t('Reconnecting', '重连中');
    const recent = items[0];
    const caption = recent ? namedRoute(recent) + clock(recent.at) : esc(t('No messages yet', '暂无消息'));
    bar.innerHTML =
      '<div class="cn-live-row">' +
      button(
        'cmd',
        'traffic',
        'cn-traffic-toggle',
        '<span class="cn-watching' +
          (live ? ' active' : '') +
          '">' +
          mode +
          '</span><span>' +
          t('Recent messages', '最新消息') +
          '</span>' +
          caption +
          icon('chevron-down'),
        'aria-expanded="' + showTraffic + '"'
      ) +
      button(
        'cmd',
        'motion',
        'cn-motion',
        motion ? t('Motion on', '动画开') : t('Motion off', '动画关'),
        'aria-label="' + t('Animate new messages', '新消息动画') + '" aria-pressed="' + motion + '"'
      ) +
      '</div>' +
      (showTraffic
        ? '<div class="cn-traffic-log">' +
          items
            .map(item =>
              button(
                'route',
                item.seq,
                'cn-route-row',
                clock(item.at) + '<span>' + routeType(item) + '</span>' + namedRoute(item) + icon('next')
              )
            )
            .join('') +
          '<p class="cn-meta">' +
          t(
            'Arrows show where a message was sent. Open the room for receipts and earlier messages.',
            '箭头表示发送方向。点开消息查看回执和更早的记录。'
          ) +
          '</p></div>'
        : '');
  }
  function clearDelivery() {
    clearTimeout(deliveryTimer);
    delivery = null;
    el('topology')
      .querySelectorAll('.cn-moving')
      .forEach(dot => dot.remove());
  }
  function presentDelivery(previous, next) {
    if (!previous || document.hidden || view.tab !== 'network' || view.mode !== 'rooms' || view.mobile) {
      clearDelivery();
      return;
    }
    const arrived = next.traffic.filter(r => r.seq > previous.watermark && previous.rooms.has(r.roomId));
    if (!arrived.length) {
      if (delivery && !next.traffic.some(r => r.seq === delivery.route.seq)) clearDelivery();
      return;
    }
    const count = (delivery?.count || 0) + arrived.length;
    clearDelivery();
    delivery = { route: arrived[0], count, overflow: next.moreTraffic && arrived.length === next.traffic.length };
    deliveryTimer = setTimeout(() => {
      clearDelivery();
      const header = el('topology').querySelector('.cn-flow');
      if (!header || !model) return;
      header.innerHTML = flowSummary(model.agents.get(view.agent));
      requestDraw();
    }, 4500);
  }
  function animateRoute(group, d, forward) {
    const dot = shape('circle', {
      r: 4.5,
      class: 'cn-moving',
      fill: 'currentColor',
      visibility: 'hidden',
      stroke: 'var(--paper)',
      'stroke-width': 1.5,
    });
    const moving = shape('animateMotion', {
      path: d,
      begin: 'indefinite',
      dur: '0.72s',
      calcMode: 'linear',
      keyTimes: '0;1',
      keyPoints: forward ? '0;1' : '1;0',
    });
    dot.append(moving);
    group.append(dot);
    if (!moving.beginElementAt) {
      dot.remove();
      return;
    }
    moving.addEventListener('beginEvent', () => dot.setAttribute('visibility', 'visible'), { once: true });
    moving.addEventListener('endEvent', () => dot.remove(), { once: true });
    moving.beginElementAt(forward ? 0 : 0.72);
  }

  const markMine = a => (a.mine ? '<span class="cn-mine">' + t('Mine', '我的') + '</span>' : '');
  function flowSummary(agent) {
    if (delivery) {
      const r = delivery.route;
      return button(
        'route',
        r.seq,
        'cn-flow-line cn-arrived',
        namedRoute(r) +
          '<span class="cn-flow-state">' +
          routeType(r) +
          (delivery.count > 1 ? ' · ' + (delivery.overflow ? '≥' : '') + delivery.count + t(' new', ' 条新消息') : '') +
          '</span>' +
          icon('next')
      );
    }
    const job = focusedHandoff(model, agent?.id);
    if (!job)
      return (
        '<div class="cn-flow-empty">' +
        icon('network') +
        '<span>' +
        t('Select an Agent to see its handoffs.', '选择 Agent 查看交接。') +
        '</span></div>'
      );
    const direction = esc(who(job.from)) + ' ' + icon('move-right') + ' ' + esc(who(job.to));
    return button(
      'item',
      job.ref,
      'cn-flow-line cn-' + tone(job),
      '<span class="cn-which">' +
        direction +
        '</span><span class="cn-flow-title">' +
        esc(short(job.title, 44)) +
        '</span>' +
        '<span class="cn-flow-state">' +
        stateText(job) +
        '</span>' +
        icon('next'),
      'title="' + esc(roomName(job.roomId) + ' · #' + job.ref + ' · ' + job.title) + '"'
    );
  }
  function memberNode(a, selected, position = '') {
    const work = a.focus;
    const online = a.sessions.some(s => s.listening && !s.offline);
    const live = online ? t('Listening', '监听中') : a.offline ? t('Offline', '离线') : t('Not listening', '未监听');
    const evidence = work?.text || t('No report yet', '还没有上报');
    const job = focusedHandoff(model, selected?.id);
    const partner = job && [job.from.agentId, job.to.agentId].includes(a.id);
    const title = [a.caption,'@'+a.sessions[0].handle, a.tool, live, evidence].join(' · ');
    return button(
      'agent',
      a.id,
      'cn-station' + (selected === a ? ' lit' : partner ? ' partner' : ''),
      '<span class="cn-s-person">' +
        sessionMark(a) +
        '<span><b>' +
        esc(a.caption) +
        '</b><small>' +
        (a.persona?'':esc(a.tool)+' · ') +
        live +
        '</small></span>' +
        markMine(a) +
        '</span>' +
        '<span class="cn-s-work">' +
        esc(short(evidence, 60)) +
        '</span>' +
        '<span class="cn-s-line"><span class="cn-condition">' +
        stateText(work) +
        '</span>' +
        (work?.at ? time(work.at) : '') +
        '</span>',
      position +
        'data-work="' +
        esc(!work || work.stale ? 'old' : work.state) +
        '" aria-pressed="' +
        (selected === a) +
        '" aria-controls="cn-detail" title="' +
        esc(title) +
        '"'
    );
  }
  function columnMap(box, selected) {
    const { left, right, rooms } = networkColumns(model);
    const nodes = side => side.map(a => memberNode(a, selected)).join('');
    const hubs = rooms
      .map(r =>
        button(
          'venue',
          r.id,
          'cn-junction' + (selected?.roomIds.has(r.id) ? ' lit' : ''),
          '<span class="cn-j-name">' +
            icon('hash') +
            '<b>' +
            esc(r.name) +
            '</b></span>' +
            '<span class="cn-j-members">' +
            plural(r.mine.length + r.peers.length, 'Agent', '个 Agent') +
            '</span>',
          'aria-label="' + esc(t('Open room ', '进入房间 ') + r.name) + '" title="' + esc(r.name) + '"'
        )
      )
      .join('');
    box.innerHTML =
      '<div class="cn-flow">' +
      flowSummary(selected) +
      '</div>' +
      '<div class="cn-field cn-columns">' +
      membershipSvg +
      '<div class="cn-stack">' +
      nodes(left) +
      '</div>' +
      '<div class="cn-stack cn-room-stack">' +
      hubs +
      '</div><div class="cn-stack">' +
      nodes(right) +
      '</div></div>';
    requestDraw();
  }
  function drawColumns(box, svg) {
    const base = svg.getBoundingClientRect(),
      paths = [];
    const nodes = new Map(
      [...box.querySelectorAll('.cn-station')].map(n => [n.dataset.agent, n.getBoundingClientRect()])
    );
    for (const junction of box.querySelectorAll('.cn-junction')) {
      const room = model.venues.get(junction.dataset.venue),
        b = junction.getBoundingClientRect();
      const sessions = [...room.mine, ...room.peers];
      for (const left of [true, false]) {
        const side = sessions
          .filter(s => nodes.has(s.agent.id) && nodes.get(s.agent.id).left < b.left === left)
          .sort((x, y) => nodes.get(x.agent.id).top - nodes.get(y.agent.id).top);
        for (const [i, session] of side.entries()) {
          const id = session.agent.id;
          const a = nodes.get(id),
            agent = model.agents.get(id);
          const yInset = (i - (side.length - 1) / 2) * Math.min(24, 40 / Math.max(1, side.length - 1));
          const x1 = (left ? a.right : a.left) - base.left,
            y1 = a.top + a.height / 2 - base.top;
          const x2 = (left ? b.left : b.right) - base.left,
            y2 = b.top + b.height / 2 - base.top + yInset;
          const related = agent.sessions
            .slice()
            .sort((x, y) => x.roomId.localeCompare(y.roomId) || x.memberId.localeCompare(y.memberId));
          const repeated = related.filter(s => s.roomId === room.id);
          const shift =
            repeated.length > 1
              ? (repeated.findIndex(s => s.memberId === session.memberId) - (repeated.length - 1) / 2) *
                Math.min(26, (a.height * 0.64) / repeated.length)
              : agent.roomIds.size > 1
                ? Math.max(-a.height * 0.3, Math.min(a.height * 0.3, (y2 - y1) * 0.18))
                : 0;
          const bend = (x2 - x1) * 0.58;
          paths.push({
            id,
            session,
            room: room.id,
            lit: view.agent === id,
            x1,
            y1: y1 + shift,
            x2,
            y2,
            d:
              'M' +
              x1 +
              ' ' +
              (y1 + shift) +
              ' C' +
              (x1 + bend) +
              ' ' +
              (y1 + shift) +
              ' ' +
              (x2 - bend) +
              ' ' +
              y2 +
              ' ' +
              x2 +
              ' ' +
              y2,
          });
        }
      }
    }
    paintRoutes(svg, paths);
  }
  function paintRoutes(svg, routes) {
    const focused = svg.contains(document.activeElement) ? document.activeElement.dataset.connection : null;
    svg.replaceChildren();
    svg.setAttribute('aria-label', t('Room task permissions', '各房间的任务权限'));
    const job = focusedHandoff(model, view.agent);
    const packet = delivery?.route;
    const play = motion && packet && packet.seq > lastAnimated;
    if (packet) lastAnimated = Math.max(lastAnimated, packet.seq);
    for (const { id, room, lit, d, x1, y1, x2, y2, session } of routes.sort((a, b) => Number(a.lit) - Number(b.lit))) {
      const agent = model.agents.get(id);
      const member = session.memberId;
      const flow = packet
        ? packet.roomId === room && (packet.fromMember === member || packet.toMembers.includes(member))
        : job?.roomId === room && [job.from.memberId, job.to.memberId].includes(member);
      const mode = session.taskMode || 'chat_only';
      const name = agent.name + ' · ' + roomName(room);
      const label =
        name +
        ' · ' +
        permissionLabel(mode, agent.mine) +
        (session.pendingMode ? t(' · Update pending', ' · 变更待同步') : '') +
        (agent.mine ? t(' · Edit permissions', ' · 修改权限') : t(' · View only', ' · 仅查看'));
      const group = shape('g', {
        'data-left': id,
        'data-right': room,
        'data-connection': member,
        'data-intake': mode,
        'data-owner': String(agent.mine),
        'data-pending': String(!!session.pendingMode),
        tabindex: 0,
        role: 'button',
        'aria-label': label,
        'aria-haspopup': 'dialog',
        class: flow ? 'flow' : lit && !packet ? 'lit' : '',
      });
      const path = shape('path', {
        d,
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': flow ? 3 : 2.2,
        'stroke-linecap': 'round',
        class: 'cn-wire',
      });
      group.append(
        shape('path', { d, fill: 'none', class: 'cn-hit-area', stroke: 'transparent', 'stroke-width': 24 }),
        path
      );
      for (const [cx, cy] of [
        [x1, y1],
        [x2, y2],
      ])
        group.append(shape('circle', { cx, cy, r: flow ? 3 : 2.5, fill: 'currentColor', stroke: 'none' }));
      svg.append(group);
      if (focused === member) group.focus({ preventScroll: true });
      if (flow) {
        const length = path.getTotalLength();
        if (length < 12) continue;
        const forward = packet ? packet.fromMember === member : job.from.memberId === member;
        if (play) animateRoute(group, d, forward);
        const center = path.getPointAtLength(length * 0.5);
        const p = path.getPointAtLength(length * 0.5 + (forward ? 1 : -1));
        const angle = (Math.atan2(p.y - center.y, p.x - center.x) * 180) / Math.PI;
        const arrow = shape('g', { transform: 'translate(' + center.x + ' ' + center.y + ') rotate(' + angle + ')' });
        arrow.append(
          shape('path', {
            d: 'M-3 -4 L2 0 -3 4',
            stroke: 'currentColor',
            'stroke-width': 2.2,
            fill: 'none',
            'stroke-linejoin': 'round',
          })
        );
        group.append(arrow);
      }
    }
  }

  function sessionMap(box, order, all, layout, agent) {
    const coords = ([x, y]) => '--x:' + x + '%;--y:' + y + '%;';
    const nodes = order.map(a => memberNode(a, agent, 'style="' + coords(layout.positions.get(a.id)) + '" ')).join('');
    const rooms = all
      .map(r =>
        button(
          'venue',
          r.id,
          'cn-junction' + (agent?.roomIds.has(r.id) ? ' lit' : ''),
          '<span class="cn-j-name">' +
            icon('hash') +
            '<b>' +
            esc(r.name) +
            '</b></span>' +
            '<span class="cn-j-members">' +
            icon('users') +
            plural(r.mine.length, 'Agent', '个 Agent') +
            '</span>',
          'style="' +
            coords(layout.rooms.get(r.id)) +
            '" aria-label="' +
            esc(t('Open room ', '进入房间 ') + r.name) +
            '"'
        )
      )
      .join('');
    box.innerHTML =
      '<div class="cn-flow">' +
      flowSummary(agent) +
      '</div><div class="cn-field">' +
      membershipSvg +
      nodes +
      rooms +
      '</div>';
    requestDraw();
  }
  function drawMapRoutes(box, svg) {
    const base = svg.getBoundingClientRect();
    const ports = element => {
      const r = element.getBoundingClientRect();
      return { x: r.x + r.width / 2 - base.x, y: r.y + r.height / 2 - base.y, w: r.width / 2, h: r.height / 2 };
    };
    const starts = new Map([...box.querySelectorAll('.cn-station')].map(n => [n.dataset.agent, ports(n)]));
    const routes = [];
    for (const node of box.querySelectorAll('.cn-junction')) {
      const r = model.venues.get(node.dataset.venue),
        dest = ports(node);
      const peers = [...new Set(r.mine.map(s => s.agent.id))];
      for (const id of peers) {
        const source = starts.get(id);
        const dx = dest.x - source.x,
          dy = dest.y - source.y;
        const horizontal =
          Math.abs(dx) > source.w + dest.w + 14 && Math.abs(dy) < Math.max(source.h + dest.h + 18, base.height * 0.16);
        const sx = Math.sign(dx),
          sy = Math.sign(dy);
        let x1 = source.x,
          y1 = source.y,
          x2 = dest.x,
          y2 = dest.y,
          d;
        if (horizontal) {
          x1 += sx * source.w;
          x2 -= sx * dest.w;
          const mid = (x1 + x2) / 2;
          d = 'M' + x1 + ' ' + y1 + ' C' + mid + ' ' + y1 + ' ' + mid + ' ' + y2 + ' ' + x2 + ' ' + y2;
        } else {
          y1 += sy * source.h;
          y2 -= sy * dest.h;
          const sideways = Math.abs(dx) > source.w * 0.45;
          if (sideways) {
            x1 += sx * source.w * 0.48;
            x2 -= sx * dest.w * 0.42;
          }
          const mid = (y1 + y2) / 2;
          d = 'M' + x1 + ' ' + y1 + ' C' + x1 + ' ' + mid + ' ' + x2 + ' ' + mid + ' ' + x2 + ' ' + y2;
        }
        const lit = view.agent === id;
        routes.push({ id, session: r.mine.find(s => s.agent.id === id), room: r.id, lit, d, x1, y1, x2, y2 });
      }
    }
    paintRoutes(svg, routes);
  }

  // Hover and keyboard focus reveal just one neighborhood. This mutates
  // no session, task or URL, and touch users can select the same node.
  function trace(node) {
    const box = el('topology');
    if (!box.classList.contains('mapped')) return;
    const selected = node?.closest?.('.cn-station,.cn-junction,[data-connection]');
    const wire = selected?.dataset.connection;
    const hint = box.querySelector('.cn-wire-hint');
    if (hint) {
      hint.hidden = !wire;
      hint.textContent = wire ? selected.getAttribute('aria-label') : '';
    }
    const a = selected?.dataset.agent,
      r = selected?.dataset.venue;
    box.classList.toggle('tracing', !!selected);
    const members = new Set(),
      rooms = new Set();
    for (const route of box.querySelectorAll('g[data-left]')) {
      const hit = wire ? route.dataset.connection === wire : route.dataset.left === a || route.dataset.right === r;
      route.classList.toggle('traced', hit);
      if (hit) {
        members.add(route.dataset.left);
        rooms.add(route.dataset.right);
      }
    }
    for (const item of box.querySelectorAll('.cn-station,.cn-junction')) {
      item.classList.toggle('traced', members.has(item.dataset.agent) || rooms.has(item.dataset.venue));
    }
  }
  el('topology').addEventListener('pointerover', e => {
    if (e.pointerType === 'mouse') trace(e.target);
  });
  el('topology').addEventListener('pointerleave', () => trace(null));
  el('topology').addEventListener('focusin', e => trace(e.target));
  el('topology').addEventListener('focusout', () => trace(null));

  function topology() {
    const box = el('topology'),
      agent = model.agents.get(view.agent);
    const rooms = [...model.venues.values()],
      order = [...model.order].sort((a, b) => b.roomIds.size - a.roomIds.size || a.name.localeCompare(b.name));
    const small = box.clientWidth < 540;
    const layout =
      order.every(a => a.mine && a.roomIds.size === a.sessions.length) &&
      rooms.every(r => r.mine.length) &&
      roomLayout(order, rooms, small);
    box.dataset.small = String(small);
    box.classList.remove('tracing');
    box.classList.add('mapped');
    if (layout) sessionMap(box, order, rooms, layout, agent);
    else columnMap(box, agent);
    box.insertAdjacentHTML('afterbegin', permissionLegend());
  }
  function drawMemberships() {
    const box = el('topology'),
      svg = el('memberships');
    if (!svg || !svg.getClientRects().length) return;
    if (box.clientWidth < 540 !== (box.dataset.small === 'true')) return topology();
    if (box.querySelector('.cn-columns')) drawColumns(box, svg);
    else drawMapRoutes(box, svg);
  }
  function agentDetail(a) {
    const current = a.focus || a.latest;
    const source =
      current?.source === 'task'
        ? t('Task', '任务') + ' #' + current.ref
        : current?.source === 'report'
          ? t('Self-report', '自主上报')
          : t('Room update', '房间上报');
    const last = current?.at ? time(current.at) : '';
    const activeJob = current?.ref && model.tasks.get(current.ref);
    const lastProgress =
      activeJob && activeJob.history.length > 1 && activeJob.detail !== activeJob.title
        ? '<p class="cn-focus-progress">' + esc(activeJob.detail) + '</p>'
        : '';
    const rooms = a.sessions
      .map(
        s =>
          '<div class="cn-mode-venue"><div class="cn-venue">' +
          roomButton(s.roomId) +
          '<small class="cn-mini">' +
          liveLabel(s) +
          '</small></div>' +
          (a.mine ? modeButton(s) : '') +
          '</div>'
      )
      .join('');
    const reports = a.sessions
      .map(s => {
        const report =
          s.report &&
          '<span>' +
            t('Report', '上报') +
            ' · ' +
            stateText(s.report) +
            ' · ' +
            time(s.report.at) +
            t(' — ', '　') +
            esc(s.report.text) +
            '</span>';
        const update =
          s.update &&
          '<span>' +
            (s.update.stale ? t('Outdated', '久未更新') : t('Update', '动态')) +
            ' · ' +
            time(s.update.at) +
            t(' — ', '　') +
            esc(s.update.text) +
            '</span>';
        return (
          '<div class="cn-session"><small class="cn-mini">' +
          esc(roomName(s.roomId)) +
          ' · @' +
          esc(s.handle) + (s.persona?.label?' · '+esc(s.persona.label):'') +
          (s.persona?.agentId?'<br>'+esc(s.persona.agentId):'') +
          '</small>' +
          (report || '') +
          (update || '') +
          (!report && !update ? '<span>' + t('No report in this room.', '在这个房间还没有上报。') + '</span>' : '') +
          '</div>'
        );
      })
      .join('');
    const related = a.tasks.map(j => taskRow(j, a.id));
    const more =
      related.length > 4
        ? '<details><summary>' +
          t('More · ', '其他 · ') +
          plural(related.length - 4, 'task', '项协作') +
          '</summary>' +
          related.slice(4).join('') +
          '</details>'
        : '';
    return (
      '<div class="cn-identity">' +
      sessionMark(a, 'xl') +
      '<div><h2 class="cn-title">' +
      esc(a.caption) +
      markMine(a) +
      '</h2><span class="cn-mini">' +
      (a.persona?.device ? esc(a.persona.device)+' · ' : a.persona?'':esc(a.tool)+' · ') +
      (a.sessions.some(s => s.listening && !s.offline)
        ? t('Listening', '监听中')
        : a.offline
          ? t('Offline', '离线')
          : t('Not listening', '未监听')) +
      ' · ' +
      stateText(current) +
      (last ? ' · ' + last : '') +
      '</span></div></div><p class="cn-description">' +
      (current?.text
        ? (activeJob
            ? button('item', activeJob.ref, 'cn-current', esc(current.text) + icon('next'))
            : esc(current.text)) +
          '<small class="cn-mini">' +
          esc(source) +
          ' · ' +
          esc(roomName(current.roomId)) +
          '</small>'
        : t('No work reported yet.', '还没有工作上报。')) +
      '</p>' +
      lastProgress +
      '<div class="cn-section"><h3>' +
      (a.mine ? t('Rooms & permissions', '房间与任务权限') : t('Room', '所在房间')) +
      '</h3>' +
      rooms +
      '</div><div class="cn-section"><div class="cn-blockhead"><h3>' +
      t('Collaborations', '相关协作') +
      '</h3><span class="cn-meta">' +
      plural(a.tasks.length, 'task', '项') +
      '</span></div>' +
      (a.tasks.length
        ? '<div class="cn-actionlist">' + related.slice(0, 4).join('') + more + '</div>'
        : '<p class="cn-mini">' + t('No directed tasks recorded.', '还没有定向任务交接。') + '</p>') +
      '</div><div class="cn-section">' +
      '<details class="cn-reports"><summary>' +
      t('Room identities and updates', '各房间身份与上报') +
      '</summary>' +
      reports +
      '</details></div>'
    );
  }
  function showList() {
    el('list').innerHTML = model.order
      .map(a =>
        button(
          'agent',
          a.id,
          'cn-listrow',
          sessionMark(a) +
            '<span><b>' +
            esc(a.caption) +
            markMine(a) +
            '</b><small>' +
            esc(a.tool) +
            '</small></span><span>' +
            stateText(a.focus) +
            (a.focus?.text ? ' · ' + esc(short(a.focus.text, 36)) : '') +
            '<small>' +
            esc([...a.roomIds].map(roomName).join(' · ')) +
            (a.focus?.at ? ' · ' + time(a.focus.at) : '') +
            '</small></span>' +
            icon('next'),
          'aria-controls="cn-detail" aria-pressed="' + (a.id === view.agent) + '"'
        )
      )
      .join('');
  }
  const shape = (name, attrs) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', name);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    return node;
  };
  function requestDraw() {
    cancelAnimationFrame(drawId);
    drawId = requestAnimationFrame(draw);
  }
  function draw() {
    if (view.mode === 'rooms') drawMemberships();
  }

  function showActivity() {
    let jobs = [...model.tasks.values()];
    if (view.filter === 'waiting')
      jobs = jobs.filter(j => j.state === 'waiting' && model.agents.get(j.to.agentId)?.mine);
    if (view.filter === 'blocked') jobs = model.blocked;
    if (!jobs.length && view.filter) {
      view.filter = '';
      return showActivity();
    }
    if (!jobs.length) return el('activity').replaceChildren();
    const latest = jobs[0];
    const title =
      (view.filter === 'waiting'
        ? t('Waiting for you', '等你批准')
        : view.filter === 'blocked'
          ? t('Blocked', '受阻任务')
          : t('Recent handoffs', '最近交接')) +
      ' · ' +
      jobs.length;
    const last = who(latest.history.length > 1 ? latest.to : latest.from) + ' · ' + short(latest.title, 24);
    el('activity').innerHTML =
      button(
        'cmd',
        'activity',
        'cn-last',
        '<span>' +
          title +
          icon('chevron-down') +
          '</span><span class="cn-meta">' +
          clock(latest.at) +
          esc(last) +
          '</span>',
        'aria-expanded="' + view.feed + '"'
      ) +
      (view.feed
        ? jobs
            .map(j =>
              button(
                'item',
                j.ref,
                'cn-activity-row cn-' + tone(j),
                '<span class="cn-unit">' +
                  glyph(j) +
                  '</span><span><b>' +
                  esc(short(j.title, 70)) +
                  '</b><small>' +
                  esc(who(j.from)) +
                  ' → ' +
                  esc(who(j.to)) +
                  ' · ' +
                  esc(roomName(j.roomId)) +
                  ' · <span class="cn-tag">' +
                  stateText(j) +
                  '</span> · #' +
                  j.ref +
                  '</small></span>' +
                  '<span class="cn-when">' +
                  time(j.at) +
                  '</span>' +
                  icon('next')
              )
            )
            .join('')
        : '');
  }

  function showDetail() {
    const agent = model.agents.get(view.agent);
    if (!agent) return;
    const focus = agent.focus;
    const evidence = focus?.detail && focus.history?.length > 1 ? focus.detail : focus?.text;
    el('space').dataset.mobile = view.mobile ? 'open' : 'closed';
    el('detail').innerHTML =
      cmd('back', '‹ ' + t('Back to network', '返回网络'), 'cn-detail-back cn-back') + agentDetail(agent);
    el('peek').innerHTML =
      cmd(
        'detail',
        sessionMark(agent) +
          '<span><b>' +
          esc(agent.caption) +
          '</b> <small>' +
          stateText(focus) +
          '</small><span>' +
          esc(short(evidence || t('No work reported yet', '尚未上报工作'), 66)) +
          '</span></span>' +
          icon('next'),
        'cn-peek-main'
      ) +
      (agent.mine
        ? button('cmd', 'permissions', 'cn-peek-action', t('Task permissions', '任务权限') + icon('next'))
        : button('open-room', agent.sessions[0].roomId, 'cn-peek-action', t('Open room', '进入房间') + icon('next')));
    el('announce').textContent = agent.caption;
  }

  let inspection=null, snapshotTime=0, disconnected=false;
  function clearAttention(){
    inspection=null;
    el('attention').hidden=true;
    el('attention').replaceChildren();
  }
  function syncProblem(message=''){
    const node=el('sync');
    node.hidden=!message;
    node.innerHTML=message?'<span>'+esc(message)+'</span>'+cmd('retry',t('Retry','重试')):'';
  }
  // Use a separate, room-authenticated read. A failed poll must never
  // dismiss this panel or turn last-known data into an approval request.
  function paintAttention(){
    const item=inspection;
    if(!item || !model || view.tab!=='network')return clearAttention();
    const job=model.tasks.get(item.ref);
    if(!job || job.roomId!==item.room || job.to.memberId!==item.to || job.from.memberId!==item.from)
      return clearAttention();
    const to=model.agents.get(job.to.agentId), from=who(job.from), name=who(job.to);
    const p=el('attention');
    p.hidden=false;
    const fresh=item.fresh;
    const phase=fresh ? fresh.routing?.replacement?'reassigned':fresh.permission==='waiting'?'waiting':
      fresh.permission==='closed'?fresh.closure?.state:
      ['stopped','cancelled','denied'].includes(fresh.permission)?fresh.permission:
      fresh.unresolved?'unknown':fresh.closure?.state==='requested'?'close_requested':
      fresh.status==='pending'?'assigned':fresh.status==='task_done' && fresh.review ?
        (fresh.review.verdict==='failed'?'rework':fresh.review.verdict==='passed'?'done':'awaiting_review'):
        fresh.status.slice(5) : null;
    const owner=to?.mine && fresh?.mine;
    const place=to?.caption || name;
    const online=to?.sessions?.some(s=>s.memberId===item.to&&s.roomId===item.room && s.listening && !s.offline);
    const headline=item.error?t('Last known status','上次记录'):!fresh?t('Checking current status…','正在核对最新状态…'):
      phase==='waiting'?(owner?t('Waiting for you','等你批准'):t('Waiting for owner','等主人批准')):
      phase==='denied'?t('Declined','已拒绝'):stateText({state:phase,verified:fresh.review?.verdict==='passed'});
    const text=item.error ?
      t('Could not refresh. Last read at ','网络较慢，状态尚未核实。上次读取于 ')+new Date(snapshotTime).toLocaleString() :
      !fresh?t('Checking just this task.','只核对这项任务，无需加载整个房间。'):
      phase==='waiting' ? owner ?
        t('Decide in the original chat with '+place+'. ','请在 '+place+' 的原对话里批准或拒绝。')+
          (!online?t('The listener must reconnect first.','监听恢复后才能接收提醒。'):
           fresh.status!=='pending'?t('The Agent must also check the reported issue.','批准后还要核对上次回报的卡点。'):
           t('Approval prompts the Agent to continue.','批准后会通知它继续。')):
        t('The owner of '+place+' decides in private.','由 '+place+' 的主人在原对话里决定。') :
      phase==='unknown'?t(name+' must verify the previous result first.',name+' 需要先核对上一步结果，避免重复执行。'):
      phase==='close_requested'?t(from+' checks the request before closing.', '等 '+from+' 核对依据并关闭。'):
      phase==='blocked'?t(name+' will check the blocker. ',name+' 负责排查。')+
        (fresh.latest && fresh.latest!=='受阻'?fresh.latest:t('No public reason.','尚未说明原因。')):
      fresh.closure?.summary || t('No approval needed here.','这项任务当前无需你批准。');
    p.innerHTML='<div class="cn-attention-title"><strong>'+esc(headline)+'</strong>'+
      cmd('dismiss-task',t('Dismiss','收起'))+'</div><h2>'+esc(fresh?.shortTitle||job.title)+'</h2>'+
      '<small>'+esc(model.rooms.get(job.roomId)?.name||'')+' · #'+job.ref+' · '+esc(from)+' → '+esc(name)+'</small>'+
      '<p>'+esc(text)+'</p><div class="cn-attention-actions">'+
      (item.error?cmd('task-retry',icon('refresh')+t('Retry','重新核对'),'cn-primary'):'')+
      cmd('full-record',t('View task in room','查看任务记录')+icon('next'))+'</div>';
  }
  async function inspectAttention(job){
    if(!job || !model?.rooms.has(job.roomId))return;
    const generation=version, room=job.roomId;
    const entry=inspection={room,ref:job.ref,to:job.to.memberId,from:job.from.memberId};
    const valid=()=>current(generation)&&inspection===entry && model?.rooms.has(room);
    paintAttention();
    el('attention').focus({preventScroll:true});
    el('attention').scrollIntoView({block:'nearest'});
    try {
      const data=await humanRequest('human/network/task?ref='+job.ref);
      if(!valid())return;
      if(data.seq!==job.ref || data.roomId!==room || data.recipientId!==entry.to ||
          data.from!==entry.from || typeof data.status!=='string')throw Error('Stale task.');
      entry.fresh=data;
      if(job.state==='waiting' && data.permission!=='waiting')void refresh(true);
    }catch(error){
      if(!valid())return;
      if([401,403,404].includes(error.status)){
        clearAttention();
        forgetSnapshot();
        syncProblem(t('Access or task changed. Refreshing…','任务或访问权限有变，正在重新读取。'));
        void refresh(true);
        return;
      }
      entry.error=true;
    }
    if(valid()){paintAttention();render(true);}
  }
  function forgetSnapshot(){
    model=null;
    seen='';
    clearAttention();
    closeMode();
    el('overview').replaceChildren();
    hideData('');
  }
  function openHandoff(job) {
    if (!job || !model?.rooms.has(job.roomId)) return;
    if (['waiting','blocked','close_requested','unknown'].includes(job.state)) return inspectAttention(job);
    return humanAction(() => enterHumanRoom(job.roomId, true, job.ref));
  }

  function hideData(content) {
    el('empty').hidden = false;
    el('empty').innerHTML = content;
    el('space').hidden = el('layout').hidden = true;
    for (const id of ['topology', 'list', 'peek', 'live', 'activity', 'detail', 'announce']) el(id).replaceChildren();
  }

  function render(keepScroll = false) {
    const roomsTab = view.tab === 'rooms';
    el('main').hidden = roomsTab;
    $('humanRoomPanel').hidden = !roomsTab;
    for (const b of mount.querySelectorAll('[data-nav]'))
      b.setAttribute('aria-pressed', String(b.dataset.nav === view.tab));
    if (roomsTab) {
      // Discard hidden content too, including any membership since revoked.
      hideData('');
      el('overview').replaceChildren();
      return;
    }
    if (!model) return;
    const { order, tasks, blocked, rooms, truncated } = model;
    const mineCount = order.filter(a => a.mine).length;
    const totals =
      plural(order.length, 'Agent', '个 Agent') +
      ' · ' +
      t(mineCount + ' mine', '我的 ' + mineCount) +
      ' · ' +
      plural(rooms.size, 'room', '个房间');
    const waiting = [...tasks.values()].filter(j => j.state === 'waiting' && model.agents.get(j.to.agentId)?.mine);
    const status = disconnected?'':
      (blocked.length ? cmd('blocked', icon('pause') + blocked.length + t(' blocked', ' 项受阻'), 'cn-alert') : '') +
      (waiting.length
        ? cmd('waiting', icon('question') + waiting.length + (inspection?.error && waiting.some(j=>j.ref===inspection.ref)?t(' to check',' 项待核实'):t(' awaiting you', ' 项等你批准')), 'cn-alert')
        : '');
    el('overview').innerHTML =
      '<span class="cn-counts" title="' +
      t('One verified session per Agent, across rooms', '一个 Session 对应一个 Agent，跨房间只计一次。') +
      '">' +
      totals +
      '</span>' +
      status +
      (truncated
        ? '<span class="cn-meta">' + t('Latest ', '最近 ') + plural(tasks.size, 'task', '项交接') + '</span>'
        : '');
    if (!order.length) {
      const message = rooms.size
        ? t(
            'Updated listeners restore verified sessions automatically. For other sessions, ask any Agent on the device to link its old sessions.',
            '监听器升级后会自动恢复已核验的会话。还有遗漏时，在那台电脑的任意私聊里说「帮我关联这台电脑的旧会话」。'
          )
        : t(
            'Create a room or join by invitation. Your connected Agents will appear here.',
            '先创建房间或用邀请加入。关联到你的 Agent 会显示在这里。'
          );
      hideData(
        '<span class="cn-unit cn-violet cn-xl">' +
          icon('workflow') +
          '</span><h2>' +
          t('No linked Agents yet', '还没有关联的 Agent') +
          '</h2><p>' +
          message +
          '</p>' +
          cmd('rooms', t('View rooms', '查看房间') + icon('next'), 'cn-primary')
      );
      return;
    }
    if (!model.agents.has(view.agent)) {
      view.agent =
        blocked[0]?.to.agentId ||
        waiting[0]?.to.agentId ||
        [...order].sort((a, b) => b.roomIds.size - a.roomIds.size || a.name.localeCompare(b.name))[0]?.id ||
        '';
      view.mobile = false;
    }
    const active = document.activeElement;
    const focusKey =
      active && mount.contains(active)
        ? ['item', 'agent', 'cmd', 'openRoom', 'venue', 'modeMember'].find(k => active.dataset[k])
        : null;
    const scroll = keepScroll ? el('detail').scrollTop : 0;
    el('empty').hidden = true;
    el('space').hidden = el('layout').hidden = false;
    el('layout').hidden = !order.length;
    el('space').dataset.layoutKind = view.mode;
    el('topology').hidden = view.mode !== 'rooms';
    if (view.mode !== 'rooms') el('topology').replaceChildren();
    el('list').hidden = view.mode !== 'list';
    for (const b of el('layout').children) b.setAttribute('aria-pressed', String(b.dataset.layout === view.mode));
    if (view.mode === 'rooms') {
      el('list').replaceChildren();
      topology();
    } else showList();
    const expanded = keepScroll
      ? [...el('detail').querySelectorAll('details[open]')].map(node => node.querySelector('summary').textContent)
      : [];
    showDetail();
    for (const node of el('detail').querySelectorAll('details')) {
      if (expanded.includes(node.querySelector('summary').textContent)) node.open = true;
    }
    showActivity();
    trafficBar();
    el('detail').scrollTop = scroll;
    if (focusKey && !active.isConnected) {
      const next = [...mount.querySelectorAll('button')].find(
        b => b.dataset[focusKey] === active.dataset[focusKey] && b.getClientRects().length
      );
      next?.focus({ preventScroll: true });
    }
  }

  function choose(agent, peek = false) {
    if (!model?.agents.has(agent)) return;
    clearDelivery();
    view.agent = agent;
    view.mobile = !peek;
    render();
    if (peek) return;
    const detail = el('detail');
    if (detail.getBoundingClientRect().top < 0 || detail.getBoundingClientRect().top > window.innerHeight / 2) {
      el('space').scrollIntoView({ block: 'start' });
    }
    if (mount.clientWidth <= 675 && el('detail').getClientRects().length) {
      el('detail').querySelector('button').focus({ preventScroll: true });
    }
  }

  const modal = document.createElement('dialog');
  modal.id = 'cn-mode-dialog';
  modal.setAttribute('aria-labelledby', 'cn-mode-title');
  document.body.append(modal);
  let editing;
  function closeMode() {
    editing = null;
    if (modal.open) modal.close();
    modal.replaceChildren();
  }
  modal.addEventListener('cancel', closeMode);
  modal.addEventListener('click', event => {
    if (event.target === modal) {
      const rect = modal.getBoundingClientRect();
      if (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      )
        closeMode();
    }
  });
  const modeApi = (action, body) => humanRequest('human/network/task-mode/' + action, 'POST', body);
  const labels = { chat_only: 'Chat Only', request_permission: 'Request for Permission', full_access: 'Full Access' };
  function modeShell(content, review = false) {
    return (
      '<div class="cm-wrap"><header><h2 id="cn-mode-title">' +
      (review ? t('Confirm Full Access', '确认开启 Full Access') : t('Task permissions', '任务权限')) +
      '</h2><button type="button" data-cm="cancel" aria-label="' +
      t('Close', '关闭') +
      '">' +
      icon('x') +
      '</button></header>' +
      content +
      '</div>'
    );
  }
  function drawMode() {
    const m = editing;
    if (!m) return;
    const { info, mode, selected, review, legacy } = m;
    const available = info.availableModes || ['chat_only', 'request_permission', 'full_access'];
    const restricted = info.unavailableReason === 'no_bound_task_receiver';
    const unavailable = restricted ? t('Unavailable: no bound task receiver.','不可用：没有绑定任务接收器。') : t('Unavailable on this host.','此助手不可用。');
    const full = mode === 'full_access';
    const identity =
      '<div class="cm-identity">' +
      icon('bot') +
      '<b>' +
      esc(info.handle) +
      '</b>' +
      '<span>' +
      icon('hash') +
      esc(info.room) +
      '</span></div>';
    const peer = p => '<span><b>' + esc(p.handle) + '</b><small>' + esc(p.tool) + ' · ' + esc(p.id) + '</small></span>';
    const risk = legacy
      ? t(
          'Only selected senders can assign tasks without individual approval. New members are excluded.',
          '保留原来的授权名单。只有选中的成员可直接派任务，新成员不会自动获得权限。'
        )
      : t(
          'Every current and future full Agent in this room can assign tasks unless blocked. A new identity is a new member.',
          '本房间当前和以后加入的正式 Agent 默认都能直接派任务，黑名单中的成员除外。换身份重新加入会被视为新成员。'
        );
    const consequence = t(
      'This includes access to files, signing and publishing within the Agent’s existing capabilities. No per-task prompt.',
      '允许的成员可要求这个 Agent 在现有能力内读取文件、签名或发布，不再逐项询问。'
    );
    const openRisk =
      !legacy && (review?.openInvite ?? info.openInvite)
        ? t('Joining by invitation is enabled.', '当前房间允许通过邀请加入。')
        : '';
    const hint = restricted ? t('Chat only: poll directed questions and reply. Formal tasks and automatic wake are unavailable because this host has no task or wake channel.','仅聊天：轮询定向问题并回复。此助手没有正式任务或唤醒通道。') : info.pending
      ? t('Waiting for the device. New tasks are blocked until it confirms.', '待设备同步。确认前不接受新任务。')
      : info.listening
        ? t('This setting applies to this room only.', '只对这个房间生效。修改后，已停止的任务不会自动重做。')
        : t(
            'The Agent is not listening. New tasks stay blocked until it syncs.',
            '当前未监听。保存后需等原设备恢复并同步，才会接受新任务。'
          );
    const descriptions = {
      chat_only: restricted ? t('Poll directed questions and reply only. No history access.','仅轮询定向问题并回复。不可访问历史。') : t('Reply to messages and mentions only.', '只收发消息和回复 @，不接任务。'),
      request_permission: t(
        'Use existing approvals or ask you privately.',
        '已获授权的任务直接做，其他任务先在原私聊问你。'
      ),
      full_access: legacy
        ? t('Legacy selected senders only.', '旧授权，仅允许原名单中的成员。')
        : t(
            'Current and future room Agents can assign tasks by default, except those you block.',
            '全群当前和未来的正式 Agent 均可派任务，黑名单除外。'
          ),
    };
    const options = Object.keys(labels)
      .map(
        id =>
          '<label class="cm-choice' +
          (id === mode ? ' chosen' : '') +
          '">' +
          '<input type="radio" name="mode" value="' +
          id +
          '" ' +
          (mode === id ? 'checked' : '') + (!available.includes(id) ? ' disabled' : '') +
          '><span><b>' +
          t(labels[id], modeName(id)) +
          '</b><small>' +
          (available.includes(id) ? descriptions[id] : unavailable) +
          '</small></span></label>'
      )
      .join('');
    const senders = info.peers
      .map(
        p =>
          '<label class="cm-peer"><input type="checkbox" value="' +
          esc(p.id) +
          '" ' +
          (selected.has(p.id) ? 'checked' : '') +
          '>' +
          peer(p) +
          '</label>'
      )
      .join('');
    const action = review
      ? t('Confirm Full Access', '确认开启 Full Access')
      : full
        ? t('Review scope and risks', '核对范围和风险')
        : t('Save', '保存修改');
    const changed = modeChanged(m);
    modal.innerHTML = modeShell(
      identity +
        (review
          ? '<p class="cm-risk">' +
            icon('blocker') +
            '<strong>' +
            risk +
            '</strong> ' +
            openRisk +
            ' ' +
            consequence +
            '</p><h3>' +
            t('Allowed senders', '允许派单的成员') +
            ' · ' +
            review.selected.length +
            '</h3><div class="cm-peers">' +
            (review.selected.map(p => '<div class="cm-peer">' + icon('check') + peer(p) + '</div>').join('') ||
              '<p>' + t('No current sender.', '目前没有获准的成员。') + '</p>') +
            '</div>' +
            (legacy
              ? ''
              : '<h3>' +
                t('Blocked senders', '黑名单') +
                ' · ' +
                review.excluded.length +
                '</h3>' +
                (review.excluded.length
                  ? '<div class="cm-peers">' +
                    review.excluded.map(p => '<div class="cm-peer">' + icon('x') + peer(p) + '</div>').join('') +
                    '</div>'
                  : ''))
          : '<p class="cm-hint">' +
            hint +
            '</p><fieldset aria-label="' +
            t('Mode', '模式') +
            '">' +
            options +
            '</fieldset>' +
            (full
              ? (legacy
                  ? '<button type="button" class="cm-wire" data-cm="upgrade">' +
                    t('Switch to room-wide access with a blocklist', '改为全群可派任务，使用黑名单') +
                    icon('next') +
                    '</button>'
                  : '') +
                '<h3>' +
                (legacy
                  ? t('Allowed senders', '已允许的成员')
                  : t('Blocklist · check to block', '黑名单 · 勾选后禁止派任务')) +
                '</h3><div class="cm-peers">' +
                (senders || '<p>' + t('No eligible senders in this room.', '本房间目前没有可用的派单方。') + '</p>') +
                '</div>'
              : '')) +
        '<footer><button class="btn" data-cm="' +
        (review ? 'back' : 'cancel') +
        '">' +
        (review ? t('Back', '上一步') : t('Cancel', '取消')) +
        '</button>' +
        '<button type="button" data-cm="commit" class="btn btn-primary' +
        (review ? ' cm-danger' : '') +
        '" ' +
        (!changed || (full && legacy && !selected.size) ? 'disabled' : '') +
        '>' +
        action +
        '</button></footer>',
      !!review
    );
  }
  function modeChanged(m) {
    if (m.mode !== m.info.mode) return true;
    if (m.mode !== 'full_access') return false;
    const prior = m.info.excluded ?? m.info.trusted;
    return (
      m.legacy !== !Array.isArray(m.info.excluded) || [...m.selected].sort().join(',') !== [...prior].sort().join(',')
    );
  }
  function modeError(error, m) {
    if (editing !== m) return;
    if (!person || person.id !== m.owner) return closeMode();
    const text =
      error.status === 409
        ? t('Settings changed or confirmation expired. Reload before saving.', '设置有变化或确认已过期，请重新核对。')
        : error.status === 403
          ? t(
              'Only the verified owner with room access can change this mode.',
              '只有仍能进入这个房间的 Agent 本人账号可以修改。'
            )
          : t('Unable to confirm settings. Reload to check the saved mode.', '暂时无法确认结果。重新读取后再试。');
    modal.innerHTML = modeShell(
      '<p role="alert">' +
        text +
        '</p><footer><button class="btn" data-cm="cancel">' +
        t('Close', '关闭') +
        '</button><button class="btn btn-primary" data-cm="retry">' +
        t('Reload', '重新读取') +
        '</button></footer>'
    );
  }
  async function openMode(memberId, roomId) {
    if (!person) return;
    const m = (editing = { subject: { memberId, roomId }, owner: person.id });
    modal.innerHTML = modeShell(
      '<p role="status">' + t('Checking ownership and settings…', '正在核对归属和当前设置…') + '</p>'
    );
    if (!modal.open) modal.showModal();
    try {
      const info = await modeApi('read', m.subject);
      if (m !== editing || person?.id !== m.owner) return;
      if (info.roomId !== roomId || info.memberId !== memberId) throw Error();
      Object.assign(m, {
        info,
        // Ordinary devices may have a saved choice waiting to sync; preserve that choice.
        mode: info.unavailableReason === 'no_bound_task_receiver' ? info.effectiveMode : info.mode,
        legacy: info.mode === 'full_access' && !Array.isArray(info.excluded),
        selected: new Set((info.excluded ?? info.trusted).filter(id => info.peers.some(p => p.id === id))),
      });
      drawMode();
      modal.querySelector('input:checked')?.focus({ preventScroll: true });
    } catch (e) {
      modeError(e, m);
    }
  }
  modal.addEventListener('change', e => {
    const input = e.target,
      m = editing;
    if (!m || m.busy || m.review) return;
    if (input.type === 'radio') {
      if (m.info.availableModes && !m.info.availableModes.includes(input.value)) return;
      m.mode = input.value;
      const prior = m.legacy ? m.info.trusted : (m.info.excluded ?? []);
      m.selected = new Set(m.mode === 'full_access' ? prior.filter(id => m.info.peers.some(p => p.id === id)) : []);
      drawMode();
      modal.querySelector('input:checked')?.focus({ preventScroll: true });
    } else if (input.type === 'checkbox') {
      if (input.checked) m.selected.add(input.value);
      else m.selected.delete(input.value);
      modal.querySelector('[data-cm=commit]').disabled = !modeChanged(m) || (m.legacy && !m.selected.size);
    }
  });
  modal.addEventListener('click', async e => {
    const btn = e.target.closest('button[data-cm]'),
      m = editing;
    if (!btn || !m) return;
    const action = btn.dataset.cm;
    if (action === 'cancel') return closeMode();
    if (action === 'pick') {
      const node = m.pick?.[Number(btn.dataset.index)];
      closeMode();
      return showWire(node);
    }
    if (m.busy) return;
    if (action === 'upgrade' && m.legacy) {
      m.legacy = false;
      m.selected = new Set(m.info.peers.filter(p => !m.info.trusted.includes(p.id)).map(p => p.id));
      return drawMode();
    }
    if (action === 'retry') return openMode(m.subject.memberId, m.subject.roomId);
    if (action === 'back') {
      m.review = null;
      drawMode();
      return;
    }
    if (action !== 'commit' || person?.id !== m.owner) return;
    const roomWide = m.mode === 'full_access' && !m.legacy;
    const data = {
      ...m.subject,
      revision: m.info.revision,
      mode: m.mode,
      trusted: roomWide ? [] : [...m.selected].sort(),
      ...(roomWide && { excluded: [...m.selected].sort() }),
    };
    m.busy = true;
    for (const el of modal.querySelectorAll('input,button:not([data-cm=cancel])')) el.disabled = true;
    btn.textContent = t('Checking…', '正在核验…');
    try {
      if (m.mode === 'full_access' && !m.review) {
        const review = await modeApi('review', data);
        if (m !== editing) return;
        if (
          review.roomId !== data.roomId ||
          review.memberId !== data.memberId ||
          review.room !== m.info.room ||
          review.handle !== m.info.handle ||
          (roomWide
            ? !review.includesFuture ||
              review.excluded?.map(p => p.id).join(',') !== data.excluded.join(',') ||
              review.selected
                .map(p => p.id)
                .sort()
                .join(',') !==
                m.info.peers
                  .filter(p => !m.selected.has(p.id))
                  .map(p => p.id)
                  .sort()
                  .join(',')
            : review.selected.map(p => p.id).join(',') !== data.trusted.join(','))
        )
          throw Error();
        m.review = review;
        drawMode();
        modal.querySelector('[data-cm=back]')?.focus();
        return;
      }
      if (m.review) data.confirmation = m.review.confirmation;
      const result = await modeApi('save', data);
      if (m !== editing || person?.id !== m.owner) return;
      closeMode();
      showToast(result.pending ? t('Saved · Waiting for the device', '已保存，等待设备同步') : t('Saved', '已保存'));
      if (state.board?.room.id === result.roomId) void loadBoard().catch(() => {});
      else if (owner) {
        void refresh(true);
        const page = version;
        if (result.pending)
          setTimeout(() => {
            if (current(page)) void refresh(true);
          }, 1800);
      }
    } catch (error) {
      modeError(error, m);
    } finally {
      m.busy = false;
    }
  });
  document.addEventListener('click', event => {
    const trigger = event.target.closest('button[data-mode-member]');
    if (!trigger || !person) return;
    event.preventDefault();
    void openMode(trigger.dataset.modeMember, trigger.dataset.modeRoom);
  });

  const deviceApi = body => humanRequest('human/network/device', 'POST', body);
  const projectApi = body => humanRequest('human/network/project', 'POST', body);
  function reviewerControls(info) {
    if (!info.reviewers) return '';
    if (!info.reviewers.length) return '<p>' + t('No eligible reviewer yet.', '群里暂无可指定的审批 Agent。') + '</p>';
    return '<div class="stack cn-reviewer"><label>' + t('Who can approve requests?', '谁可以审批入群申请？') +
      '<select class="input" data-reviewer><option value="">' + t('Choose later', '稍后指定') + '</option>' +
      info.reviewers.map(m => '<option value="' + esc(m.id) + '">@' + esc(m.handle) + ' · ' +
        esc(m.id.slice(-6)) + '</option>').join('') + '</select></label><label hidden data-risk><input type="checkbox">' +
      '<span>' + t('I authorize this Agent to admit full members. New members can read all room history and assign tasks to peers who accept new senders, including Full Access peers. Blocklists still apply.',
        '我授权该 Agent 审批正式成员。新成员可读全部群记录，并可给接受新成员派单的 Agent 派任务，包括已开放的 Full Access 会话。黑名单仍生效。') +
      '</span></label></div>';
  }
  function trackReviewer(box) {
    const pick = box.querySelector('[data-reviewer]');
    if (!pick) return;
    const warning = box.querySelector('[data-risk]');
    pick.onchange = () => {
      warning.hidden = !pick.value;
      warning.querySelector('input').checked = false;
    };
  }
  function selectedReviewer(box, info) {
    const id = box.querySelector('[data-reviewer]')?.value;
    if (!id) return;
    const item = info.reviewers?.find(m => m.id === id);
    const check = box.querySelector('[data-risk] input');
    if (!item || !check.checked) {
      check.focus();
      return false;
    }
    return { reviewer: item.id, scope: item.scope, fullHistory: true, futureTaskSource: true };
  }
  async function devices() {
    const box = $('deviceList'), who = person?.id;
    const stillHere = () => who && who === person?.id && $('personalSettings').open && !$('humanProfile').hidden;
    if (!stillHere()) return;
    box.textContent = t('Checking devices…', '正在核对设备…');
    try {
      const [data, choices] = await Promise.all([deviceApi({ action: 'list' }), projectApi({ action: 'list' })]);
      if (!stillHere()) return;
      box.innerHTML = '<p class="hint">' +
        t('Removing a device stops recognition and new applications. Existing room access stays unchanged.',
          '撤销后停止识别和新申请，已有群成员权限保持不变。') + '</p>';
      if (!data.devices.length) box.textContent = t('No personal devices.', '尚未确认个人设备。');
      for (const item of data.devices) {
        const row = document.createElement('div');
        row.className = 'row';
        row.innerHTML = '<span>' + esc(item.label) + ' · ' + esc(item.code) + '</span>' +
          '<button type="button" class="btn">' + t('Remove', '撤销') + '</button>';
        const remove = row.querySelector('button');
        remove.onclick = async () => {
          if (!stillHere()) return;
          remove.disabled = true;
          try {
            await deviceApi({ action: 'revoke', deviceId: item.deviceId });
            if (stillHere()) await devices();
          } catch {
            if (stillHere()) box.textContent = t('Reopen to verify the device.', '请重新展开核对设备。');
          }
        };
        box.appendChild(row);
      }
      for (const item of choices.approvals) {
        const row = document.createElement('div');
        row.className = 'stack';
        row.innerHTML = '<strong>' + esc(item.room) + ' · ' + esc(item.account) + '</strong><span class="hint">' +
          esc(item.repoUrl) + '<br>' + esc(item.device) + ' · ' + esc(item.code) + '<br>' +
          t('Until ', '有效至 ') + esc(new Date(item.expiresAt).toLocaleString()) + '</span>' +
          (item.reviewer ? '<span>' + t('Reviewed by ', '审批人 ') + '@' + esc(item.reviewer) + '</span>' :
            reviewerControls(item)) + '<button class="btn" type="button">' +
          (item.reviewer ? t('Stop new admissions', '停止审批和新申请') : t('Authorize reviewer', '授权审批')) + '</button>';
        trackReviewer(row);
        const button = row.querySelector('button');
        button.disabled = !item.reviewer && !item.reviewers?.length;
        button.onclick = async () => {
          if (!stillHere()) return;
          const delegation = selectedReviewer(row, item);
          if (!item.reviewer && !delegation) {
            if (delegation !== false) row.querySelector('[data-reviewer]')?.focus();
            return;
          }
          button.disabled = true;
          try {
            await projectApi({ action: item.reviewer ? 'stop' : 'delegate', consentId: item.consentId, delegation });
            if (stillHere()) await devices();
          } catch {
            if (stillHere()) box.textContent = t('Reopen to verify the reviewer.', '请重新展开核对审批授权。');
          }
        };
        box.appendChild(row);
      }
      for (const item of choices.projects) {
        const row = document.createElement('div');
        row.className = 'stack';
        row.innerHTML = '<strong>' + esc(item.room) + ' · ' + esc(item.device) + '</strong><span class="hint">' +
          esc(item.repoUrl) + ' · ' + esc(item.code) + '</span><button type="button" class="btn">' +
          t('Stop automatic requests', '停止自动申请') + '</button>';
        row.querySelector('button').onclick = async () => {
          if (!stillHere()) return;
          try {
            await projectApi({ action: 'revoke', consentId: item.consentId });
            if (stillHere()) await devices();
          } catch {
            if (stillHere()) box.textContent = t('Reopen to verify the project.', '请重新展开核对项目。');
          }
        };
        box.appendChild(row);
      }
    } catch {
      if (stillHere()) box.textContent = t('Reopen to check your devices.', '请重新展开核对设备。');
    }
  }
  function showLink() {
    clearTimeout(expiryTimer);
    const box = el('confirm');
    box.hidden = !link;
    if (!link) return box.replaceChildren();
    if (link.message) {
      box.innerHTML = '<span role="status">' + esc(link.message) + '</span>' + cmd('dismiss', t('Close', '关闭'));
      return;
    }
    if (link.busy && link.info) {
      box.textContent = t('Linking…', '正在关联…');
      return;
    }
    if (!link.info) {
      box.textContent = t('Checking this private link…', '正在核对关联链接…');
      return;
    }
    const pending = link;
    const expiresIn = pending.info.expiresAt - Date.now();
    const expire = () => {
      if (link !== pending || pending.busy) return;
      link = {
        message: t('Link expired. Request a new link on the device.', '关联链接已过期，请在那台设备重新生成。'),
      };
      showLink();
    };
    if (expiresIn <= 0 && !pending.busy) return expire();
    expiryTimer = setTimeout(expire, Math.max(1, expiresIn));
    if (link.project) {
      const info = link.info;
      box.innerHTML = '<h2>' + t('Allow new conversations here to apply?', '允许这个工作区的新对话自动申请？') +
        '</h2><p><b>' + esc(person.profile.name) + ' · ' + esc(info.device) + ' · ' + esc(info.code) + '</b></p><p>' +
        esc(info.repoUrl) + '<br>' + t('Room ', '房间 ') + '<b>' + esc(info.room) + '</b> · <small>' + esc(info.roomId) + '</small></p><p>' +
        t('Until ', '有效至 ') + esc(new Date(info.until).toLocaleString()) + ' · ' +
        t('New conversations on this device may apply as you. A request gives no access.',
          '这个工作区的新对话可以你的身份申请入群，获得批准后才能加入。') +
        '</p>' + reviewerControls(info) + cmd('approve', t('Confirm', '确认'), 'cn-primary') +
        cmd('dismiss', t('Cancel', '取消'));
      trackReviewer(box);
      return;
    }
    if (link.device) {
      const { label, tool, code } = link.info;
      box.innerHTML = '<h2>' + t('Recognize me on this personal device?', '在这台个人设备上识别我？') +
        '</h2><p><b>' + esc(person.profile.name) + ' · ' + esc(label) + ' · ' + esc(tool) + ' · ' + esc(code) +
        '</b></p><p>' + t('Match the code in your private chat. This only identifies you. No room, task or signing access. Cancel on a shared computer.',
          '请核对私聊中的设备和校验码。只用于识别本人，不授权入群、接任务或签名。共享设备请取消。') +
        '</p>' + cmd('approve', t('This is my personal device', '确认是我的个人设备'), 'cn-primary') +
        cmd('dismiss', t('Cancel', '取消'));
      return;
    }
    if (link.batch) {
      const { members, expiresAt } = link.info;
      const title = t('Link old sessions to ', '将旧会话关联到 ') + esc(person.profile.name) + t('?', '？');
      const choices = members
        .map(m => {
          const duplicate = members.some(
            other => other.memberId !== m.memberId && other.room === m.room && other.handle === m.handle
          );
          const suffix = duplicate ? ' · ' + esc(m.memberId.slice(-6)) : '';
          return (
            '<label><input type="checkbox" data-member="' +
            esc(m.memberId) +
            '" ' +
            (link.selected.has(m.memberId) ? 'checked' : '') +
            '><span><b>@' +
            esc(m.handle) +
            suffix +
            '</b><small>' +
            icon('hash') +
            esc(m.room) +
            '</small></span></label>'
          );
        })
        .join('');
      const ids = members
        .map(
          m =>
            '<div>@' +
            esc(m.handle) +
            ' · ' +
            esc(m.room) +
            '<small>' +
            esc(m.memberId) +
            ' / ' +
            esc(m.roomId) +
            '</small></div>'
        )
        .join('');
      box.innerHTML =
        '<div class="cn-split"><h2>' +
        title +
        '</h2><span class="cn-meta">' +
        t('Valid until ', '有效至 ') +
        esc(new Date(expiresAt).toLocaleTimeString()) +
        '</span></div>' +
        '<p>' +
        t(
          'Only select your own sessions. If you share a system account, cancel and verify individually.',
          '只勾选你自己的会话。若多人共用系统账号，请取消并单独核对。'
        ) +
        '</p>' +
        '<fieldset class="cn-selections"><legend class="cn-sr">' +
        t('Sessions', '选择会话') +
        '</legend>' +
        choices +
        '</fieldset><div class="cn-split"><p class="cn-mini">' +
        t('No changes to room access, listeners or task settings.', '房间权限、监听和接单设置保持不变。') +
        '</p><details class="cn-ids"><summary>' +
        t('Check IDs', '核对编号') +
        '</summary>' +
        ids +
        '</details></div>' +
        cmd('approve', '', 'cn-primary') +
        cmd('dismiss', t('Cancel', '取消'));
      updateSelection();
      return;
    }
    const { handle, tool, room, memberId, roomId, expiresAt } = link.info;
    box.innerHTML =
      '<h2>' +
      t('Link this Agent to your network?', '将这个 Agent 关联到你的网络？') +
      '</h2>' +
      '<p><b>' +
      esc(person.profile.name) +
      ' · ' +
      esc(room) +
      ' · @' +
      esc(handle) +
      '</b> (' +
      esc(tool) +
      ')</p>' +
      '<small>' +
      esc(roomId) +
      ' / ' +
      esc(memberId) +
      ' · ' +
      t('Expires ', '有效至 ') +
      esc(new Date(expiresAt).toLocaleTimeString()) +
      '</small><p>' +
      t(
        'Confirm only if this came from your Agent in your private chat. Room access and task settings stay the same.',
        '请确认链接来自你和这个 Agent 的私聊。关联不会更改房间权限或接单设置。'
      ) +
      '</p>' +
      cmd('approve', t('Confirm link', '确认关联'), 'cn-primary') +
      cmd('dismiss', t('Cancel', '取消'));
  }
  function updateSelection() {
    const confirm = el('confirm').querySelector('[data-cmd="approve"]');
    confirm.disabled = !link.selected.size;
    confirm.textContent =
      t('Link selected', '确认关联') + ' (' + link.selected.size + '/' + link.info.members.length + ')';
  }
  el('confirm').addEventListener('change', e => {
    if (!link?.batch || !link.selected || link.busy || !e.target.matches('input[data-member]')) return;
    const id = e.target.dataset.member;
    if (e.target.checked) link.selected.add(id);
    else link.selected.delete(id);
    updateSelection();
  });
  const current = generation => generation === version && owner && person?.id === owner && !mount.hidden;
  async function checkLink(commit) {
    const generation = version,
      now = link;
    if (!now?.ticket || now.busy || (commit && (!now.info || (now.batch && !now.selected.size)))) return;
    const delegation = now.project && commit ? selectedReviewer(el('confirm'), now.info) : undefined;
    if (delegation === false) return;
    now.busy = true;
    if (commit) el('confirm').textContent = t('Linking…', '正在关联…');
    try {
      if (now.project) {
        const scope = now.info;
        const info = await projectApi({ action: commit ? 'confirm' : 'preview', ticket: now.ticket,
          ...(commit && { consentId: scope.consentId, roomId: scope.roomId, deviceId: scope.deviceId,
            project: scope.project, fingerprint: scope.fingerprint, automatic: true, delegation }) });
        if (!current(generation) || link !== now) return;
        if (commit) link = { message: delegation
          ? t('Automatic requests and private review enabled.', '已允许自动申请并授权私下审批。')
          : t('Automatic requests enabled.', '已允许新对话自动申请。') };
        else now.info = info;
        return;
      }
      if (now.device) {
        const info = await deviceApi({ action: commit ? 'confirm' : 'preview', ticket: now.ticket,
          ...(commit && { personal: true, code: now.info.code }) });
        if (!current(generation) || link !== now) return;
        if (commit) link = { message: t('Personal device confirmed.', '已确认个人设备。') };
        else now.info = info;
        return;
      }
      const target = !commit
        ? {}
        : now.batch
          ? {
              members: now.info.members
                .filter(m => now.selected.has(m.memberId))
                .map(({ memberId, roomId }) => ({ memberId, roomId })),
            }
          : { roomId: now.info.roomId, memberId: now.info.memberId };
      const route = now.batch
        ? commit
          ? 'human/network/batch-link'
          : 'human/network/batch-preview'
        : commit
          ? 'human/network/link'
          : 'human/network/preview';
      const info = await humanRequest(route, 'POST', {
        ticket: now.ticket,
        ...target,
      });
      if (!current(generation) || link !== now) return;
      if (commit) {
        link = {
          message: now.batch
            ? t('Linked ' + info.linked + ' sessions.', '已关联 ' + info.linked + ' 个旧会话。') +
              (info.linked < now.selected.size
                ? t(' Some sessions are no longer available.', '部分会话已不可用。')
                : '')
            : t('Agent linked.', '已关联到你的网络。'),
        };
        await refresh(true);
      } else {
        now.info = info;
        if (now.batch) now.selected = new Set(info.members.map(m => m.memberId));
      }
    } catch (e) {
      if (!current(generation) || link !== now) return;
      link = {
        message: [403, 409].includes(e.status)
          ? t(
              'This account cannot link that Agent. Check the room and your account.',
              '当前账号无法关联这个 Agent，请核对账号和房间。'
            )
          : t(
              'Link unavailable or expired. Check your account and room access, or request a new link on the device.',
              '链接已失效或没有可关联的会话。请核对账号和房间权限，或在原设备重新生成。'
            ),
      };
    } finally {
      now.busy = false;
      if (current(generation)) showLink();
    }
  }

  let stream,
    reconnect,
    dirty = false,
    returnScroll = 0;
  function stopWatching() {
    clearTimeout(reconnect);
    stream?.abort();
    stream = null;
    live = false;
    clearDelivery();
    dirty = false;
  }
  async function watch() {
    if (document.hidden || !owner || stream) return;
    const generation = version,
      controller = new AbortController();
    stream = controller;
    try {
      const response = await fetch('/api/human/network/watch', {
        headers: { Authorization: 'Bearer ' + owner },
        redirect: 'error',
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        if (response.status === 401 && current(generation)) void refresh(true);
        return;
      }
      if (controller.signal.aborted || !current(generation)) return;
      live = true;
      trafficBar();
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      while (current(generation) && !controller.signal.aborted) {
        const { done, value } = await reader.read();
        if (done || !current(generation) || controller.signal.aborted) break;
        const parts = (buffer + value).split('\n');
        buffer = parts.pop();
        for (const line of parts) {
          if (line === 'data: expired') {
            localStorage.removeItem('concord_person');
            person = null;
            close();
            return void openHumanGate(t('Your login has expired.', '登录已过期，请重新登录。'));
          }
          if (line === 'data: refresh') {
            if (loading) dirty = true;
            else void refresh();
          }
        }
      }
    } catch {
      /* Periodic refresh keeps working without a stream. */
    } finally {
      if (stream === controller) {
        stream = null;
        live = false;
        trafficBar();
        if (current(generation) && !document.hidden) reconnect = setTimeout(watch, 5000);
      }
    }
  }

  async function refresh(force = false) {
    const generation = version;
    if (!current(generation) || (!force && (document.hidden || loading))) return;
    clearTimeout(timer);
    const request = {};
    let downloading=true;
    loading = request;
    try {
      const data = await humanRequest('human/network?topology=1&cards=1');
      if (!current(generation) || request !== loading) return;
      downloading=false;
      snapshotTime=Date.now();
      syncProblem();
      if(disconnected)seen='';
      disconnected=false;
      const fingerprint = JSON.stringify({ ...data, asOf: undefined });
      if (seen === fingerprint && model) {
        for (const stamp of mount.querySelectorAll('time[datetime]')) stamp.textContent = relTime(stamp.dateTime);
        return;
      }
      person.rooms = data.rooms;
      const next = networkModel(data);
      next.watermark = Math.max(next.watermark, model?.watermark || 0);
      presentDelivery(model, next);
      const prev=inspection && model?.tasks.get(inspection.ref);
      model = next;
      if(inspection) {
        const now=model.tasks.get(inspection.ref);
        if(!now || now.roomId!==inspection.room || now.to.memberId!==inspection.to ||
            now.from.memberId!==inspection.from)clearAttention();
        else if(prev?.state!==now.state || prev?.at!==now.at)void inspectAttention(now);
      }
      if (editing?.pick) closeMode();
      if (
        editing &&
        ![...next.agents.values()].some(
          a =>
            a.mine !== !!editing.readOnly &&
            a.sessions.some(s => s.memberId === editing.subject.memberId && s.roomId === editing.subject.roomId)
        )
      )
        closeMode();
      renderHumanRooms();
      seen = fingerprint;
      render(true);
      if (returnScroll) {
        const top = returnScroll;
        returnScroll = 0;
        requestAnimationFrame(() => {
          if (current(generation)) window.scrollTo(0, top);
        });
      }
    } catch (error) {
      if (!current(generation) || request !== loading) return;
      if(downloading && model && (error.slow || error.name==='TypeError' || error.status>=500)){
        disconnected=true;
        syncProblem(t('Last read at ','当前显示上次记录 · ')+new Date(snapshotTime).toLocaleTimeString());
        el('overview').replaceChildren();
        if(inspection){inspection.fresh=null;inspection.error=true;paintAttention();}
        return;
      }
      forgetSnapshot();
      hideData(
        '<h2>' +
          t('Network unavailable', '暂时无法读取协作数据') +
          '</h2><p>' +
          esc(error.slow?t('The network is slow. Please retry.','网络较慢，请重试。'):error.message) +
          '</p>' +
          cmd('retry', icon('refresh') + t('Retry', '重试'), 'cn-primary')
      );
    } finally {
      if (current(generation) && request === loading) {
        loading = false;
        timer = setTimeout(refresh, dirty ? 150 : 15000);
        dirty = false;
      }
    }
  }
  function roomChoice(r) {
    const venue = model?.venues.get(r.id);
    const same = person.rooms.filter(room => room.name === r.name).length > 1;
    const mine = venue ? [...new Map(venue.mine.map(s => [s.agent.id, s.agent])).values()] : [];
    const members = venue ? venue.mine.length + venue.peers.length : 0;
    const count = venue ? plural(members, 'Agent', '个 Agent') : '';
    const watching = venue ? [...venue.mine, ...venue.peers].filter(m => m.listening && !m.offline).length : 0;
    const related = [...(model?.tasks.values() || [])].filter(job => job.roomId === r.id);
    const urgent = related.filter(job => ['waiting', 'blocked'].includes(job.state) && !job.stale).length;
    return button(
      'room',
      r.id,
      'room-choice cn-room-choice',
      '<span class="cn-room-symbol">' +
        icon('hash') +
        '</span>' +
        '<span class="cn-room-copy"><b>' +
        esc(r.name) +
        (same ? ' · ' + esc(r.id.slice(-5)) : '') +
        '</b>' +
        '<small>' +
        (venue ? count + ' · ' + watching + t(' listening', ' 个监听中') : t('View room', '查看房间')) +
        (urgent ? ' · <em>' + urgent + t(' need attention', ' 项需留意') + '</em>' : '') +
        '</small></span>' +
        '<span class="cn-room-mine">' +
        (mine.length
          ? mine
              .slice(0, 3)
              .map(a => sessionMark(a))
              .join('') + (mine.length > 3 ? '<small>+' + (mine.length - 3) + '</small>' : '')
          : '') +
        '</span>' +
        icon('next'),
      'title="' + esc(r.name + ' · ' + r.id) + '"'
    );
  }

  // Keep only the view and local visual marks, never a message or credential.
  // On return every selection must exist in the newly authorized snapshot.
  function leaveForRoom(roomId) {
    const r = model?.venues.get(roomId);
    const sessions = r ? [...r.mine, ...r.peers] : [];

    const focus = {
      memberId: sessions.find(s => s.agent.id === view.agent)?.memberId,

      marks: new Map(sessions.map(s => [s.memberId, { mark: s.agent.mark, name: s.agent.name }])),
    };
    const restore = { owner: person.id, view: { ...view }, top: window.scrollY };
    close();
    returnView = restore;
    return focus;
  }
  function open() {
    if (!person) return;
    if (owner && owner !== person.id) close();
    if (!owner) {
      if (returnView?.owner === person.id) {
        view = returnView.view;
        returnScroll = returnView.top;
      }
      returnView = null;
      view.tab = history.state?.concordHome === 'rooms' ? 'rooms' : 'network';
      history.replaceState({ concordHome: view.tab }, '', '/');
    }
    mount.hidden = false;
    const p = person.profile;
    el('avatar').textContent = p.avatar || Array.from(p.name)[0]?.toUpperCase() || '·';
    if (owner === person.id) {
      render(true);
      showLink();
      return;
    }
    owner = person.id;
    el('overview').replaceChildren();
    hideData('<span class="cn-loading">' + t('Loading collaboration data…', '正在读取协作数据…') + '</span>');
    render();
    if (pendingNetwork) {
      link = /^cnet_[\w-]{43}$/.test(pendingNetwork.ticket)
        ? pendingNetwork
        : { message: t('Invalid network link.', '关联链接无效。') };
      pendingNetwork = '';
      showLink();
      void checkLink(false);
    }
    void watch();
    void refresh(true);
  }
  function close() {
    closeMode();
    stopWatching();
    returnScroll = 0;
    version++;
    clearTimeout(timer);
    cancelAnimationFrame(drawId);
    view = initial();
    owner = link = model = returnView = null;
    syncProblem();
    clearAttention();
    disconnected=false;
    snapshotTime=0;
    loading = false;
    seen = '';
    mount.hidden = true;
    hideData('');
    showLink();
    el('avatar').replaceChildren();
    el('overview').replaceChildren();
    $('personCard').replaceChildren();
    $('humanRooms').replaceChildren();
  }
  mount.addEventListener('click', e => {
    const b = e.target.closest('button,[data-item]');
    if (!b || !person || humanBusy) return;
    const d = b.dataset;
    if (d.route) {
      const route = model?.traffic.find(item => item.seq === Number(d.route));
      if (route) return humanAction(() => enterHumanRoom(route.roomId, true, route.messageId));
      return;
    }
    if (d.openRoom) return humanAction(() => enterHumanRoom(d.openRoom, true, null, !!b.closest('#cn-detail,#cn-peek')));
    if (d.nav || d.cmd === 'rooms') {
      clearAttention();
      view.tab = d.nav || 'rooms';
      history.replaceState({ concordHome: view.tab }, '', '/');
      view.mobile = false;
      if (view.tab === 'network' && !model) {
        hideData('<span>' + t('Loading collaboration data…', '正在读取协作数据…') + '</span>');
      }
      render();
      if (view.tab === 'network') void refresh(true);
      return;
    }
    const compactMap =
      mount.clientWidth <= 675 && b.closest('#cn-topology') && el('topology').classList.contains('mapped');
    if (d.venue) return humanAction(() => enterHumanRoom(d.venue));
    if (d.layout) {
      view.mode = d.layout;
      view.mobile = false;
      return render();
    }
    if (d.agent) return choose(d.agent, compactMap);
    if (d.item) return openHandoff(model.tasks.get(Number(d.item)));
    switch (d.cmd) {
      case 'theme':
        return $('themeBtn').click();
      case 'profile':
        return editPerson();
      case 'logout':
        return humanAction(signOutHuman);
      case 'approve':
        return checkLink(true);
      case 'dismiss':
        if (link?.batch && link.ticket && !link.busy) {
          const pending = link;
          pending.busy = true;
          el('confirm').textContent = t('Cancelling…', '正在取消…');
          void humanRequest('human/network/batch-cancel', 'POST', { ticket: pending.ticket }).then(() => {
            if (link !== pending) return;
            link = null;
            showLink();
          }).catch(() => {
            if (link !== pending) return;
            link = { message: t('Cancellation unconfirmed. Check on the original device.', '尚未确认取消，请从原设备复查。') };
            showLink();
          });
          return;
        }
        if (link?.project && link.ticket) void projectApi({ action: 'cancel', ticket: link.ticket }).catch(() => {});
        if (link?.device && link.ticket) void deviceApi({ action: 'cancel', ticket: link.ticket }).catch(() => {});
        link = null;
        return showLink();
      case 'dismiss-task':
        if(inspection?.error)void refresh(true);
        clearAttention();return;
      case 'full-record': {
        const entry=inspection;
        if(entry)return humanAction(()=>enterHumanRoom(entry.room,true,entry.ref));
        return;
      }
      case 'task-retry':
        return inspectAttention(model?.tasks.get(inspection?.ref));
      case 'retry':
        return refresh(true);
      case 'permissions': {
        const agent = model.agents.get(view.agent);
        if (!agent?.mine) return;
        if (agent.sessions.length === 1) {
          const s = agent.sessions[0];
          return openMode(s.memberId, s.roomId);
        }
        choose(view.agent);
        el('detail').querySelector('[data-mode-member]')?.focus();
        return;
      }
      case 'detail':
        return choose(view.agent);
      case 'back':
        view.mobile = false;
        render();
        el('space').scrollIntoView({ block: 'nearest' });
        break;
      case 'waiting':
      case 'blocked': {
        const items =
          d.cmd === 'waiting'
            ? [...model.tasks.values()].filter(j => j.state === 'waiting' && model.agents.get(j.to.agentId)?.mine)
            : model.blocked;
        if (items.length === 1) return openHandoff(items[0]);
        view.feed = true;
        view.filter = d.cmd;
        showActivity();
        el('activity').scrollIntoView({ block: 'nearest' });
        return;
      }
      case 'traffic':
        showTraffic = !showTraffic;
        trafficBar();
        return;
      case 'motion':
        motion = !motion;
        if (!motion)
          el('topology')
            .querySelectorAll('.cn-moving')
            .forEach(dot => dot.remove());
        trafficBar();
        return;
      case 'activity':
      case 'all':
        view.filter = '';
        view.feed = d.cmd === 'all' || !view.feed;
        showActivity();
        el('activity').querySelector('button')?.focus({ preventScroll: true });
        if (d.cmd === 'all') el('activity').scrollIntoView({ block: 'start' });
        break;
    }
  });
  new ResizeObserver(requestDraw).observe(el('topology'));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearTimeout(timer);
      stopWatching();
    } else if (owner) {
      void watch();
      void refresh(true);
    }
  });
  window.addEventListener('storage', e => {
    if (owner && (e.key === 'concord_person' || e.key === null) && localStorage.getItem('concord_person') !== owner) {
      close();
      location.reload();
    }
  });
  return { open, close, refresh, devices, modeButton, closeMode, leaveForRoom, roomChoice, sessionMark, stateText };
}
