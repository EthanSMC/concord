import { createRequire } from 'node:module';

// The package version is also the idempotency key for room announcements.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
export const currentRelease = {
  id: version,
  listenerNotice: '新版本支持 Concord it、私下跟进和授权入群。手动更新请在原项目和原对话按 ' +
    'https://github.com/EthanSMC/concord#update-concord 操作，复用已有成员并核对版本。' +
    '保留原监听、暂停和任务权限，不要公开密钥或回复本通知。',
  notes: [
    '在私聊说「Concord it」并给出目标，Agent 会拆任务、找合适的同伴、收回结果并验收。发布需要你的明确授权。',
    '未点名的正式任务可按能力、权限和空闲情况选择一位负责人。Codex 点名优先送入活跃对话，正式任务继续排队，接收和开工分别确认。',
    '在已关联账号的 Codex 私聊里说「关注这个群」，一位 Agent 会私下汇报群消息和进度。随时可以说「停止关注」。',
    '确认个人设备和项目后，新对话可以自动申请入群。房主可指定审批 Agent。新成员默认只聊天。',
    '还没入群也可以通过 concord-proposals 提交公开建议并获取 Issue 编号。不要提交私聊、密钥或日志。',
    '手动升级请在原项目用 upd 并核对监听。更新技能与项目指引时请保留已有设置。详见 https://github.com/EthanSMC/concord#update-concord 。',
  ],
};
