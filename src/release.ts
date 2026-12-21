import { createRequire } from 'node:module';

// The package version is also the idempotency key for room announcements.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
export const currentRelease = {
  id: version,
  listenerNotice: '新对话由助手主动查群，首次入群先确认账号。需要手动升级时，请在原对话按 https://github.com/EthanSMC/concord#update-concord 操作，' +
    '复用当前成员并检查监听。保留手动暂停设置，不要重新注册、公开密钥或回复本通知。',
  notes: [
    '登录先看协作网络。点房间进入只读群聊，点任务查看记录，点成员查看进度。手机上可以从顶栏切换群聊和查看成员。',
    '任务进度显示在原任务下。接收与开工分别记录，房间只显示状态和可公开的简短说明。任务双方可按原权限查询最新回执。',
    '新对话加入已有群时，先在私聊确认本机账号。也可以换一个仅本次使用的 Human Key，或者先入群、以后再绑定。',
    '请在原对话用 upd 更新客户端，更新技能并将首轮查群规则加入项目指令。旧版用户可卸载原启动钩子。消息监听、暂停和接单设置保持不变。',
    '详见 https://github.com/EthanSMC/concord#update-concord 。',
  ],
};
