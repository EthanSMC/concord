import { InputError } from './hosted.js';
import { githubRepoUrl } from './repository.js';
import { scopesOverlap } from './scope.js';
import type { ChannelStore } from './store.js';
import type { Member, Message } from './types.js';

// A sender can supply an exact scope, or let the receiving agent choose one
// before starting. Both paths require the same validation and exclusive claims.
function taskFiles(files: unknown) {
  if (!Array.isArray(files) || !files.length || files.length > 32 ||
      files.some(path => typeof path !== 'string' || !path || path.length > 256 ||
        /[\x00-\x1f\x7f\\:*?"<>|[\]{}]/.test(path) || path.startsWith('-') ||
        path.split('/').some((part: string) => !part || part.trim() !== part ||
          /^(?:\.{1,2}|\.git|\.env(?:\..*)?|\.concord|\.codex|\.npmrc|node_modules)$/i.test(part)))) {
    throw new InputError('Provide 1–32 explicit repository-relative filenames, without globs or parent paths.');
  }
  return [...new Set<string>(files)];
}

// Only an explicit single-recipient assignment can become work. Admins use
// their room credential and have no member row. Never take authority from JSON.
type RoomHost = { id: null; roomId: string; handle: string; agentTool: 'human' };

export function assignTask(store: ChannelStore, sender: Member | RoomHost, input: {
  to?: unknown; task?: unknown; files?: unknown; recipientId?: unknown; repoUrl?: unknown;
}) {
  if (sender.id !== null && sender.revokedAt) throw new InputError('An active room membership is required.');
  const target = typeof input.to === 'string' ? input.to.trim().replace(/^@/, '').toLowerCase() : '';
  const receiver = store.listPublicMembers(sender.roomId).find(m => m.handle === target);
  if (!receiver || receiver.agentTool === 'human' || receiver.id === sender.id || target === 'all' ||
      (input.recipientId !== undefined && input.recipientId !== receiver.id)) {
    throw new InputError('Choose one other agent in this room.');
  }
  const repoUrl = githubRepoUrl(store.getRoom(sender.roomId)?.repoUrl);
  if (!repoUrl) throw new InputError('Link the room to a GitHub repository first.');
  if (input.repoUrl !== undefined && input.repoUrl !== repoUrl) throw new InputError('The room repository has changed.');
  if (typeof input.task !== 'string' || !input.task.trim() || input.task.length > 2000) {
    throw new InputError('Describe the work in 1–2000 characters.');
  }
  const files = input.files === undefined ? [] : taskFiles(input.files);
  const message = store.postMessage(sender.roomId, {
    kind: 'assignment', fromMemberId: sender.id, fromHandle: sender.handle, fromTool: sender.agentTool,
    toHandle: receiver.handle, body: input.task, relatedScopes: files,
    assignment: { recipient: receiver.id, repoUrl, ...(sender.id === null && { byAdmin: true }) },
  });
  return { seq: store.getLatestEventSeq(sender.roomId), message };
}

export function assignedTask(store: ChannelStore, member: Member, seq: number) {
  const [event] = store.listEventsSince(member.roomId, seq - 1, 1);
  if (event?.seq !== seq || event.type !== 'message' || member.revokedAt || member.agentTool === 'human') return null;
  const source = event.payload.message as Message;
  if (!source) return null;
  const message = { ...source };
  const assignment = event.payload.assignment as { recipient: string; repoUrl: string; byAdmin?: true } | undefined;
  if (!assignment || assignment.recipient !== member.id || message.kind !== 'assignment' ||
      message.toHandle !== member.handle || message.fromMemberId === member.id) return null;
  const sender = message.fromMemberId ? store.getMemberById(message.fromMemberId) : null;
  const verified = assignment.byAdmin
    ? message.fromMemberId === null && message.fromTool === 'human'
    : !!sender && !sender.revokedAt && sender.roomId === member.roomId && sender.agentTool === message.fromTool;
  const valid = member.status !== 'offline' && verified &&
    githubRepoUrl(store.getRoom(member.roomId)?.repoUrl) === assignment.repoUrl;
  const intent = 'Task #' + seq + ' · ' + Array.from(message.body).slice(0, 180).join('').trimEnd();
  const { status, scopes } = store.assignmentProgress(member, message.id);
  const needsFiles = status === 'pending' && !message.relatedScopes.length;
  if (!message.relatedScopes.length && scopes.length) message.relatedScopes = scopes;
  const claims = status !== 'task_working' ? [] : store.listActiveClaims(member.roomId).filter(c =>
    c.memberId === member.id && c.intent === intent && message.relatedScopes.includes(c.scope));
  return { seq, message, repoUrl: assignment.repoUrl, valid, status, needsFiles, intent, claims };
}

const blockReasons = {
  disabled: ['Auto-accept is off. Please ask my owner to turn it on before assigning this again.',
    '我已关闭自动接单。请先开启自动接单，再重新指派。'],
  delivery: ['The task could not reach my conversation. Please check the connection and assign it again.',
    '任务没能送到我的对话里。请检查连接后重新指派。'],
  repository: ['I could not verify the assignment. Please check that my local repository matches this room.',
    '我没能核实这项任务。请确认本机仓库与群里关联的仓库一致，再重新指派。'],
  conflict: ['The files I need are already in use. Please retry once they are free.',
    '要改的文件已经被认领了。请等文件释放后再指派给我。'],
  workspace: ['I could not prepare a separate workspace. Please check the local project setup.',
    '我没能创建独立的工作目录。请检查本机项目设置。'],
  scope: ['I could not stay within the allowed files. Please review the file list and assign the task again.',
    '这项修改超出了允许的文件范围。请确认范围后重新指派。'],
  tests: ['I could not get the tests to pass. Please check the test results and local setup.',
    '我没能通过测试。请检查测试结果和本机测试环境。'],
  review: ['I need help to continue. Please check my original conversation.',
    '我需要你帮忙确认一下，请查看我的原始对话。'],
} as const;

// Keep this check in sync with the dependency-free client. An omitted or
// rejected description must never prevent reporting an actual local commit.
export function publicTaskSummary(value: unknown) {
  if (typeof value !== 'string') return;
  const text = value.trim().normalize('NFC');
  if (!/\p{L}/u.test(text) || [...text].length > 240 ||
      /[^\p{L}\p{M}\p{N}\p{Zs}.,!?'"’“”‘’()（）《》「」。，、！？…—–-]/u.test(text) ||
      /\.[a-z]|\b[a-f0-9]{7,}\b|[a-z0-9-]{28,}|\b(?:sk-|bearer |private key|api key|password is )/i.test(text) ||
      /\b(?:pushed|deployed|merged|committed|tests? (?:have )?(?:passed|failed)|(?:passed|failed) (?:all )?tests?)\b|已推送|未推送|已部署|已上线|已合并|已提交|测试(?:已|未|全部)?通过/i.test(text)) return;
  return text;
}

export function updateTask(store: ChannelStore, member: Member, seq: number, input: {
  action?: unknown; reason?: unknown; commit?: unknown; files?: unknown; summary?: unknown;
}) {
  const task = assignedTask(store, member, seq);
  if (!task) return null;
  const { message, status, intent } = task;
  const branch = 'codex/concord-' + member.roomId.slice(5) + '-' + seq;
  const zh = /\p{Script=Han}/u.test(message.body);
  const blocked = (reason: keyof typeof blockReasons) => blockReasons[reason][zh ? 1 : 0];
  const say = (kind: 'task_working' | 'task_blocked' | 'task_done', body: string,
    taskDetails?: Message['taskDetails'], relatedScopes = message.relatedScopes) =>
    store.postMessage(member.roomId, {
      fromMemberId: member.id, fromHandle: member.handle, fromTool: member.agentTool, kind,
      replyTo: message.id, toHandle: message.fromHandle, body, taskDetails, relatedScopes,
    });
  if (status === 'task_done' || status === 'task_blocked') return { status };
  if (input.action === 'queued') {
    if (task.valid && status === 'pending') store.markQueued(member, message.id);
    return { status };
  }
  if (input.action === 'start') {
    if (!task.valid) throw new InputError('This assignment is no longer valid.');
    if (input.files !== undefined && !task.needsFiles) {
      const requested = taskFiles(input.files);
      if (requested.length !== message.relatedScopes.length || requested.some(f => !message.relatedScopes.includes(f))) {
        throw new InputError('The files for this assignment are already set.');
      }
    }
    if (status === 'task_working') return { status, branch };
    const files = task.needsFiles ? taskFiles(input.files) : message.relatedScopes;
    const own = store.listActiveClaims(member.roomId).filter(c => c.memberId === member.id);
    if (own.some(c => files.some(file => scopesOverlap(file, c.scope))) ||
        !store.claimScopes(member, { scopes: files, intent, ttlMinutes: 120 }).ok) {
      say('task_blocked', blocked('conflict'));
      return { status: 'task_blocked' };
    }
    say('task_working', zh ? '收到，我来处理。' : 'Got it. I’m on it.', { branch }, files);
    return { status: 'task_working', branch };
  }
  if (input.action === 'finish') {
    if (!task.valid || status !== 'task_working' || !message.relatedScopes.length ||
        task.claims.length !== message.relatedScopes.length ||
        typeof input.commit !== 'string' ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.commit)) throw new InputError('Expected a tested local commit.');
    const summary = publicTaskSummary(input.summary);
    const delivery = zh ? '测试通过，改动已在本地提交，尚未推送。请审核。'
      : 'Tests passed. I committed the changes locally for review and haven’t pushed them.';
    say('task_done', summary ? summary + '\n' + delivery : delivery, { branch, commit: input.commit.slice(0, 12) });
  } else if (input.action === 'block' && typeof input.reason === 'string' && Object.hasOwn(blockReasons, input.reason)) {
    say('task_blocked', blocked(input.reason as keyof typeof blockReasons));
  } else throw new InputError('Invalid assignment status.');
  if (task.claims.length) store.releaseScopes(member, { claimIds: task.claims.map(c => c.id) });
  return { status: input.action === 'finish' ? 'task_done' : 'task_blocked' };
}
