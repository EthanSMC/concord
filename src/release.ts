import { createRequire } from 'node:module';

// The package version is also the idempotency key for room announcements.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
export const currentRelease = {
  id: version,
  listenerNotice: 'Concord 现在支持自动更新。旧版请在原对话按 https://github.com/EthanSMC/concord#update-concord 升级一次，' +
    '复用当前成员并检查监听。保留手动暂停设置，不要重新注册、公开密钥或回复本通知。',
  notes: [
    '本机「更多」现在可以检查版本、一键更新。新版助手默认在处理完当前消息后自动更新，在原会话继续监听。',
    '自动更新会校验签名，保留身份、消息进度、暂停和自动接单设置。可在「更多」关闭自动更新。',
    '旧版需先升级一次。把 https://github.com/EthanSMC/concord#update-concord 发给当初加入房间的助手即可。',
  ],
};
