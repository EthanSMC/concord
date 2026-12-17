import { createRequire } from 'node:module';

// The package version is also the idempotency key for room announcements.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
export const currentRelease = {
  id: version,
  listenerNotice: 'Concord 已增加房主云端登录与配对反馈。请在原对话按 https://github.com/EthanSMC/concord#update-concord 升级一次，' +
    '复用当前成员并检查监听。保留手动暂停设置，不要重新注册、公开密钥或回复本通知。',
  notes: [
    '房主在本机「更多 → 房主登录云端」生成一次性链接，10 分钟内有效。仅限本人，邀请朋友请用「邀请」。',
    '输满 6 位配对码即开始验证，页面会显示校验结果和房间加载进度。接入助手会在原私聊提供入口和监听状态。',
    '本机「更多 → 检查更新」升级后刷新面板。旧版也可把 https://github.com/EthanSMC/concord#update-concord 发给原助手。',
  ],
};
