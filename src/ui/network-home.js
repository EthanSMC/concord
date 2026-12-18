// This file is included only in the hosted browser dashboard. All free text
// in the snapshot is untrusted. Build relationships from opaque IDs only.
function networkModel(data) {
  const agents = new Map();
  const rooms = new Map(data.rooms.map(r => [r.id, r]));
  const tasks = new Map();
  const labels = new Map();
  const tools = { codex: 'Codex', claude: 'Claude', agy: 'Agy', dsh: 'DSH', opencode: 'OpenCode' };
  // Rows are newest-first. Preserve the explicit check-in on timestamp ties.
  const newer = (a, b) => (!a || b.at > a.at ? b : a);
  for (const item of data.agents) {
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
    labels.set(label, (labels.get(label) || 0) + 1);
    const agent = {
      ...item,
      label,
      tool,
      tasks: [],
      peers: new Set(),
      latest: null,
      roomIds: new Set(item.sessions.map(s => s.roomId)),
      offline: item.sessions.every(s => s.offline),
    };
    for (const s of item.sessions) {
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
  for (const task of data.tasks) {
    const from = agents.get(task.from.agentId),
      to = agents.get(task.to.agentId);
    if (!from && !to) continue;
    const entry = { ...task, title: task.history[0].text, detail: task.history.at(-1).text };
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
    // External participants can be shown within their actual task only.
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
    a.name = a.label + (labels.get(a.label) > 1 ? ' · ' + a.id.slice(-5) : '');
    const offer = pending.get(a.id);
    if (offer && (!a.latest || a.latest.stale || !['accepted', 'working', 'reviewing', 'blocked'].includes(a.latest.state))) {
      a.latest = newer(a.latest, offer);
    }
    if (a.offline) a.latest = { ...a.latest, state: 'offline' };
  }
  return {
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

// The hub is the Agent with the most distinct verified partners. A tie has
// a stable order. Neither rank nor selection is an authority signal. Each
// page shows at most four neighbours plus the hub. A selected task can
// bring its endpoints together, even if they normally span two pages.
function networkFrame(model, page, selected, agentId) {
  const { center, order, groups } = model;
  const rest = order.filter(a => a !== center);
  if (center) rest.sort((a, b) => Number(center.peers.has(b.id)) - Number(center.peers.has(a.id)));
  const pages = Math.max(1, Math.ceil(rest.length / 4));
  page = Math.min(Math.max(0, page), pages - 1);
  const focus = new Set(selected ? [selected.from.agentId, selected.to.agentId] : [agentId]);
  const first = rest.findIndex(a => focus.has(a.id));
  if (first >= 0) page = Math.floor(first / 4);
  let outer = rest.slice(4 * page, 4 * page + 4);
  const missing = rest.find(a => focus.has(a.id) && !outer.includes(a));
  if (missing) {
    const index = outer.findLastIndex(a => !focus.has(a.id));
    if (index >= 0) outer[index] = missing;
    else outer.push(missing);
  }
  // Prefer horizontal perimeter links. Avoid diagonals through the hub.
  // For a complete graph keep overflow handoffs available under Recent.
  if (outer.length === 4) {
    const [a, b, c, d] = outer;
    const score = row => {
      let n = 0;
      for (const [i, j, weight] of [
        [0, 1, 3],
        [2, 3, 3],
        [0, 2, 1],
        [1, 3, 1],
      ]) {
        if (!row[i].peers.has(row[j].id)) continue;
        n += weight;
        if (selected?.pair === [row[i].id, row[j].id].sort().join(':')) n += 100;
      }
      return n;
    };
    outer = [
      [a, b, c, d],
      [a, c, b, d],
      [a, b, d, c],
      [a, d, c, b],
      [a, c, d, b],
      [a, d, b, c],
    ].sort((x, y) => score(y) - score(x))[0];
  }
  const nodes = center ? [center, ...outer] : outer;
  const shown = new Set(nodes.map(a => a.id));
  const edges = [];
  for (const group of groups.values()) {
    const job = group.find(j => j.ref === selected?.ref) || group.find(j => j.state === 'blocked' && !j.stale) || group[0];
    if (!shown.has(job.from.agentId) || !shown.has(job.to.agentId)) continue;
    const from = outer.findIndex(a => a.id === job.from.agentId);
    const to = outer.findIndex(a => a.id === job.to.agentId);
    if (outer.length === 4 && from !== -1 && to !== -1 && from + to === 3) continue;
    edges.push({ job, count: group.length, from, to });
  }
  return { nodes, outer, edges, center, pages, page };
}

// Card centres in CSS pixels. A final page with one peer still needs two
// distinct positions. Narrow views route labels outside the top/bottom rows.
function networkPositions(frame, w, h, width, height) {
  const { center, outer } = frame;
  const inset = Math.max(width / 2 + Math.max(8, w * 0.04), w * 0.18);
  const crowded = w - 2 * inset - width < 147;
  const pair = (a, b) => a && b && a.peers.has(b.id);
  const pad = height / 2 + (w < 470 ? 15 : Math.min(h * 0.085, 35));
  const top = pad + (crowded && outer.length > 2 && pair(outer[0], outer[1]) ? 56 : 0);
  const bottom = h - pad - (crowded && pair(outer[2], outer[3]) ? 56 : 0);
  const mid = (top + bottom) / 2;
  const positions = new Map();
  if (center) positions.set(center.id, [w / 2, outer.length === 1 ? h * 0.26 : mid]);
  const points =
    outer.length === 1
      ? [[w / 2, h * (center ? 0.74 : 0.5)]]
      : outer.length === 2
        ? center
          ? [
              [inset, top],
              [w - inset, bottom],
            ]
          : [
              [w / 2, h * 0.25],
              [w / 2, h * 0.75],
            ]
        : [
            [inset, top],
            [w - inset, top],
            [outer.length === 3 ? w / 2 : inset, bottom],
            [w - inset, bottom],
          ];
  outer.forEach((a, i) => positions.set(a.id, points[i]));
  return { positions, mid, top, bottom };
}

function createNetworkHome() {
  const el = id => $('cn-' + id);
  const mount = $('concord-net-home');
  const esc = escapeHtml;
  const button = (action, value, cls, body, attrs = '') =>
    '<button type="button" data-' + action + '="' + esc(value) + '" class="' + cls + '" ' + attrs + '>' + body + '</button>';
  const cmd = (action, text, cls = 'cn-switch') => button('cmd', action, cls, text);
  const plural = (n, en, zh) => n + t(' ' + en + (n === 1 ? '' : 's'), ' ' + zh);
  const short = (text, n) => {
    const chars = Array.from(text.replace(/\s+/g, ' ').trim());
    return chars.length > n ? chars.slice(0, n).join('') + '…' : chars.join('');
  };
  const time = at => {
    if (!at) return '';
    const date = new Date(at);
    return '<time title="' + esc(date.toLocaleString()) + '" datetime="' + esc(at) + '">' + esc(relTime(at)) + '</time>';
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
    frame,
    drawId;
  const initial = () => ({ tab: 'network', mode: 'graph', agent: '', task: null, page: 0, mobile: false, feed: false });
  let view = initial();

  function stateText(entry) {
    if (!entry) return t('No report', '暂无上报');
    if (entry.state === 'offline') return t('Offline', '已离线');
    if (entry.stale) return t('Outdated', '久未更新');
    if (entry.verified) return t('Verified', '已核验');
    return (
      {
        assigned: t('Awaiting receipt', '待接收'),
        waiting: t('Awaiting permission','待主人许可'),
        cancelled: t('Cancelled','已撤回'),
        unknown: t('Verify result','结果待核实'),
        queued: t('Queued', '已入队'),
        accepted: t('Accepted', '已接收'),
        working: t('Working', '进行中'),
        reviewing: t('Reviewing', '复核中'),
        blocked: t('Blocked', '受阻'),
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
  const stateBadge = j => '<span class="cn-state">' + glyph(j) + stateText(j) + '</span>';
  function badge(a, size = '') {
    const style = {
      codex: ['violet', 'laptop'],
      claude: ['pink', 'terminal'],
      agy: ['blue', 'bot'],
      dsh: ['orange', 'monitor'],
      opencode: ['green', 'cpu'],
    };
    const tool = a.sessions[0].tool;
    const [color, symbol] = Object.hasOwn(style, tool) ? style[tool] : ['green', 'bot'];
    const signal = !a.latest || a.latest.stale || a.offline ? 'away' : a.latest.state === 'blocked' ? 'warn' : '';
    return (
      '<span class="cn-unit cn-' +
      color +
      ' ' +
      size +
      '">' +
      icon(symbol) +
      (size === 'cn-xs' ? '' : '<span class="cn-dot ' + signal + '" aria-hidden="true"></span>') +
      '</span>'
    );
  }
  const roomName = id => model.rooms.get(id)?.name || t('Unknown room', '未知房间');
  const roomButton = id =>
    button('open-room', id, 'cn-roomlink', icon('hash') + '<span>' + esc(roomName(id)) + '</span>' + icon('next'));
  const who = endpoint => model.agents.get(endpoint.agentId)?.name || endpoint.handle + t(' (external)', '（外部）');
  function identity(endpoint) {
    const agent = model.agents.get(endpoint.agentId);
    return agent
      ? button(
          'agent',
          agent.id,
          'cn-cellname',
          badge(agent, 'cn-xs') + '<b>' + esc(agent.name) + '</b>',
          'title="' + esc(endpoint.handle) + '"'
        )
      : '<span class="cn-meta">' + esc(who(endpoint)) + '</span>';
  }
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
  function nextStep(j) {
    if (j.state === 'waiting') return [t('Waiting for permission','等待许可'),t('The recipient’s owner can decide in private.','等待接收方的主人在私聊中决定。')];
    if (j.state === 'cancelled') return [t('Cancelled','已撤回'),t('The sender withdrew the task before work began.','发起方在开工前撤回了任务。')];
    if (j.state === 'stopped') return [t('Stopped','已停止'),t('This task requires explicit approval to resume.','需要主人单独批准这项任务才能继续。')];
    if (j.state === 'unknown') return [t('Verify the outcome','先核实结果'),t('Check the prior action before continuing.','接收方需先核实上一步的结果，不能自动重做。')];
    const action = t('Next', '下一步');
    if (j.stale)
      return [
        t('Last known state', '上次状态'),
        stateText({ ...j, stale: false }) +
          t('. No recent update. The next step is unknown.', '。长时间未更新，下一步未知。'),
      ];
    if (j.verified) return [t('Verified receipt', '核验结果'), t('The signed receipt was verified.', '签名回执已通过校验。')];
    if (j.state === 'done')
      return [
        t('Recipient report', '接收方回报'),
        t('Reported by the recipient. No independent verification.', '接收方已回报结果，尚无独立核验记录。'),
      ];
    if (j.state === 'declined')
      return [t('Returned', '已退回'), t('The recipient declined this task.', '接收方未接下这项任务。')];
    if (j.state === 'blocked')
      return [
        action + ' · ' + t('Unknown', '待明确'),
        t('The receipt does not specify who can resolve this.', '回执未指定由谁解除阻塞。'),
      ];
    return [
      action + ' · ' + who(j.to),
      ['assigned', 'queued'].includes(j.state)
        ? t('Waiting for the recipient to accept or decline.', '等待接收方接单或退回。')
        : t('Waiting for progress or a result.', '等待接收方更新进展或回报结果。'),
    ];
  }
  function taskDetail(j) {
    const [step, desc] = nextStep(j);
    const samePair = (model.groups.get(j.pair) || []).filter(other => other.ref !== j.ref);
    const timeline = j.history
      .map((e, i) => {
        const name = who(i ? j.to : j.from);
        const omitted =
          i === 1 && j.earlierReceipts
            ? '<li><span></span><em></em><span>' + t('Older receipts omitted', '已省略较早的回执') + '</span></li>'
            : '';
        return (
          omitted +
          '<li>' +
          clock(e.at) +
          '<em></em><span><b>' +
          esc(name) +
          '</b>　' +
          (i
            ? stateText({ state: e.kind }) + (e.text && e.text !== stateText({ state: e.kind }) ? ' · ' + esc(e.text) : '')
            : t('Sent task', '发起任务')) +
          '</span></li>'
        );
      })
      .join('');
    return (
      '<div class="cn-' +
      tone(j) +
      '"><div class="cn-split">' +
      stateBadge(j) +
      '<span class="cn-meta">' +
      time(j.at) +
      '</span></div><h2 class="cn-title">' +
      esc(j.title) +
      '</h2><div class="cn-people">' +
      identity(j.from) +
      icon('move-right') +
      identity(j.to) +
      '</div>' +
      '<p class="cn-description">' +
      (j.history.length > 1 ? esc(j.detail) : t('No receipt yet.', '尚未收到回执。')) +
      '</p>' +
      '<div class="cn-next"><b>' +
      esc(step) +
      '</b><p>' +
      esc(desc) +
      '</p></div>' +
      '<div class="cn-section"><div class="cn-split"><h3>' +
      t('Handoff history', '交接记录') +
      '</h3><span class="cn-meta">' +
      t('Task', '任务') +
      ' #' +
      j.ref +
      '</span></div><ol class="cn-timeline">' +
      timeline +
      '</ol></div><div class="cn-mini-note"><span class="cn-meta">' +
      t('Room', '所属房间') +
      '</span>' +
      roomButton(j.roomId) +
      '</div>' +
      (samePair.length
        ? '<div class="cn-section"><h3>' +
          t('Other tasks together', '双方其他协作') +
          '</h3>' +
          samePair.map(other => taskRow(other, j.from.agentId)).join('') +
          '</div>'
        : '') +
      '</div>'
    );
  }

  function agentDetail(a) {
    const current = a.latest;
    const source =
      current?.source === 'task'
        ? t('Task', '任务') + ' #' + current.ref
        : current?.source === 'report'
          ? t('Self-report', '自主上报')
          : t('Room update', '房间上报');
    const last = current?.at ? time(current.at) : '';
    const rooms = a.sessions
      .map(
        s =>
          '<div class="cn-venue">' +
          roomButton(s.roomId) +
          '<span class="cn-micro">' +
          (s.taskMode==='full_access'?'Full Access':s.acceptsTasks?'Request for Permission':'Chat Only') +
          '</span></div>'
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
          esc(s.handle) +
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
      badge(a, 'cn-xl') +
      '<div><h2 class="cn-title">' +
      esc(a.name) +
      '</h2><span class="cn-mini">' +
      esc(a.tool) +
      ' · ' +
      stateText(current) +
      (last ? ' · ' + last : '') +
      '</span></div></div><p class="cn-description">' +
      (current?.text
        ? esc(current.text) + '<small class="cn-mini">' + esc(source) + ' · ' + esc(roomName(current.roomId)) + '</small>'
        : t('No work reported yet.', '还没有工作上报。')) +
      '</p><div class="cn-section"><div class="cn-blockhead"><h3>' +
      t('Collaborations', '相关协作') +
      '</h3><span class="cn-meta">' +
      plural(a.tasks.length, 'task', '项') +
      '</span></div>' +
      (a.tasks.length
        ? '<div class="cn-actionlist">' + related.slice(0, 4).join('') + more + '</div>'
        : '<p class="cn-mini">' + t('No directed tasks recorded.', '还没有定向任务交接。') + '</p>') +
      '</div><div class="cn-section"><h3>' +
      t('Rooms', '参与的房间') +
      '</h3>' +
      rooms +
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
          badge(a) +
            '<span><b>' +
            esc(a.name) +
            '</b><small>' +
            esc(a.tool) +
            '</small></span><span>' +
            stateText(a.latest) +
            (a.latest?.text ? ' · ' + esc(short(a.latest.text, 36)) : '') +
            '<small>' +
            plural(a.roomIds.size, 'room', '个房间') +
            (a.latest?.at ? ' · ' + time(a.latest.at) : '') +
            '</small></span>' +
            icon('next'),
          'aria-controls="cn-detail" aria-pressed="' + (a.id === view.agent) + '"'
        )
      )
      .join('');
  }
  function showGraph() {
    const selected = model.tasks.get(view.task);
    frame = networkFrame(model, view.page, selected, view.agent);
    view.page = frame.page;
    const active = model.agents.get(view.agent);
    el('nodes').innerHTML = frame.nodes
      .map(a => {
        const related = selected && [selected.from.agentId, selected.to.agentId].includes(a.id);
        const quiet = active && a !== active && !active.peers.has(a.id);
        const count = plural(a.peers.size, 'partner', '个协作伙伴');
        const hub = frame.center === a;
        const hint =
          a.name +
          ' · ' +
          stateText(a.latest) +
          ' · ' +
          count +
          (hub ? t(' · Most direct partners in this view', ' · 当前直接协作伙伴最多') : '');
        return button(
          'agent',
          a.id,
          'cn-node' + (related ? ' cn-related cn-' + tone(selected) : '') + (quiet ? ' cn-quiet' : ''),
          badge(a) +
            '<span class="cn-inside"><strong>' +
            esc(a.name) +
            '</strong><small>' +
            stateText(a.latest) +
            '</small></span>',
          'data-center="' +
            hub +
            '" aria-controls="cn-detail" aria-pressed="' +
            (active === a) +
            '" aria-label="' +
            esc(hint) +
            '" title="' +
            esc(hint) +
            '"'
        );
      })
      .join('');
    const prefixes = frame.edges.map(({ job }) => short(job.title, 4));
    el('links').innerHTML = frame.edges
      .map(({ job: j, count }, index) => {
        const muted = active && j.from.agentId !== active.id && j.to.agentId !== active.id;
        const title =
          who(j.from) +
          ' → ' +
          who(j.to) +
          ' · ' +
          j.title +
          ' · ' +
          stateText(j) +
          ' · #' +
          j.ref +
          (count > 1 ? ' · ' + plural(count, 'task', '项协作') : '');
        const prefix = prefixes[index];
        const caption = prefixes.indexOf(prefix) === prefixes.lastIndexOf(prefix) ? short(j.title, 10) : '#' + j.ref;
        return button(
          'item',
          j.ref,
          'cn-edge cn-' + tone(j) + (muted ? ' cn-quiet' : ''),
          '<span>' + glyph(j) + '<b>' + esc(caption) + '</b>' + (count > 1 ? ' +' + (count - 1) : '') + '</span>',
          'aria-controls="cn-detail" aria-pressed="' +
            (j === selected) +
            '" aria-label="' +
            esc(title) +
            '" title="' +
            esc(title) +
            '"'
        );
      })
      .join('');
    const count = frame.edges.reduce((sum, e) => sum + e.count, 0);
    const total = model.tasks.size;
    el('slice').innerHTML =
      (frame.pages > 1
        ? cmd('prev', '‹', 'cn-page') + (frame.page + 1) + '/' + frame.pages + cmd('next', '›', 'cn-page')
        : '') +
      (total > count
        ? cmd('all', t('All ', '全部 ') + plural(total, 'task', '项交接'))
        : total
          ? plural(total, 'task', '项协作')
          : t('No handoffs yet', '尚无交接'));
    if (frame.pages > 1) {
      for (const dir of ['prev', 'next']) {
        const b = el('slice').querySelector('[data-cmd="' + dir + '"]');
        b.setAttribute('aria-label', dir === 'prev' ? t('Previous page', '上一页') : t('Next page', '下一页'));
      }
    }
    requestDraw();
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
    if (!frame || !el('diagram').getClientRects().length) return;
    const map = el('map'),
      arcs = el('arcs');
    const w = map.clientWidth,
      h = map.clientHeight;
    if (!w || !h) return;
    const { center, outer, edges } = frame;
    const card = el('nodes').lastElementChild;
    if (!card) return;
    const { positions, mid, top, bottom } = networkPositions(frame, w, h, card.offsetWidth, card.offsetHeight);
    const boxes = new Map();
    for (const node of el('nodes').children) {
      const [x, y] = positions.get(node.dataset.agent);
      const hw = node.offsetWidth / 2,
        hh = node.offsetHeight / 2;
      node.style.left = x + 'px';
      node.style.top = y + 'px';
      boxes.set(node.dataset.agent, { x, y, hw, hh, top: y - hh, bottom: y + hh, left: x - hw, right: x + hw });
    }
    arcs.replaceChildren();
    const defs = shape('defs', {});
    arcs.append(defs);
    const gap = 6;
    function route(edge, x1, y1, x2, y2, y, x, direct = false) {
      const key = edge.job.ref;
      const markerId = 'cn-end-' + key;
      const btn = el('links').querySelector('[data-item="' + key + '"]');
      const selected = btn.getAttribute('aria-pressed') === 'true';
      const dim = btn.classList.contains('cn-quiet');
      const stroke = dim ? 'var(--edge)' : getComputedStyle(btn).getPropertyValue('--tone-link').trim();
      const marker = shape('marker', {
        id: markerId,
        orient: 'auto',
        markerUnits: 'userSpaceOnUse',
        refX: 8,
        refY: 5,
        markerWidth: 11,
        markerHeight: 11,
      });
      marker.append(shape('path', { d: 'M1 1L8 5L1 9', fill: 'none', stroke, 'stroke-width': selected ? 2.4 : 1.8 }));
      defs.append(marker);
      const bend = Math.min(18, Math.abs(y1 - y) * 0.7, Math.abs(y2 - y) * 0.7, Math.abs(x2 - x1) * 0.22);
      const d = Math.sign(x2 - x1),
        v = Math.sign(y - y1),
        z = Math.sign(y2 - y);
      const path = direct
        ? 'M' + x1 + ' ' + y1 + 'L' + x2 + ' ' + y2
        : [
            'M',
            x1,
            y1,
            'V',
            y - v * bend,
            'Q',
            x1,
            y,
            x1 + d * bend,
            y,
            'H',
            x2 - d * bend,
            'Q',
            x2,
            y,
            x2,
            y + z * bend,
            'V',
            y2,
          ].join(' ');
      if (selected) arcs.append(shape('path', { d: path, stroke, 'stroke-width': 8, fill: 'none', opacity: 0.12 }));
      const line = shape('path', {
        d: path,
        stroke,
        fill: 'none',
        'stroke-width': dim ? 1.25 : selected ? 2.5 : 1.7,
        'marker-end': 'url(#' + markerId + ')',
      });
      if (edge.job.verified && !selected) line.setAttribute('stroke-dasharray', '4 4');
      const hit = shape('path', {
        d: path,
        stroke: 'transparent',
        fill: 'none',
        'stroke-width': 18,
        'pointer-events': 'stroke',
        'data-item': key,
        cursor: 'pointer',
      });
      arcs.append(line, hit);
      btn.style.left = x + 'px';
      btn.style.top = y + 'px';
      btn.style.maxWidth =
        Math.max(
          50,
          Math.min(
            w * 0.42,
            2 * Math.min(x, w - x) - 8,
            y === mid && frame.center ? (w - card.offsetWidth) / 2 - 12 : outer.length === 3 && y > mid ? w * 0.28 : w
          )
        ) + 'px';
    }
    const hub = center && boxes.get(center.id);
    for (const edge of edges) {
      const a = boxes.get(edge.job.from.agentId),
        b = boxes.get(edge.job.to.agentId);
      if (a === hub || b === hub) {
        const peer = a === hub ? b : a;
        const above = peer.y < hub.y;
        const x = hub.x + Math.sign(peer.x - hub.x) * Math.min(hub.hw * 0.66, w * 0.067);
        const cy = above ? hub.top - gap : hub.bottom + gap,
          oy = above ? peer.bottom + gap : peer.top - gap;
        const points = a === hub ? [x, cy, peer.x, oy] : [peer.x, oy, x, cy];
        route(edge, ...points, (cy + oy) / 2, (peer.x + x) / 2);
      } else if (a.y === b.y) {
        if (Math.abs(a.x - b.x) - a.hw - b.hw < 147) {
          const up = a.y < mid;
          const y = up ? a.top - gap : a.bottom + gap;
          route(edge, a.x, y, b.x, y, up ? 29 : h - 29, w / 2);
        } else {
          const dir = Math.sign(b.x - a.x);
          route(edge, a.x + dir * (a.hw + gap), a.y, b.x - dir * (b.hw + gap), b.y, a.y, w / 2, true);
        }
      } else {
        // Keep side paths on a different port from the hub spokes. Labels
        // on a narrow screen use the free space beside the middle card.
        const direction = Math.sign(b.y - a.y);
        const upper = a.y < b.y ? a : b;
        const lower = a.y < b.y ? b : a;
        if (outer.length === 2 && center) {
          const x = lower.x + lower.hw * 0.52;
          const start = [upper.right + gap, top],
            end = [x, lower.top - gap];
          const points = a === upper ? [...start, ...end] : [...end, ...start];
          route(edge, ...points, top, lower.x);
        } else {
          const side = upper.x < w / 2 ? -1 : 1;
          const port = node => node.x + (hub ? side * node.hw * 0.58 : 0);
          const y = outer.length === 3 ? (mid + bottom) / 2 : mid;
          const x = hub ? Math.min(w * 0.22, hub.left / 2) : w / 2;
          route(
            edge,
            port(a),
            a.y + direction * (a.hh + gap),
            port(b),
            b.y - direction * (b.hh + gap),
            y,
            side < 0 ? x : w - x
          );
        }
      }
    }
  }

  function showActivity() {
    const jobs = [...model.tasks.values()];
    if (!jobs.length) return el('activity').replaceChildren();
    const latest = jobs[0];
    const title = t('Recent handoffs', '最近交接');
    const last = who(latest.history.length > 1 ? latest.to : latest.from) + ' · ' + short(latest.title, 24);
    el('activity').innerHTML =
      button(
        'cmd',
        'activity',
        'cn-last',
        '<span>' + title + icon('chevron-down') + '</span><span class="cn-meta">' + clock(latest.at) + esc(last) + '</span>',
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
    const job = model.tasks.get(view.task);
    const title = agent ? agent.name : job.title;
    el('space').dataset.mobile = view.mobile ? 'open' : 'closed';
    el('detail').innerHTML =
      cmd('back', '‹ ' + t('Back to network', '返回网络'), 'cn-detail-back cn-back') +
      (agent ? agentDetail(agent) : taskDetail(job));
    el('peek').innerHTML = cmd(
      'detail',
      '<span><b>' +
        esc(short(title, 35)) +
        '</b><small>' +
        (agent ? stateText(agent.latest) : stateText(job) + ' · ' + esc(who(job.from)) + ' → ' + esc(who(job.to))) +
        '</small></span>' +
        icon('next'),
      'cn-smallrow'
    );
    el('announce').textContent = title;
  }

  function hideData(content) {
    el('empty').hidden = false;
    el('empty').innerHTML = content;
    el('space').hidden = el('layout').hidden = true;
    for (const id of ['nodes', 'links', 'arcs', 'slice', 'list', 'peek', 'activity', 'detail', 'announce'])
      el(id).replaceChildren();
    frame = null;
  }

  function render(keepScroll = false) {
    const roomsTab = view.tab === 'rooms';
    el('main').hidden = roomsTab;
    $('humanRoomPanel').hidden = !roomsTab;
    for (const b of mount.querySelectorAll('[data-nav]')) b.setAttribute('aria-pressed', String(b.dataset.nav === view.tab));
    if (roomsTab) {
      // Discard hidden content too, including any membership since revoked.
      hideData('');
      el('overview').replaceChildren();
      return;
    }
    if (!model) return;
    const { order, tasks, blocked, rooms, truncated } = model;
    const totals = plural(order.length, 'Agent', '个 Agent') + ' · ' + plural(rooms.size, 'room', '个房间');
    const status = blocked.length
      ? cmd('blocked', icon('pause') + blocked.length + t(' blocked', ' 项受阻'), 'cn-alert')
      : '';
    el('overview').innerHTML =
      '<span class="cn-counts">' +
      totals +
      '</span>' +
      status +
      (truncated ? '<span class="cn-meta">' + t('Latest ', '最近 ') + plural(tasks.size, 'task', '项交接') + '</span>' : '');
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
    if (!model.agents.has(view.agent) && !tasks.has(view.task)) {
      const first = blocked[0] || [...tasks.values()].find(j => j.pair) || tasks.values().next().value;
      view.task = first?.ref || null;
      view.agent = first ? '' : order[0].id;
      view.mobile = false;
    }
    const active = document.activeElement;
    const focusKey =
      active && mount.contains(active) ? ['item', 'agent', 'cmd', 'openRoom'].find(k => active.dataset[k]) : null;
    const scroll = keepScroll ? el('detail').scrollTop : 0;
    el('empty').hidden = true;
    el('space').hidden = el('layout').hidden = false;
    el('diagram').hidden = view.mode !== 'graph';
    el('list').hidden = view.mode !== 'list';
    for (const b of el('layout').children) b.setAttribute('aria-pressed', String(b.dataset.layout === view.mode));
    if (view.mode === 'graph') {
      el('list').replaceChildren();
      showGraph();
    } else {
      frame = null;
      for (const id of ['nodes', 'links', 'arcs', 'slice']) el(id).replaceChildren();
      showList();
    }
    const expanded = keepScroll
      ? [...el('detail').querySelectorAll('details[open]')].map(node => node.querySelector('summary').textContent)
      : [];
    showDetail();
    for (const node of el('detail').querySelectorAll('details')) {
      if (expanded.includes(node.querySelector('summary').textContent)) node.open = true;
    }
    showActivity();
    el('detail').scrollTop = scroll;
    if (focusKey && !active.isConnected) {
      const next = [...mount.querySelectorAll('button')].find(
        b => b.dataset[focusKey] === active.dataset[focusKey] && b.getClientRects().length
      );
      next?.focus({ preventScroll: true });
    }
  }

  function choose(item, agent) {
    if (!model || (!model.tasks.has(item) && !model.agents.has(agent))) return;
    view.task = item;
    view.agent = agent;
    view.mobile = true;
    render();
    const detail = el('detail');
    if (detail.getBoundingClientRect().top < 0 || detail.getBoundingClientRect().top > window.innerHeight / 2) {
      el('space').scrollIntoView({ block: 'start' });
    }
    if (mount.clientWidth <= 675 && el('detail').getClientRects().length) {
      el('detail').querySelector('button').focus({ preventScroll: true });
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
      link = { message: t('Link expired. Request a new link on the device.', '关联链接已过期，请在那台设备重新生成。') };
      showLink();
    };
    if (expiresIn <= 0 && !pending.busy) return expire();
    expiryTimer = setTimeout(expire, Math.max(1, expiresIn));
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
    confirm.textContent = t('Link selected', '确认关联') + ' (' + link.selected.size + '/' + link.info.members.length + ')';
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
    now.busy = true;
    if (commit) el('confirm').textContent = t('Linking…', '正在关联…');
    try {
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
              (info.linked < now.selected.size ? t(' Some sessions are no longer available.', '部分会话已不可用。') : '')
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

  async function refresh(force = false) {
    const generation = version;
    if (!current(generation) || document.hidden || (loading && !force)) return;
    clearTimeout(timer);
    const request = {};
    loading = request;
    try {
      const data = await humanRequest('human/network');
      if (!current(generation) || request !== loading) return;
      const fingerprint = JSON.stringify({ ...data, asOf: undefined });
      if (seen === fingerprint && model) {
        for (const stamp of mount.querySelectorAll('time[datetime]')) stamp.textContent = relTime(stamp.dateTime);
        return;
      }
      person.rooms = data.rooms;
      renderHumanRooms();
      model = networkModel(data);
      seen = fingerprint;
      render(true);
    } catch (error) {
      if (!current(generation) || request !== loading) return;
      model = null;
      seen = '';
      el('overview').replaceChildren();
      hideData(
        '<h2>' +
          t('Network unavailable', '暂时无法读取协作数据') +
          '</h2><p>' +
          esc(error.message) +
          '</p>' +
          cmd('retry', icon('refresh') + t('Retry', '重试'), 'cn-primary')
      );
    } finally {
      if (current(generation) && request === loading) {
        loading = false;
        timer = setTimeout(refresh, 15000);
      }
    }
  }
  function open() {
    if (!person) return;
    if (owner && owner !== person.id) close();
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
    void refresh();
  }
  function close() {
    version++;
    clearTimeout(timer);
    cancelAnimationFrame(drawId);
    view = initial();
    owner = link = model = frame = null;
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
    if (d.openRoom) return humanAction(() => enterHumanRoom(d.openRoom));
    if (d.nav || d.cmd === 'rooms') {
      view.tab = d.nav || 'rooms';
      view.mobile = false;
      if (view.tab === 'network' && !model) {
        hideData('<span>' + t('Loading collaboration data…', '正在读取协作数据…') + '</span>');
      }
      render();
      if (view.tab === 'network') void refresh();
      return;
    }
    if (d.layout) {
      view.mode = d.layout;
      view.mobile = false;
      return render();
    }
    if (d.agent) return choose(null, d.agent);
    if (d.item) return choose(Number(d.item), '');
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
        link = null;
        return showLink();
      case 'retry':
        return refresh();
      case 'detail':
        return choose(view.task, view.agent);
      case 'back':
        view.mobile = false;
        render();
        el('space').scrollIntoView({ block: 'nearest' });
        break;
      case 'blocked': {
        const items = model.blocked,
          index = items.findIndex(j => j.ref === view.task);
        return choose(items[(index + 1) % items.length].ref, '');
      }
      case 'prev':
      case 'next': {
        view.page = (frame.page + (d.cmd === 'next' ? 1 : -1) + frame.pages) % frame.pages;
        const next = networkFrame(model, view.page);
        view.agent = next.outer[0].id;
        view.task = null;
        view.mobile = false;
        return render();
      }
      case 'activity':
      case 'all':
        view.feed = d.cmd === 'all' || !view.feed;
        showActivity();
        el('activity').querySelector('button')?.focus({ preventScroll: true });
        if (d.cmd === 'all') el('activity').scrollIntoView({ block: 'start' });
        break;
    }
  });
  new ResizeObserver(requestDraw).observe(el('map'));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(timer);
    else if (owner) void refresh();
  });
  window.addEventListener('storage', e => {
    if (owner && (e.key === 'concord_person' || e.key === null) && localStorage.getItem('concord_person') !== owner) {
      close();
      location.reload();
    }
  });
  return { open, close };
}
