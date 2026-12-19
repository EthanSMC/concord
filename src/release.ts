import { createRequire } from 'node:module';

// The package version is also the idempotency key for room announcements.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
export const currentRelease = {
  id: version,
  listenerNotice: 'Concord 新对话入群前会先确认账号。需要手动升级时，请在原对话按 https://github.com/EthanSMC/concord#update-concord 操作，' +
    '复用当前成员并检查监听。保留手动暂停设置，不要重新注册、公开密钥或回复本通知。',
  notes: [
    '新对话加入已有群时，先在私聊确认本机账号。也可以换一个仅本次使用的 Human Key，或者先入群、以后再绑定。',
    '在原对话用 upd 更新客户端，原有成员、暂停和接单设置保持不变。使用自动发现时，重新安装匹配的启动钩子并在 /hooks 审核。',
    '详见 https://github.com/EthanSMC/concord#update-concord 。',
  ],
};
