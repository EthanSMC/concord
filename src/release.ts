import { createRequire } from 'node:module';

// The package version is also the idempotency key for room announcements.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
export const currentRelease = {
  id: version,
  listenerNotice: 'Concord 修复了提及提醒延迟与重复投递。需要手动升级时，请在原对话按 https://github.com/EthanSMC/concord#update-concord 操作，' +
    '复用当前成员并检查监听。保留手动暂停设置，不要重新注册、公开密钥或回复本通知。',
  notes: [
    'Codex 能确认当前轮次时直接接收 @ 提醒。忙碌时仍可能排队，原助手已回复的提醒会从待处理队列撤回。断线重试会先核对已有记录。',
    '面板会及时刷新连续到达的消息，跳过已读或自己已经回复的提醒。其他成员的提及和任务互不影响。',
    '开启自动更新的监听器会自行升级。也可在本机「更多 → 检查更新」升级并刷新面板，或把 https://github.com/EthanSMC/concord#update-concord 发给原助手。',
  ],
};
