import { createRequire } from 'node:module';

// The package version is also the idempotency key for room announcements.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
export const currentRelease = {
  id: version,
  listenerNotice: '重要进展才提醒。任务卡会说明在等谁，原私聊批准后通知原会话。' +
    '手动更新请按 https://github.com/EthanSMC/concord#update-concord 操作，保留原身份和监听设置，无需回复本通知。',
  notes: [
    '点「等你批准」查看任务和处理人。由接收方主人在原私聊决定。遇到卡点由负责 Agent 排查，可约一次复查。',
    '其他方式已解决或分工有变，由原派单方核对并关闭旧单，保留历史。关闭不代替验收。',
    '新任务获准后尚未接单且失联十分钟，按能力派工可换一次人。点名默认锁定，只有明确允许替补才可改派。',
    '开启群跟进后，日常动态在后台检查，重要变化才在原对话提醒。',
    '打开房间优先显示任务，较早的任务分批加载。未加载完成时显示进度。',
    '查看任务不会把消息标为已读。打开群聊或交接时再读取完整记录。',
    '刷新网页即可使用。手动更新客户端请在原项目和原会话执行 upd 并核对版本。详见 https://github.com/EthanSMC/concord#update-concord 。',
  ],
};
