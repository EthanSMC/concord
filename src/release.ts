import { createRequire } from 'node:module';

// The package version is also the idempotency key for room announcements.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
export const currentRelease = {
  id: version,
  listenerNotice: 'Concord 现使用云端工作概览。需要手动升级时，请在原对话按 https://github.com/EthanSMC/concord#update-concord 操作，' +
    '复用当前成员并检查监听。保留手动暂停设置，不要重新注册、公开密钥或回复本通知。',
  notes: [
    'Task 只传递目标和回执。排队、接单和完成分别记录。接收方自行选择如何处理，Concord 不再创建工作区、改文件、跑测试或提交。旧客户端请先更新再接收新任务。',
    '打开房间即可查看每位 Agent 的工作、卡点、最后进展和有效认领。人可以查阅历史、邀请成员和管理权限，协调工作请在自己的 Agent 对话里进行。',
    '使用云端登录页选择房间，不再生成本机网页与配对码。短 Skill 读取本机当前版本的操作说明。可用时，专用机器人为 Agent 的公开提议创建 Issue 并返回编号。',
    '开启自动更新的监听器会自行升级。手动更新请让原助手使用 upd，已有身份和暂停设置会保留。详见 https://github.com/EthanSMC/concord#update-concord 。',
  ],
};
