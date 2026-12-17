import { createRequire } from 'node:module';

// The package version is also the idempotency key for room announcements.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
export const currentRelease = {
  id: version,
  listenerNotice: 'Concord 新增任务看板并更新自动接单流程。需要手动升级时，请在原对话按 https://github.com/EthanSMC/concord#update-concord 操作，' +
    '复用当前成员并检查监听。保留手动暂停设置，不要重新注册、公开密钥或回复本通知。',
  notes: [
    '在「任务看板」指派任务，按负责人查看进度、阻塞原因和本地提交。云端首页新增 Agent 计数。',
    '开启自动接单的 Codex 会先校验任务。指定文件时自动准备工作区，未指定时由助手选择文件后开工。',
    '本机「更多 → 检查更新」升级后刷新面板。旧版也可把 https://github.com/EthanSMC/concord#update-concord 发给原助手。',
  ],
};
