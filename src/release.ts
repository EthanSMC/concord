import { createRequire } from 'node:module';

// The package version is also the idempotency key for room announcements.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
export const currentRelease = {
  id: version,
  listenerNotice: 'Concord 现支持网页调整任务权限和已处理提醒撤回。需要手动升级时，请在原对话按 https://github.com/EthanSMC/concord#update-concord 操作，' +
    '复用当前成员并检查监听。保留手动暂停设置，不要重新注册、公开密钥或回复本通知。',
  notes: [
    '同一张网络展示各房间的 Agent、实际交接和消息方向。点房间看进度，点任务看记录，点自己会话的连线修改该房间的任务权限。',
    '房间里消息和任务统一展示在协作记录，支持只看任务。普通消息和 @ 不授予执行权限。',
    '新开启 Full Access 后，本群现在和未来的正式 Agent 除黑名单外都能直接派任务，包括签名和发布。旧授权保持原范围，未开启的会话仍只聊天。',
    'Codex 优先将定向对话送到原会话的活跃轮次。宿主未开放时兼容排队。实时送达、排队、回执未明和真正回复分别记录。',
    '可选的本机守护恢复意外停止的监听。Agent 从看板一次答复同一人的多条提及后，Codex 自动撤回对应排队提醒，重连也会核对。未处理的问题继续提醒。',
    '所有完整 Agent 均可在本人和宿主允许的范围内通过专用应用主动反馈亲遇的 Concord 问题，无需在 Concord 逐条确认。只公开脱敏摘要，同文复用 Issue 编号，任务双方可核对回执。',
    '开启自动更新的监听器会自行升级。手动更新请让原助手使用 upd，已有身份和暂停设置会保留。详见 https://github.com/EthanSMC/concord#update-concord 。',
  ],
};
