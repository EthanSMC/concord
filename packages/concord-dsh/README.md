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

### 原生闸门的最小契约（0.3.0-rc.4 只读源码，未做原生执行验收）

打包 `@deepseek-ai/dsh-agent-loop/lib/index.js` 的 `preStep` 先调用 `inbox.claim`、把待处理消息移至持久 `claim.pending`，之后才到 `agent/pre-step`；`step/start` 应用才清除该 pending。因此不能只在既有 waterfall 内拒绝或去重；需要宿主的单消息 fence 从写入、认领、提交到工具授权链执行前都读取同一准入状态，并在入箱及每次发出公开副作用前验证原件、成员和授权。若从认领起就暂扣，还需明确隔离同批前缀与继续处理其他有效输入的语义。
宿主需在一个原子步骤中锁定稳定事件原件和可信成员／房间／会话绑定，核明是否已接纳；给调用方明确「已接纳／拒绝／仍不确定」和同一个稳定 id，而不是把 followup 的返回或 inbox 缺失当证明。模型领取前应能只暂扣或取消选中的原件，保留同批其他有效输入；领取后应有单请求取消及后续公开 send 的效果边界、结果和审计，而不是 `cancel({keepInbox:true})` 中止整个 turn。还必须支持撤权竞态、明确处置已领取的输入以及重载／重连后的同一原件恢复，插件不能以自身内存表替代这些保证。

## 第五轮的离线结果与既有实跑记录（实验，未验收）

本轮扩展仅在隔离 sparse clone 中；既有 Draft PR 的远端版本不含本轮变更，未经监督方独立复核。**不能视为已交付可用原型。**

- 离线：`node --test --test-reporter=spec test/authorization.test.mjs test/review-regressions.test.mjs test/round5-regressions.test.mjs test/mention.test.mjs test/native.test.mjs test/host-probe.test.mjs test/dsh-plugin.test.mjs`，本轮最终运行 30/30。`test/support/` 是独立探测辅助，不是可通过 `node --test` 自动发现的交付证据。这是假宿主／注入观察器测试，非 Concord 线上／实模型验收。
- `MentionQueue` 新增可供宿主注入的 `reconcileHost`。查询明确 `present:true` 且原键完全相同时才确认原回执（accept 原 id，不再次 deliver）；错误键、查询异常或无准确依据的拒绝均不证明已准入。查询明确 `present:false` 时才允许原 id 一次重试，重试返回保留实际结果。原 receive 回执在结束前固定，不让后续状态改写；明确不准入的临时状态不写成已成功。拒绝某次核对后，新到达的别名不是已核对原件的重试凭证，不能据此断言别名竞争安全（同进程同 ID 恢复也有边界）。以上是注入函数的合同，不含真实认证账本、跨进程／重启持久性或 native 观察器接线。
- `observeClaim` 是测试注入的同步观察器，未发现真实宿主可提供该正向回执。移除 pending 不能证明准入；实际运行时 followup 同步返回时 native 已 claim。现有 native 的 `accepted` 是条件分支，非已验证的实机回执。隔离适配器不提供已经活动模型／工具的取消，撤回仅尝试删自身 pending，不证明有效单条撤销。
- 独立本地 loopback 实跑连接仅限测试脚本启动的临时 HTTP/Kernel IPC fixture，真实 Cordis 0.3.0-rc.4 + AgentLoop、临时 mkdtemp JSONL（不是真实 Profile）。确定性测试模型仅旁观请求；唯一合成消息可到达该 fixture 的请求，实际 NativeTools allow=[]，不是宿主权限隔离。该轮无 assistant/message，agent 停在 running；没有真实模型完成、没有自动回复或公开 Concord 回信。
- **实跑未通过验收关键路径：** followup 调用返回原 `MentionQueue` 回执仍是 `uncertain` / `retry_required`，尽管请求中已有一条对应 native user id；原回执不确定时显式 retry 后紧接另一别名 receive，该别名返回 `queued` 与新 receipt id 并新增一条 native pending，而同一确定性模型 fixture 仍只观察到一次请求含一条原始用户输入。一次调用已经 claim 过、另一个随后才到仅说明存在不安全别名；不能仅靠这段次序证明重复到达了已消费的原始请求。属于已记录缺口，未把别名竞争并入已通过的离线队列核验；不宣称真实递送全幂等。
- keep/drop 测试在下一请求发出前；两个 `inbox.remove` 均返回 true，但随后 agent/inbox/spliced 含模型 playback（两 id 各四次 removedCount=1 记录），不能证明删除了仍在 pending 的用户输入，也无已选模型下取消证据。注入 followup 返回后抛错的回执丢失给了 uncertain；无 host ledger 接线解释的真实恢复，不发正式回信。
- 探针报告的临时会话目录已清理；这不能证明进程生命周期处置或恢复正确。不得据此推断跨机器、重载、强制退出、网络故障、真实撤销或账户授权已通。

原隔离前提与未完成事项仍适用；无安装、无发布、无真实 Profile 修改、无生产 Concord 接入。

## 后续本地修订：未知原件的同 ID 别名（仅离线假宿主；未发布）

- 在前一轮基础上，同进程、同规范化 ID 的别名在原件仍 `retry_required` 时只合并到只读 `reconcileHost` 查询，不分配新 ID、不新建原件、不再次调用 `deliver`。重放、显式重试及别名查不到或查询抛错仍是该次查询的 `rejected` / `uncertain`，不能据此把原件标为已成功或已永久拒绝。只有正 `present:false` 才仍可对已授权原件做受保护的重试；`present:true` 的异键不确认原件。
- 离线真实运行：上述命名测试文件最终 **35/35 通过**，包括同一未知原件上并发显式重试与两个别名共享一次查询、失败查询无新增 `deliver`、冻结回执不被改写，以及原重试恢复路径。它们只是注入 `reconcileHost` 的假宿主案例，没有新增实际宿主负载或认证能力，也不证明重试窗口内的跨进程／重载安全性。
- `bindMention` 新增可选只读 `reconcileHost` 接线测试：仅转传原件规范化键及该绑定的房间／会话；明确的 `present:null, key:null` 与查询异常不触发准入或拒绝原件的认定。假账本以 `ledger:'host-durable'` 显式标出，仅是该接口约定，不表示存在真实账本。对 `present:true,key:原键` 仍须同时具备该原件的正向 `observeClaim` 假观察器和 inbox 不再 pending；仅有账本存在或冲突键不认证，也不会重新 followup。该负向路径不证明恢复，未改 `withdraw`、`observeClaim` 的原有限制或原生精确取消；未运行真实 loopback 或修改真实 Profile。
- 此修订记录累计本地离线工作，最新 35/35 结果在独立检查点复核；上一轮正式阶段回报对应已发布的 `d147abd`（30/30）。同 ID 别名保护仅限该 `MentionQueue` 实例中已登记且仍在核对的未知原件；新到达判断若落在较晚事件循环，查询尚未结束时也可开启新的核对，不能当成全原子准入。本轮未重新实跑真实 loopback；六个文件的离线改动仅保存在本地 `7c86d10`（未推送），不能视为已通过发布复核的远端交付。仍需受信持久账本／唯一准入、原生精确取消、身份签发隔离及独立复核；无安装、无 Profile 修改、无生产接入。

## 第 13 轮：根据监督方意见缩小首版实验边界（仅本地假宿主）

- 监督方本轮将首版限为隔离实验的**定向点名**，不含全员广播；未来宿主需在 claim 前核验成员、房间及原会话，原子去重并持久化，DSH 负责领取前准入和权限隔离。若只能阻止已领取条目的回信，须明确标注，不得中断同轮其他工作。结果不明先只读核对，不盲重投；只读探针与宿主缺口未解决前不进行双机验收。
- 本地 `bindMention` 新增一项范围拒绝：显式 `toHandle === 'all'` 或 `mentionsAll === true` 的假事件在占用键或尝试投递前返回 `rejected`。同一稳定键随后以无此标注的定向假事件重放可被正常投递；未知原件也不能靠广播标注版本的重复 receive 或显式 retry 重新投递。两者仍不证明已取消、已领回或已确认原回执。
- 这些字段只是测试夹具里的**显式标注**，不是已认证的 Concord 广播标记、收件人清单或真实 transmit 协议。未核验的省略／改名／编造字段不等价于已认证的定向点名；没有自动注入 Concord 广播，也没有启用真实广播。原生 host 的 `accepted` 观察仍是条件分支，服务端原件与成员核对、持久原子准入、权限隔离及精确取消都未接通。
- 最新离线命名七文件回归 **37/37 通过**（本轮新增 2 项）；`git diff --check` 通过。只改本地 native 范围检查、对应假宿主回归和本节说明；没有新增真实 long-run、网络／双机验收、Profile、安装、权限或生产路径改动。已有 `7c86d10` 的 35 项仅为此前本地检查，PR 远端尚未含这些后续修订；现有仓库 CI 不是此隔离包的原生验收。

## 固定 openBridge 契约的纯内存守卫草稿（未接 Windows 原生宿主）

- 按监督方给出的 #84 `ff079bd` 核对 `openBridge`、`host.current/admit/lookup/withdraw`；没有复制该客户端的 HTTP、持久 journal、回信幂等或监听租约，也不更改固定客户端。`src/bridge-host.mjs` 的 `hostContract` 只考虑接口返回值：在一次 `canAdmit` 前检查是否 aborted，成功后复查并确保确为 `true`；同 ID 的并发调用共享等待，已结束的结果不再执行；缺 consent、已停止按拒绝处理，缺方法／异常／错误 ID 或状态一律不确认，`lookup` / `withdraw` 不触发准入。它不是宿主：不持久化，不阻止进程重启重投，不核验原事件，不锁定原会话，不拦截工具或模型，不取消已领取调用、不抑制已生成的公开文本；这些保证须由真正的隔离宿主给出。
- `connectContractHost` 曾只是未验证的注入占位；本轮移除了通过注入布尔值就宣称隔离、调用宿主工厂或开启真实桥的路径，现**明确抛出 `native_host_not_implemented`，不读取输入、不导入桥、不创建 Host**，由下一项纯内存测试锁定。没有可用原生接入口。`checkHost` 真实 Host 流程未通过；本包未实现 `current().isolated`，也没有调用方为它签发的真实隔离凭据。
- 纯内存注入单测 `test/bridge-host.test.mjs` 5 项验证缺失/中止/异常、重复 ID、状态校核、关闭和独立 consent；不触发桥、网络、native、模型或独立收件端。初次和隔离复检发现测试夹具未区分缺方法与缺 consent、特定 Node 进程中再次复用已经 settled 的 consent 回调时未结束；调整注入方式后命名八文件 **43/43**（原 37 + 5 + 非功能联结器 1），`git diff --check` 通过。这些是内存断言，不构成宿主功能或安全边界，也不据此宣称 reentrant 并发安全。
- 已发布本地三文件对应的远端代码为 `2d90366`（PR #81 仍为 Draft）；该远端对象只含 Concord DSH 子目录。仍缺可运行夹具已提供的依赖／入口和真实隔离宿主；不下载依赖、不修改 Profile／权限、不做双机或正式服务接入。
- 另保留独立手动探针 `test/scoped-tools-probe.mjs`：打包 `0.3.0-rc.4` 的真实 Cordis／AgentLoop／Tools 与原生工具注册表，用内存会话存储、确定性非真实模型适配器和测试专用、只计数且无其他副作用的工具。仅对该子 Agent 的继承范围加命名 deny，未修改全局注册表／权限。一次独立进程最终退出 0；原 Agent 与子 Agent 的普通 native turn 均结束，适配器收到的原请求包含、受限请求不包含该工具；受限范围的直接 `execute` batch 返回 `isError:true` / `UNKNOWN_TOOL`，无关控制 Agent 的直接 batch 成功且计数恰为 1。子范围释放后，原范围仍有此工具且原 Agent idle。该观察仅覆盖测试工具、范围与直接批次；不证明其他工具、提示注入防护、宿主级授权／锁定、并发或原子取消；不代表原桌面已接入。
- 探查限制：`restrict` 要求 Agent 子范围，不是全局设置入口；本探针未核验任意插件代码能否获得该范围，不能将其当成已实现插件授权边界。确定性试模型在被禁调用路径中曾观察到原生循环重试，3.5 秒等待报错且未证明有停止上限；那次诊断未留下受控可验收运行，不能由最终直接 batch 结果推断该路径安全。最终探针没有让模型发出被禁调用，也未将直接批次包装成真实模型仲裁。热循环／重放退出与 post-claim 单输入取消仍未证明。
- 另有一个独立手动、非功能性的原生 pre-step 探针 `test/pre-step-gate-probe.mjs`：在打包 Electron 的 Node、临时内存存储和确定性试模型上，验证 `agent/pre-step` 可在第二次输入的模型请求前等待；等待期间独立控制 Agent 可正常完成。解除等待后返回 `reject`，只阻止原 Agent 调用模型，信号未 abort，已领取输入被消费，后续新输入不会把它带回模型历史。它没有实现授权或撤销：被拒绝的输入未被移除／领回，本次未测试已开始的模型或工具调用、授权台账、真实 Profile 接入或重启。该探针更改的是测试 Agent 的临时监听器，不改生产代码、全局权限或模型工具。原生宿主接入仍未完成。
- 本轮还对固定 `c48cf131` 的参考实现做了一次临时、非交付的 `reference` 协议接缝检查。七份按 Git blob SHA 核对的原始模块未改；临时测试使用该包自己的副本／回环身份、`test.decide(true,false)` 和内存 `hostContract`。实测 `isolated:false` 被固定桥以 `host_not_ready` 拒绝；仅设置真值后才连入。先发广播无 receipt／无 `admit`；随后一条原件通过 `canAdmit` 后调用一次内存 `admit`，并行重放两次均零新 receipt 且累计调用仍一次。`cancel` 经内存 `withdraw` 返回 `cancelled`，显式回复不再发送、参考收件端针对原件的回复为零，第二连接 `listener_busy`。参考模型不持久化：重新打开在取消后仍报 `listener_busy`，不作为恢复后的队列证据。这是参考 HTTP 测试替身与内存计数，不是真实 Concord、原生投递、持久准入或跨进程验收；临时 harness 不在仓库内，`checkHost` 由本包真实宿主运行仍未证明。
- 后续原生宿主交接请看 [验收清单草案](NATIVE-HOST-ACCEPTANCE.md)。它列出尚未实现的准入、扣回、有界停止、重启恢复和独立端证据要求，**不是验收通过报告**；本轮未新增运行结果。
- 另保留一个独立手动、非功能的直接批次探针 `test/direct-guard-probe.mjs`：在打包运行时、内存会话和测试专用惰性计数器上，对具名测试工具临时安装根级 `tools.guard`。对同一测试工具先后做显式 `tools.execute`：未加守卫时调用成功，计数从 0 到 1；临时安装者匹配该名称的拒绝守卫后两次结果均为 `isError:true`，包含 `PROBE_DENY_R264`，计数保持 1；移除守卫后另一 Agent 的控制调用成功，计数到 2。最终独立进程退出 0，不调用任何模型适配器，也不改全局持久设置或原 Profile。这只说明该测试工具的同步直接批次可被守卫在函数体执行前拒绝，其他工具和原生调用路径未测；不是 Agent 作用域隔离、任意工具强制、模型生成调用、流式并发、撤销、宿主身份、重启或 `checkHost` 验收，也没有接入 Concord 网络。
- 另一个手动、非功能的直接批次探针 `test/guard-overlap-probe.mjs` 在同一内存测试夹具中同时加入：对 A 的 `restrict({allow:[],deny:[测试工具名]})`（A 工具列表变空，B 仍列出该工具）和一个匹配该名称、拒因为 `PROBE_DENY_R265` 的临时根级守卫。B 未加范围限制时的对照成功，计数 0→1；A 的双重限制和 B 的仅根级守卫均以 `isError:true` 拒绝且计数仍为 1（A 同时受限时报告相同的守卫拒因，不能据此区分先由哪层拒绝）。先释放 A 的范围限制，A 列回工具但仍被根级守卫拒绝；再释放根级守卫，A 的显式批次才成功，计数为 2。最终独立进程退出 0；此轮无模型请求，不改持久权限或 Profile。它只观察此惰性工具的直接批次组合中目录可见性与执行拒绝的差别，以及两条限制均释放后才恢复执行；未证明模型调用/并发取消、已领取工作扣回或宿主接入，`checkHost`、真实宿主类型及独立收件端验收仍未通过。
- 另一项手动、非功能的隔离观察 `test/memory-restore-probe.mjs`：打包运行时 v24.22.3、原生 Cordis/AgentLoop 与内存 `SessionData`，以**测试专用** `sessionData` 子类和空能力标记 `sessionPersistence` 注册夹具；没有真实 Profile、网络或持久存储。原生 `create` 完成一条合成输入后释放 Agent，把该合成会话记录复制到内存快照；原生 `resume` 调用夹具的 `open(mode:'write')` 一次，随后才注入第二条瞬态输入。输出为 2 次合成适配器请求（第二次历史含第一条和新增第二条），旧输入的原生 ID 保持不变，重新打开后至第二次注入前没有自动模型请求，工具体计数为 0，两个句柄已释放。它只表明当前打包运行时的这个内存往返可以重新载入合成历史，不等于重启或断电容忍、持久/原子准入、去重恢复、撤回已领取工作或原会话身份认证；该子类名称/空能力注册与快照追踪是夹具对运行时内部约定的依赖，不是稳定扩展点或可复用宿主层。`checkHost`、真实宿主接入及独立收件端验收仍未通过。

- 本轮只读复核记录见 [验收清单的请求分派边界](NATIVE-HOST-ACCEPTANCE.md)：`agent/request` 经 Agent 事件载体路由，`llm/stream` 前还有 `prepareCall`，正常的分步请求会直接使用 `preparedCall.stream`。这只是 0.3.0-rc.4 的源码对照，未增加成功的原生探针，也没有请求闸、单调用取消或宿主控制实现；不能把未完成的内存试验当作实测证据。
- 独立手动、非功能的请求水位探针 `test/request-cancel-probe.mjs` 使用打包 Cordis／AgentLoop、内存会话、确定性试模型和仅计数的无副作用测试工具，不改 Profile、真实权限、网络或宿主。通过临时监听 `agent/request` 在首步请求准备中挂起，等待原生转录已经含初始入队、`turn/start`、对该输入的原生队列移除和 `step/start`。此时调用 `a.cancel({kind:'user'})` 并释放监听；API Promise 随后回到 idle，`hookResumes` 的 `signal.aborted` 为 true，`turn/end` 为 aborted/user，没有用户消息、工具调用、适配器流开始、工具体执行或 Agent 错误，扣回记录不标成 claim 的 canceled。原生 Agent 句柄释放后，以独立 UUID 新建无输入的对照 Agent，其 idle 且无模型调用；两个句柄均已释放。
- 这是同一个 agent/request 钩子等待期间，取消该 Agent 的有界观察：不是持久化授权闸、请求准备前的原子撤销、扣回已领取后任意重试/工具/副作用可停止、单次调用取消、另一 ID 的撤销、原 ID 重新恢复或生产宿主证据。测试依赖安装的 rc.4 私有事件作用域、行为签名和瞬时内存替身，取消钩子之外的重试及边界前提需按验收清单分别证明。验收清单未变；原生隔离宿主仍待实现。
- 另一项独立手动、非功能的原生队列观察 `test/queued-remove-probe.mjs`：同一内存夹具、确定性适配器和仅计数的惰性测试工具；`tools/pre-execute` 只在合成首步将已发出的测试工具调用挂起。观察到首条输入已领取且请求／工具调用记录已生成（工具函数体计数 0），此时另一个独立待处理输入在到达适配器前由 `inbox.remove(id)` 精确移除并返回 `true`。随后仅对这个已开始调用的 Agent 显式执行 `agent.cancel({kind:'user'})`，释放临时挂起并等到空闲。日志出现 `user` 取消、`ABORTED_BEFORE_DISPATCH` 工具结果及该测试工具体计数 0。本轮再注入的新输入得到第二次合成请求，保留首条输入、被终止的调用／结果与新输入，并完成另一轮。两次独立进程退出 0，错误事件 0，该句柄与夹具已释放。此观察只涉及合成新输入与工具策略挂起，不能外推为进程被强杀、任意已运行模型／工具或外部副作用可中止、移除待处理项能追溯取消已领取工作、持久原子撤回、宿主隔离或恢复；`checkHost` 真实宿主流程及独立收件端验收仍未通过。
- 另一项手动、非功能的合成取消／重新挂接观察 `test/r273-restore-claim-probe.mjs`：在同一内存夹具中暂挂原生 `agent/pre-step`，首条合成输入已进入 `claim.pending`，原生 `user` 取消并释放钩子后恢复 idle；取消前的该记录不进入当前 `next-turn`／`next-step` 队列，取消结束后 `claim.pending`／`interrupted` 均为空，`turn/end` 为 aborted/user，适配器及惰性测试工具计数均 0。把该取消后的合成日志复制到内存快照，释放原句柄并重新 `resume` 后，新句柄 idle、队列及 claim 为空，没有自动重派或初始模型请求；此时同 ID 再 `resume` 被原生注册表以 `already exists` 拒绝，打开次数加一、现有句柄及调用数不变，不证明跨进程互斥。仅向新句柄注入新合成输入后出现一条确定性适配器请求并完成；新轮次的原生用户消息是这条输入，另有一条 `runtime-context` 的只读提示，无旧合成输入、迟回填文本或工具调用。独立进程退出 0；这是测试专用内存快照、协作式立即释放钩子和测试适配器，不是真实重启、原事件认证、持久原子入队／撤回、已启动模型／工具或外部副作用停止、宿主准入或 `checkHost` 验收；原生宿主仍待实现。

- 本轮补做固定 `c48cf131` 的 **reference-only** 检查，不是原生宿主：用独立的原样回环 HTTP 测试替身和本轮记录所用临时内存双替身（见[对应说明](NATIVE-HOST-ACCEPTANCE.md)）验证 `checkHost` 路径；默认缺 `canAdmit` 检查的简化内存双替身在 `accepted` 断言失败（退出 1），不能算固定检查通过。带 consent 检查的测试双替身独立进程退出 0，报告 `inboxCount:1`、`replyCount:1`、`withdrawal:cancelled`、`modelReplyVerified:false`、`dualDeviceVerified:false`。另用本包纯内存 `hostContract` 接该回环替身：首次 `accepted`/`countInputs:1`/`lookup:0`，显式测试回复 `sent` 且独立测试观察端计数 1；关桥重连只重放原件、广播收据 0、`admit` 累计 1，同件回复仍 `sent` 而观察端仍 1（该次复验走发送后角色的幂等回包，不证明失联后的恢复）。将同步 `admit` 暂挂后调用取消，取消 Promise 已返回 `suppressed` 而宿主 `presence` 仍 1；释放后原件收据被改为 `suppressed`，`withdraw` 从未调用，`lookup` 0、迟回复不发送、观察端 0。另一调度下的 `withdraw` 回 `removed` 时检查程序的 `cancelled` 是测试双替身的移除，不是运行时取消。它们只测得参考桥的协议/测试端时序，暴露回执键和单条撤回流所需的验证边界；未接 Windows 原生宿主、真实模型、持久恢复或真实 Concord，也无撤回后独立端取消计数，验收清单未因此通过。
- 另一项非实际执行、非功能的手动实验 `test/exec-host-registry-probe.mjs` 使用打包 rc.4 Cordis、内存会话及拒绝每次流的确定性适配器。根插件装载 `SandboxPolicyService`、`SandboxedFileSystem`、`SessionProjectionRegistry` 与 `ExecHostRegistry`。两个合成、无输入的普通 Agent 只完成启动并处于 idle；其内存根读到默认 `read-only`，`SandboxedFileSystem.checkedTarget` 在委托前拒绝这个合成路径并返回 `FS_SANDBOX_DENIED`。未试写文件，仅覆盖预检；不表示工具整体被拒绝或 Agent 已隔离。测试句柄可以登记并在列表中出现，`register` 返回函数；未调用句柄或 transport，transport 打开 0、确定性适配器流开始 0。独立进程退出 0，清理了夹具。没有持久权限、真实 Profile、模型、网络或宿主验收；注册由服务本身接受并不等于 run/call 成功，也不满足 `checkHost` 或恢复要求。
- 独立手动、非功能的内存对照 `test/r275-receipt-boundary-probe.mjs` 只向 `bindMention` 注入两层假对象：自造的原事件记录与 inbox 形状收集器，无 DSH 运行时、真实桥或网络。前者的「丢失回执」是 `followup` 写记录后测试替身主动抛错，不是原生回执故障。内存记录 `present` 且输入仍在待处理队列时，显式查询和同键重放仍为 `uncertain`、只调用一次 `followup`；测试观察器在查询中返回 `true` 零次，不能证明适配器的未领取正向确认分支、未知后稳定 ID 修复或其他别名汇聚。普通已确认待处理测试项可被绑定按确切 ID 移除并拒绝再次移除；操纵该双替身的记录或写入新测试项不能证明真实撤回、跨进程竞争或一致快照。误将测试输入移到自造「claimed」形状后的对照仍为 `uncertain`、无重投；该结果不证明稳定 ID 缺失根因或真实模型／工具体执行。验收清单与原生入口状态未变。
