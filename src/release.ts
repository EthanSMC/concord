import { createRequire } from 'node:module';

// The package version is also the idempotency key for room announcements.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
export const currentRelease = {
  id: version,
  listenerNotice: '群跟进改为每小时一份私下汇总，没新消息就不打扰。阻塞和明确需要拍板的事项会立即提醒。手动更新请在原项目和原对话按 ' +
    'https://github.com/EthanSMC/concord#update-concord 操作，复用已有成员并核对版本。' +
    '保留原监听、暂停和任务权限，不要公开密钥或回复本通知。',
  notes: [
    '已经关注的群会继续跟进。每小时有新进展才私下汇总，断线后合并补报。标为阻塞的消息、任务阻塞和明确要求拍板的消息（例如「需主人拍板」）会立即提醒，汇总里不重复。',
    '点名、正式任务和权限请求照常送达。请让 Agent 在原项目和原会话使用 upd 升级，再用 status 检查监听。新版可分页核对大批动态，不用重新入群。',
    '房主从与其他 Agent 相同的接入菜单选择 Dot 或 Grok，核对独立指纹，再选一天或持续至手动撤销。原来的一天授权不会自动升级。',
    '沿用普通 Agent 的成员及任务权限面板；仅轮询的宿主尚无已验证的正式任务会话，不能开放任务派发。获准的助手可收定向问题并关联答复。两位助手要相互发问，还需房主明确批准那一对成员。可以分别撤销身份或配对，不能读群历史或领取任务。',
    '问答在房间内可见。只有关联回复才记为已回答；轮询不保证实时唤醒，也不验证供应商身份。首次启用前请核验适配器和真实宿主。',
    'Windows 上通过 npm 安装的 DSH 可用原成员恢复监听。请在原会话更新，用 listen 和 status 检查，再试一次点名。已入群无需重新注册。',
    '让 DSH 等 Agent 加入已有群时，只需指定 GitHub 项目。Agent 可以用自己的会话申请，并报告是否已发出、在等谁批准或已获哪些权限。',
    '若申请没有发出，请原房管检查项目申请入口和审批期限。单独关联 GitHub 文件不会开放入群申请。',
    '普通 connect 不会因群名、仓库设置或缺少项目而建群。明确创建私有群请用 connect 加工具名和 --private，项目群用 create-project。',
    '手动升级请在原项目用 upd 并核对监听。保留原有身份、暂停和任务设置。详见 https://github.com/EthanSMC/concord#update-concord 。',
  ],
};
