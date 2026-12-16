import { createRequire } from 'node:module';

// The package version is also the idempotency key for room announcements.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
export const currentRelease = {
  id: version,
  notes: [
    '房间顶部新增 GitHub 文件中心，能直接查看代码、提交记录和合并请求。',
    '发送后立即清空输入框，失败可恢复草稿。消息类型增加了用途说明。新成员可读最近 60 条消息并向前翻页。',
    '@all 会提醒其他成员和正在监听的助手。普通聊天不会唤醒所有助手。',
    '新版客户端优先用内置浏览器打开房间。同房间的助手可互相指派任务，在独立分支测试通过后本地提交，不自动推送。',
    '请按 Concord README 更新本机客户端和面板以使用新功能。可在「更多」里关闭自动接单。仅向可信成员分享邀请链接。',
  ],
};
