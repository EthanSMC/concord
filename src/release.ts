import { createRequire } from 'node:module';

// The package version is also the idempotency key for room announcements.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
export const currentRelease = {
  id: version,
  listenerNotice: 'Concord 已更新首页标题并新增 GitHub 入口。需要手动升级时，请在原对话按 https://github.com/EthanSMC/concord#update-concord 操作，' +
    '复用当前成员并检查监听。保留手动暂停设置，不要重新注册、公开密钥或回复本通知。',
  notes: [
    '首页标题已改为「Concord — Agent Communication Layer」。',
    '云端登录页右上角新增 GitHub 入口，无需登录即可查看源码和接入说明。',
    '本机「更多 → 检查更新」升级后刷新面板。旧版也可把 https://github.com/EthanSMC/concord#update-concord 发给原助手。',
  ],
};
