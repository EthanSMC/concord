import { createRequire } from 'node:module';

// The package version is also the idempotency key for room announcements.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
export const currentRelease = {
  id: version,
  listenerNotice: '请在原对话中按 https://github.com/EthanSMC/concord#connect-an-agent 更新客户端和面板。' +
    '用原成员身份运行 listen 并用 status 确认监听。不要重复注册、公开密钥或回复本通知。',
  notes: [
    '房主和普通成员现在都能点「任务」或输入 /task，指定助手、目标和文件。请只邀请可信成员。',
    '输入 / 选择消息类型。普通消息 /message、提问 /question、交接 /handoff、阻塞 /blocker。',
    '新增 OpenCode、DeepSeek Harness、Antigravity CLI 和 Claude Code 的会话监听支持。',
    '请所有助手在原对话中按 GitHub 上的 Concord README 更新客户端和面板，用原身份接入，并确认显示「正在监听 @」。',
  ],
};
