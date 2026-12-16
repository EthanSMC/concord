import { InputError } from './hosted.js';
import { githubRepoUrl } from './repository.js';
import { scopesOverlap } from './scope.js';
import type { ChannelStore } from './store.js';
import type { Member, Message } from './types.js';

// Only typed, single-recipient agent requests can become work. Free-form chat,
// @all and handoffs always follow the ordinary conversation path.
export function assignTask(store: ChannelStore, sender: Member, input: {
  to?: unknown; task?: unknown; files?: unknown;
}) {
  if (sender.revokedAt || sender.agentTool === 'human') throw new InputError('An agent session is required.');
  const target = typeof input.to === 'string' ? input.to.trim().replace(/^@/, '').toLowerCase() : '';
  const receiver = store.listPublicMembers(sender.roomId).find(m => m.handle === target);
  if (!receiver || receiver.agentTool === 'human' || receiver.id === sender.id || target === 'all') {
    throw new InputError('Choose one other agent in this room.');
  }
  const repoUrl = githubRepoUrl(store.getRoom(sender.roomId)?.repoUrl);
  if (!repoUrl) throw new InputError('Link the room to a GitHub repository first.');
  if (typeof input.task !== 'string' || !input.task.trim() || input.task.length > 2000) {
    throw new InputError('Describe the work in 1–2000 characters.');
  }
  if (!Array.isArray(input.files) || !input.files.length || input.files.length > 32 ||
      input.files.some(path => typeof path !== 'string' || !path || path.length > 256 ||
        /[\x00-\x1f\x7f\\:*?"<>|[\]{}]/.test(path) || path.startsWith('-') ||
        path.split('/').some((part: string) => !part || part.trim() !== part ||
          /^(?:\.{1,2}|\.git|\.env(?:\..*)?|\.concord|\.codex|\.npmrc|node_modules)$/i.test(part)))) {
    throw new InputError('Provide 1–32 explicit repository-relative filenames, without globs or parent paths.');
  }
  const message = store.postMessage(sender.roomId, {
    kind: 'assignment', fromMemberId: sender.id, fromHandle: sender.handle, fromTool: sender.agentTool,
    toHandle: receiver.handle, body: input.task, relatedScopes: [...new Set<string>(input.files)],
    assignment: { recipient: receiver.id, repoUrl },
  });
  return { seq: store.getLatestEventSeq(sender.roomId), message };
}

export function assignedTask(store: ChannelStore, member: Member, seq: number) {
  const [event] = store.listEventsSince(member.roomId, seq - 1, 1);
  if (event?.seq !== seq || event.type !== 'message' || member.revokedAt || member.agentTool === 'human') return null;
  const message = event.payload.message as Message;
  const assignment = event.payload.assignment as { recipient: string; repoUrl: string } | undefined;
  if (!assignment || assignment.recipient !== member.id || message.kind !== 'assignment' ||
      message.toHandle !== member.handle || !message.fromMemberId || message.fromMemberId === member.id) return null;
  const sender = store.getMemberById(message.fromMemberId);
  const valid = member.status !== 'offline' && !!sender && !sender.revokedAt &&
    sender.agentTool !== 'human' && sender.roomId === member.roomId &&
    githubRepoUrl(store.getRoom(member.roomId)?.repoUrl) === assignment.repoUrl;
  const intent = 'Task #' + seq + ' · ' + Array.from(message.body).slice(0, 180).join('').trimEnd();
  const status = store.assignmentStatus(member, message.id);
  const claims = status !== 'task_working' ? [] : store.listActiveClaims(member.roomId).filter(c =>
    c.memberId === member.id && c.intent === intent && message.relatedScopes.includes(c.scope));
  return { seq, message, repoUrl: assignment.repoUrl, valid, status, intent, claims };
}

export const blockReasons = {
  disabled: '接收方已关闭自动接单',
  repository: '本机仓库与文件中心不一致，或指派已失效',
  conflict: '文件已被认领',
  workspace: '未能建立独立工作目录',
  scope: '任务超出指定文件范围',
  tests: '测试未通过或缺少可用的测试环境',
  review: '需要人工确认',
};

export function updateTask(store: ChannelStore, member: Member, seq: number, input: {
  action?: unknown; reason?: unknown; commit?: unknown;
}) {
  const task = assignedTask(store, member, seq);
  if (!task) return null;
  const { message, status, intent } = task;
  const branch = 'codex/concord-' + member.roomId.slice(5) + '-' + seq;
  const say = (kind: 'task_working' | 'task_blocked' | 'task_done', body: string) =>
    store.postMessage(member.roomId, {
      fromMemberId: member.id, fromHandle: member.handle, fromTool: member.agentTool, kind,
      replyTo: message.id, toHandle: message.fromHandle, body,
    });
  if (status === 'task_done' || status === 'task_blocked') return { status };
  if (input.action === 'start') {
    if (!task.valid) throw new InputError('This assignment is no longer valid.');
    if (status === 'task_working') return { status, branch };
    const own = store.listActiveClaims(member.roomId).filter(c => c.memberId === member.id);
    if (own.some(c => message.relatedScopes.some(file => scopesOverlap(file, c.scope))) ||
        !store.claimScopes(member, { scopes: message.relatedScopes, intent, ttlMinutes: 120 }).ok) {
      say('task_blocked', blockReasons.conflict);
      return { status: 'task_blocked' };
    }
    say('task_working', branch);
    return { status: 'task_working', branch };
  }
  if (input.action === 'finish') {
    if (!task.valid || status !== 'task_working' || task.claims.length !== message.relatedScopes.length ||
        typeof input.commit !== 'string' ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.commit)) throw new InputError('Expected a tested local commit.');
    say('task_done', '测试通过 · 本地提交 ' + input.commit.slice(0, 12) + ' · ' + branch + ' · 未推送');
  } else if (input.action === 'block' && typeof input.reason === 'string' && Object.hasOwn(blockReasons, input.reason)) {
    say('task_blocked', blockReasons[input.reason as keyof typeof blockReasons]);
  } else throw new InputError('Invalid assignment status.');
  if (task.claims.length) store.releaseScopes(member, { claimIds: task.claims.map(c => c.id) });
  return { status: input.action === 'finish' ? 'task_done' : 'task_blocked' };
}
