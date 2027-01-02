import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// This validates the recorded results. Reviewers still have to verify that
// every changed feature is listed and that the three interviews were separate.
function table(text: string) {
  return text.split(/\r?\n/).filter(line => line.startsWith('|')).slice(2)
    .map(line => line.split('|').slice(1, -1).map(cell => cell.trim()));
}

function votes(rows: string[][]) {
  assert.equal(rows.length, 3, 'Require three responses for this revision');
  const reviewers = new Set<string>();
  let approvals = 0;
  for (const [reviewer, adoption, workflow, reason] of rows) {
    assert.ok(reviewer && !reviewers.has(reviewer), 'Require distinct reviewers');
    reviewers.add(reviewer);
    assert.ok(reason, 'Missing customer feedback');
    for (const answer of [adoption, workflow]) {
      assert.ok(['愿意', '有条件', '不愿意'].includes(answer), 'Record an explicit answer on each question');
    }
    if (adoption === '愿意' && workflow === '愿意') approvals++;
  }
  return approvals;
}

test('feature and workflow must both be accepted by the same two customers', () => {
  const row = (id: string, a = '愿意', b = '愿意') => [id, a, b, 'feedback'];
  assert.equal(votes([row('A'), row('B'), row('C', '有条件')]), 2);
  assert.equal(votes([row('A'), row('B', '不愿意'), row('C', '愿意', '有条件')]), 1);
  assert.throws(() => votes([row('A'), row('B')]), /three/);
  assert.throws(() => votes([row('A'), row('B'), row('B')]), /distinct/);
  assert.throws(() => votes([row('A'), row('B'), row('C', '')]), /explicit/);
});

test('customer review register agrees with the ballots and only approved revisions enter implementation', () => {
  const file = readFileSync(new URL('../docs/agent-customer-reviews.md', import.meta.url), 'utf8');
  const [summary, ...details] = file.split(/^## /m);
  const records = table(summary);
  assert.ok(records.length > 0);
  assert.equal(records.length, details.length);
  const ids = new Set();
  const implemented = new Set();
  for (const [id, name, score, decision, scope] of records) {
    assert.ok(id && !ids.has(id), 'Expected a unique feature revision');
    ids.add(id);
    const detail = details.find(s => s.split(/\r?\n/, 1)[0] === id + '　' + name);
    assert.ok(detail, 'Missing review details for ' + id);
    const count = votes(table(detail));
    assert.equal(score, count + '/3', id);
    assert.equal(decision, count >= 2 ? '通过' : '待改', id);
    assert.ok(['设计记录', '前轮实现', '本轮实现'].includes(scope), id);
    if (scope !== '设计记录') {
      assert.ok(count >= 2, 'Unapproved feature: ' + id);
      implemented.add(id);
    }
  }
  for (const id of ['F90.hourly.2', 'F02.3', 'F05.2', 'F15', 'F03.3', 'F03.4', 'F04.2', 'F04.3', 'F04.4', 'F04.6',
    'F03.6', 'F03.7', 'F04.7', 'F04.9', 'F04.10', 'F16.3', 'F03.8', 'F03.9', 'F04.11', 'F16.4', 'F16.5',
    'F21', 'F22.2', 'F03.10', 'F24', 'F25.2', 'F26', 'F27', 'F28', 'F29.3', 'F30', 'F31', 'F32', 'F33',
    'F34', 'F35.2', 'F36', 'F39', 'F40', 'F41', 'F42', 'F43.5', 'F44.2', 'F45', 'F46', 'F47', 'F48', 'F49', 'F50', 'F51', 'F52.2', 'F53', 'F54', 'F55', 'F56', 'F57', 'F58', 'F59', 'F60', 'F61', 'F62', 'F63', 'F64', 'F65', 'F66',
    'F67.owner', 'F68.room.2', 'F68.room.3', 'F83.receipt', 'F69.chat', 'F70.receipt', 'F69.chat.2', 'F70.receipt.2', 'F91.availability', 'F92.dispatch', 'F84.identity', 'F85.recovery', 'F86.discover', 'F88.live', 'F93.proposal', 'qa32.2', 'F90.observe.2', 'F87.admit', 'F94.delivery', 'external.chat.1', 'external.peer.1', 'F95.join', 'F96.dsh', 'F97.help',
    'F98.wake.A1', 'F99.rework.B1', 'F100.panel.C1', 'F98.refresh.1', 'F98.refresh.2', 'F101.relay.1',
    'F101.lookup.1', 'F101.resume.1', 'F101.delivery.2', 'F102.queue.1', 'F103.plan.1', 'F104.flow.1', 'F105.owner.1', 'F106.activity.1', 'F107.persona.1', 'F108.room.1', 'F109.history.1', 'F110.find.1', 'F111.title.1',
    'F112.capacity.1', 'F109.history.2', 'F110.find.2', 'F111.title.2', 'F108.room.2',
    'F113.entry.1',
    'F114.unread.1',
    'F116.auto.1', 'F117.mention.1', 'F118.assign.1', 'F119.identity.4', 'F120.device.1', 'F121.reassignment.1', 'F122.target.1', 'F115.tool.2','F123.reentry.1','F124.fastroom.1','F125.status.1','F126.approved.1','F127.recheck.1','F128.quiet.1','F129.resolved.1','F130.replan.1','F131.direct.1','F132.timeout.1','F133.verify.1','F128.quiet.2',
    'F134.bind.1', 'F135.reply.1', 'F136.task.1', 'F137.owner.1', 'F138.status.1', 'F138.status.2',
    'F139.direct.1', 'F140.local.1', 'F141.remote.1',
    'F141.remote.2', 'F142.poll.1', 'F143.resume.1',
    'F141.remote.3', 'F143.resume.2', 'F144.read.1',
    'F141.remote.4', 'F144.read.2', 'F144.read.3', 'F145.env.3']) {
    assert.ok(implemented.has(id), 'Missing release record for ' + id);
  }
});
