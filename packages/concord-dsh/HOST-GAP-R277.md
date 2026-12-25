DSH 0.3.0-rc.4 缺失能力核对（Windows；仅打包源码只读，不是执行探针）

本轮核对的是安装包内的 @deepseek-ai/dsh 0.3.0-rc.4 与相邻源码目录；没有运行原生宿主、安装、设置 Profile 或接入 Concord。下列只说明当下版本里已观察到的接缝与未兑现的最小能力，不能据此断言以后版本或核心不会再提供。

| 建议的宿主职责 | 当前可核对的事实 | 对最小接入的影响 |
|---|---|---|
| 原会话准入与唯一领取 | `dsh-agent-loop/src/inbox.ts` 的 `claim()` 先清出 next-step 全部和下一项 next-turn，随后才发出逐项 claimed 事件；`src/agent.ts` 的普通 step 使用这一批，并在其后触发 pre-step。 | 单个观察事件不是对领取资格的原子预审；没有在原事件、规范与 claim 提交之间发现可用的默认准入协议。宿主仍需给出能明确接受／拒绝／未知的事实和结果回执，不能把观察日志当确认或持久防重。 |
| 稳定原事件与可信输送 | `dsh-agent/src/runtime-types.ts` 定义一般 Agent/Inbox；`dsh-agent/src/index.ts` 的 Agent 注册按 SessionId 建句柄；`dsh-session/src/store.ts` 描述本机 Session 发布和解除关联；`dsh-scope/README.md` 说明只有 scope-aware API 按其作用域隔离，任意 Cordis 服务仍可能跨上下文共享。 | SessionId、消息 ID、Concord eventId 并不天然是同一个身份。受理前需要有可信输入来源与对账记录；现有草稿的 `hostContract` 只校形状，不是该记录，也不是跨进程锁。隔离还需检查原会话工具可达权限，不能用 scope 标签、库可见性或回信标签代替。 |
| 已领取后仅停止该工作 | `dsh-agent/src/runtime-types.ts` 的 `CancelOptions` 仅公开 `keepInbox`；`dsh-agent/README.md` 说明默认 `cancel()` 清理队列，带 `keepInbox` 则仍中止本轮而保留待处理项，未提供能保持同轮继续的 step-only abort。 | 此核对不判断原生稳定 ID 问题的根因；本包也不能把全轮中断、模型前 `reject` 或阻止此条回信宣称为仅撤单条。每次后续步骤、重试与非重做副作用仍要由未来受信实现分别核实。 |
| 外部执行与扩展入口 | `dsh-exec-host/src/index.ts` 的一次运行信号可终止该运行的宿主处理器与远程进程；该包 README 另写已完成的副作用不撤销、当前无 shipped tool/profile 消费它。`dsh-cordis-host-runner/src/sandbox.ts` 明说 node:vm 的宿主沙箱目标是协作包的调用边界，并非强隔离。 | ExecHost 另一次远程运行的停止原语，不能直接等同 Agent 队列、模型轮次和回信的唯一撤回；未找到直接本包可用的原生准入工厂。不从这两种接缝绕过现有权限。 |

以上是源码职责核对，不是新增运行测试、独立收件端计数、跨进程恢复或可交付宿主结论。既有原生合成/纯内存观察见各轮包说明与验收清单草案。若监督方或核心提供获准的接缝/运行入口，先用独立测试核对同一稳定 eventId 的接受、未知、领取后停止和公开回信，再决定代码接线。未接触真实凭据或服务。
