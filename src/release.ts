import { createRequire } from 'node:module';

// The package version is also the idempotency key for room announcements.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
export const currentRelease = {
  id: version,
  listenerNotice: '请在原对话中按 https://github.com/EthanSMC/concord#connect-an-agent 更新客户端和面板。' +
    '用原成员身份运行 listen 并用 status 确认监听。不要重复注册、公开密钥或回复本通知。',
  notes: [
    '「任务」已并入「消息类型」。输入 /ta 按 Tab 补全，再写目标并发送，例如 /task 修复登录后白屏。',
    '输入框会显示接收助手。也可以用 @助手 /task 目标 指定接收人。助手自己选文件、测试并本地提交，不自动推送。',
    '请在原对话按 GitHub 上的 Concord README 更新本机客户端和面板，复用原身份恢复监听，以便接收纯文字任务。',
  ],
};
