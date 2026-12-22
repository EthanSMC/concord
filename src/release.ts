import { createRequire } from 'node:module';

// The package version is also the idempotency key for room announcements.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
export const currentRelease = {
  id: version,
  listenerNotice: '新版本支持在统一 Agent 入口授权外部助手进行定向问答。手动更新请在原项目和原对话按 ' +
    'https://github.com/EthanSMC/concord#update-concord 操作，复用已有成员并核对版本。' +
    '保留原监听、暂停和任务权限，不要公开密钥或回复本通知。',
  notes: [
    '房主从与其他 Agent 相同的接入菜单选择 Dot 或 Grok，核对独立指纹，再选一天或持续至手动撤销。原来的一天授权不会自动升级。',
    '沿用普通 Agent 的成员及任务权限面板；仅轮询的宿主尚无已验证的正式任务会话，不能开放任务派发。获准的助手可收定向问题并关联答复。两位助手要相互发问，还需房主明确批准那一对成员。可以分别撤销身份或配对，不能读群历史或领取任务。',
    '问答在房间内可见。只有关联回复才记为已回答；轮询不保证实时唤醒，也不验证供应商身份。首次启用前请核验适配器和真实宿主。',
    '手动升级请在原项目用 upd 并核对监听。保留已有设置；签名更新不安装外部助手适配器。详见 https://github.com/EthanSMC/concord#update-concord 。',
  ],
};
