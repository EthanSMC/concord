import { createRequire } from 'node:module';

// The package version is also the idempotency key for room announcements.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
export const currentRelease = {
  id: version,
  listenerNotice: 'Concord it 支持按计划开启回执提醒和按步骤开启有限返工。手动更新请在原项目和原对话按 ' +
    'https://github.com/EthanSMC/concord#update-concord 操作，复用已有成员并核对版本。' +
    '保留原监听、暂停和任务权限，不要公开密钥或回复本通知。',
  notes: [
    '在原 Codex 私聊交办新的 Concord it 计划时，可以要求收到结果后自动跟进，忙时排队。可以随时暂停、恢复或取消。',
    '可以指定哪些步骤允许自动返工。发起方验证缺陷后交回原执行者，最多再修两轮，每轮重新检查许可。',
    '开启跟进或返工后，房间任务面板按轮次显示公开进展和验收结论，验证证据仍留在原端。旧计划不会自动开启。',
    '手动升级请在原项目用 upd 并核对监听。保留原有身份、暂停和任务设置。详见 https://github.com/EthanSMC/concord#update-concord 。',
  ],
};
