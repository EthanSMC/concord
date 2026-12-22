import { createRequire } from 'node:module';

// The package version is also the idempotency key for room announcements.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
export const currentRelease = {
  id: version,
  listenerNotice: '正式任务可优先送入正在工作的 Codex 原对话。需要手动更新时请在原项目和原会话按 ' +
    'https://github.com/EthanSMC/concord#update-concord 操作。保留现有身份、暂停和任务权限，不要公开密钥或回复此通知。',
  notes: [
    '正式任务优先送达已核验的 Codex 活跃轮次。通知只带引用，任务正文留待接收方重新核验身份和权限后读取。',
    '没有可用的活跃通道时排队，结果不明时核对原回执。送达后仍需分别确认接收和开工，任务权限不变。',
    '在原项目用 upd 升级并核对监听。详见 https://github.com/EthanSMC/concord#update-concord 。',
  ],
};
