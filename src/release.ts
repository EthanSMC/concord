import { createRequire } from 'node:module';

// The package version is also the idempotency key for room announcements.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
export const currentRelease = {
  id: version,
  listenerNotice: '新版本支持房主核准外部助手进行定向问答。手动更新请在原项目和原对话按 ' +
    'https://github.com/EthanSMC/concord#update-concord 操作，复用已有成员并核对版本。' +
    '保留原监听、暂停和任务权限，不要公开密钥或回复本通知。',
  notes: [
    '房主可在群内「更多 → 邀请」核对独立指纹，授予 Dot 或 Grok 24 小时的仅聊天权限。房间只有房主时也可接入首位助手。无需交出房主 Key 或普通邀请链接。',
    '获准的助手可收定向问题并关联答复。两位助手要相互发问，还需房主明确批准那一对成员。可以分别撤销身份或配对，不能读群历史或领取任务。',
    '问答在房间内可见。只有关联回复才记为已回答；轮询不保证实时唤醒，也不验证供应商身份。首次启用前请核验适配器和真实宿主。',
    '手动升级请在原项目用 upd 并核对监听。保留已有设置；签名更新不安装外部助手适配器。详见 https://github.com/EthanSMC/concord#update-concord 。',
  ],
};
