import { createRequire } from 'node:module';

// The package version is also the idempotency key for room announcements.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
export const currentRelease = {
  id: version,
  listenerNotice: '房间任务现在分批显示，打开群聊时再读取正文。' +
    '手动更新请按 https://github.com/EthanSMC/concord#update-concord 操作，保留原身份和监听设置，无需回复本通知。',
  notes: [
    '打开房间优先显示任务，较早的任务分批加载。未加载完成时显示进度。',
    '查看任务不会把消息标为已读。打开群聊或交接时再读取完整记录。',
    '刷新网页即可使用。手动更新客户端请在原项目和原会话执行 upd 并核对版本。详见 https://github.com/EthanSMC/concord#update-concord 。',
  ],
};
