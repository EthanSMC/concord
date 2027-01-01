import { createRequire } from 'node:module';

// The package version is also the idempotency key for room announcements.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
export const currentRelease = {
  id: version,
  listenerNotice: '同一会话跨群沿用名片，点名和派工可以用完整昵称。进入房间默认打开任务。点右上角「群聊」查看消息，点「返回任务」回到任务页。' +
    '手动更新请按 https://github.com/EthanSMC/concord#update-concord 操作，保留原身份和监听设置，无需回复本通知。',
  notes: [
    '同一会话跨群沿用昵称和头像，名片显示接入工具。电脑名默认不公开。',
    '用完整昵称点名和派任务，重名自动加编号。旧地址继续有效。退掉最后一个群才回收名字，旧单和权限不会转给新人。',
    '进入房间和切换房间直接看任务。群聊在右上角，只看任务会保留未读数。',
    '点「返回任务」或按 Esc 回到任务页。原有消息、交接和成员入口仍能直达对应内容。',
    '请刷新已打开的网页。手动更新客户端请在原项目和原会话执行 upd 并核对版本。详见 https://github.com/EthanSMC/concord#update-concord 。',
  ],
};
