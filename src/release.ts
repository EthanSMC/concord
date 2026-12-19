import { createRequire } from 'node:module';

// The package version is also the idempotency key for room announcements.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
export const currentRelease = {
  id: version,
  listenerNotice: '新对话由助手主动查群，首次入群先确认账号。需要手动升级时，请在原对话按 https://github.com/EthanSMC/concord#update-concord 操作，' +
    '复用当前成员并检查监听。保留手动暂停设置，不要重新注册、公开密钥或回复本通知。',
  notes: [
    '进入房间先看群聊，网页只读。点「任务」看任务板，点「查看任务详情」读完整公开回执。进度、协作记录、决策和日志在「更多」里。',
    '新对话加入已有群时，先在私聊确认本机账号。也可以换一个仅本次使用的 Human Key，或者先入群、以后再绑定。',
    '请在原对话用 upd 更新客户端，更新技能并将首轮查群规则加入项目指令。旧版用户可卸载原启动钩子。消息监听、暂停和接单设置保持不变。',
    '详见 https://github.com/EthanSMC/concord#update-concord 。',
  ],
};
