# Concord DSH 隔离原型

> **实验分支，不是可安装候选。** 没有 manifest / 插件打包入口、真实桌面宿主加载、服务器 transport 或 Concord 审计链。真实 Cordis 4.2.1 与原生 AgentLoop 只在独立 Node 模式中用内存测试替身跑探测。经监督方独立复核，当前不准出。没有安装到现有 DSH，未修改 Concord 的权限、监听器、任务或发布。


## 已有代码与证据边界
- `src/authorization.mjs`：一个纯策略函数。即使旧 enabled／更新开启，已存 listener 明确 paused 或新决定 paused 时均停；需要同一成员的已存绑定、当前签名的房间／会话和决定、live `{adapter,sessionId,memberId}`，以及独占租约的精确 `holder` 和 `identity`；冲突或缺字段不授权。暂停比过期 enabled 优先，更新需旧设置与新决定都明确开启；任务投递恒为 false。**许可参数目前由测试注入，没有已核验的许可存储；不能证明真实 pause/unsupported 场景或锁文件到身份的可信绑定。**
- `src/lease.mjs`：仅 Windows Node 私有路径的实验锁。释放时在仍持有句柄期间核验发布前临时硬链接与命名空间仍指同一 inode，移除命名空间后仅清自己的临时链接；同一目录连续三轮获取／释放／再次释放失败回归均检查目录无残留。这里的回归不证明故障注入或强杀后的恢复。测试真实打开文件、跨进程竞争、外来替换不清除。**专用协议，不兼容旧 Concord JSON 锁**；旧进程只认 PID，仍可能绕过或抢锁。测试没有运行旧 Concord。不能称互斥完成。
- `src/native.mjs`：未绑定真实 Agent 的适配器草稿。使用 Agent.followup、不可变 user-role 消息、只读 inbox 检查和 Agent.inbox.remove，无 Agent.cancel。未验真实 scope 权限隔离、来源认证或服务端核对；过滤内容长度并不隔离权限。草稿的队列 accepted 仍不等于 inbox inserted、claimed 或 public reply。
- `src/mention.mjs`：纯内存记录。错误房间返回 rejected，不再提前占用本实例的键；明确成功后才记录键，同键重放不再调用 deliver，拒绝、不确定、撤回过分别按实际状态处理。**同一实例内同键并发共享一次尚未结束的准入，同 ID、只调用一次 deliver**；未知结果的两个并发调用都报 uncertain、不自动重试，显式再次 receive 才可重试。**不是跨实例或传输的稳定事件 ID：换传输键或新实例仍会再调用 deliver**；没有持久化 outbox，不证明跨传输／重载幂等或模型只读一次。
- `test/*.test.mjs`：授权策略、变量注入、路径替换、跨进程私有锁、纯内存账本、假宿主生命周期。单测不代表原生验收。

## 复核目标与待接能力
本次隔离检查的打包 Desktop runtime 是 @deepseek-ai/dsh 0.3.0-rc.4；监督方另援引 0.2.2-rc.5。真实宿主须有持有文件主机的唯一受控入口、与旧 Concord 同源的原子独占锁、可核验的本人持久监听／更新决定，以及精确 room ↔ 原会话供已认证桥适配的只读绑定。需要分别测量 inbox insertions 与公开回信，并测 reload/legacy/update 竞争。

必须先解决：
1. 基线监督方报告的旧 worker 检查后删除 PID 锁、nativeDsh 独立自启动、缺 schema 的 pause、响应后推进 cursor 导致已接收但未回复事件丢失。新文件不自动解除这些旧路径；该草稿未修改或验证旧 worker。
2. 用户消息在会话历史中是 user-role，并非权限沙箱。群文本可含诱导工具调用；仅靠警告、来源标签或 system-like 文本不算证明不能获得主人工具权限。缺少隔离 host 或审批约束时不得旁路，也不能宣称防提示注入。
3. 能否对单个点名 act/withdraw 取决于宿主能否终止它的活动调用而不清算其他输入。不能安全撤回时报告撤回未确认；本条已经进入调用后不能仅靠删 inbox 声称取消。
4. 真实插件重载、clear/compact/resume 的线程／队列处置，以及重放崩溃时同一事件模型出现一次。

## 隔离验证
Node v22.21.1，Windows。在本目录运行 `node --test --test-reporter=spec test/*.test.mjs`（原 18 项及 8 项回归默认均为 26/26；真实 Cordis 探测单独运行，不计入 26 项）。

真 Cordis 探测：先设置 `DSH_RUNTIME_PACKAGE_JSON` 为已安装的 @deepseek-ai/dsh 的 package.json 路径（或应用归档内的相应路径），再以 Electron 的 Node 模式运行 `test/real-cordis-probe.mjs`。例：在 PowerShell 里设置 `ELECTRON_RUN_AS_NODE=1` 后，用 `& $electronExe (Resolve-Path test/real-cordis-probe.mjs).Path`；`$electronExe` 是调用方自己的安装可执行文件。启动会异步；先 await Plugin fiber，再派发事件。此探测结果不代表真宿主隔离。

原生 Agent 探测同样单独运行 `test/agent-probe.mjs`，非标准测试或交付证据，单独进程退出 0；标准单测 26/26。用打包的真实 Cordis/AgentLoop/SessionStore/inbox，只以内存会话数据取代持久化、无模型适配器。输入 `explicit test input` 被驱动 claim 后因未配置 provider/model 报错，未开始的 claim 返回队列；同轮第二个可重试输入仍 pending 时，`remove(otherId)` 返回 true，历史记录该输入为 canceled，未动第一条，也无公开回信。此探针未测试进行中的模型/工具调用、跨 Agent scope/工具权限、public send、服务端授权或真实宿主重载/崩溃恢复；不能据此承诺任意撤回、隔离或原生接入。须按监督方的独立复核条件重验。

身份来源观察 `test/session-identity-probe.mjs` 同样单独运行（同一运行时环境变量，退出 0）。它订阅实际 `agent/created`、`agent/disposed` 载荷，保存 `readEvents` 前后快照与精确注册表引用再输出观察值；不靠预设结束成功标志。探针内存 fixture 中 owner disposer 后观察到对应 disposed 载荷、精确引用与注册表未命中。只调用 `readEvents` 观察，不改写输入，不向模型发送；释放 fixture 用的是测试 owner 的 disposer，不是原型发言权限。此证据只涉及单进程内存 fixture 的身份与位置表面；没有真实 Profile、跨进程、唯一绑定、服务端授权、实际宿主加载或独立公开回信收件端验收。

同成员只读核对：仅有身份、位置和本机唯一绑定还不够，服务端 room/currentMember 与工具权限须一致；读不到即停。插件不自动把当前对话输出发群。

## 本次接口边界与临时身份前提（0.3.0-rc.4 对照 CLI 0.2.2-rc.5）
打包 Desktop runtime 的隔离探针仍通过；另只读核对监督方援引的 CLI 0.2.2-rc.5 的实际实现。`agent/inbox.remove(id)` 只删除仍在 next-turn/next-step 的消息，已 claim 或缺席返回 false；`cancel(cause,{keepInbox:true})` 会中止当前活动 turn，不是单个输入的撤回；默认 `cancel` 还会清空待处理队列。一次 next-turn claim 会带走全部 next-step 加一条 next-turn；插件 waterfall 在该 claim 之后。正在进行的工具调用不能靠删 inbox 取消而保留同 turn 的其他工作。0.2.2-rc.5 的公开 `Agent` 类型声明与上述方法一致；声明的 `PreStepDecision.reject` 会把该批消息作为已消费的 blocked 结束，不能当成可重投的撤回。因此**不声称原生部分撤诺**；须核心或宿主决定是否提供按受信事件 ID 的暂扣／准入闸及精确取消 API（含已 claim、同 turn 多输入、停止原因及审计结果）。无 provider/model 时 claim 后即报错回队，尚无已选模型下的准入闸实测。

临时身份验收未开始：需要监督方明确隔离房间、由谁签发并交付一次性测试身份与独立的接收端、允许的操作和时限，以及由谁停用／撤销；不能复用现有机器人密钥，不能把 synthetic metadata 当服务端身份证明。真实 Profile 加载、可信 owner/session/room 绑定属于宿主边界，本 PR 尚未实现；同源跨新旧进程原子锁和可持久核对的身份／准入也尚缺实际的宿主或核心接口及独立验收。

本 Draft PR 仅交接脱敏的隔离实验；不是可安装插件或原生候选。尚无发布或安装包。
