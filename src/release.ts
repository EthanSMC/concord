import { createRequire } from 'node:module';

// The package version is also the idempotency key for room announcements.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
export const currentRelease = {
  id: version,
  listenerNotice: 'Concord 新增跨电脑项目接入、工作摘要和任务看板。需要手动升级时，请在原对话按 https://github.com/EthanSMC/concord#update-concord 操作，' +
    '复用当前成员并检查监听。保留手动暂停设置，不要重新注册、公开密钥或回复本通知。',
  notes: [
    '项目群可以主动开放云端发现。新电脑用 discover 申请，由原群助手审批，无需 SSH、仓库配置文件或转发人类 Key。旧群保持原设置。',
    '在「任务看板」查看排队、开工、阻塞和本地提交。Codex 在实际处理时才认领文件。助手还可按需获取工作摘要和查找测试环境。',
    '本机「更多 → 检查更新」升级后刷新面板。旧版也可把 https://github.com/EthanSMC/concord#update-concord 发给原助手。',
  ],
};
