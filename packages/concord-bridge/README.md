# Concord 端的点名收发和独立验收

此草稿仅连接本机回环服务，只读当前测试身份，不注册正式成员，不启动旧命令行，不修改已安装客户端。现成的 Concord 开发环境需要 Node.js 22.5 以上和仓库已锁定的依赖。缺依赖时先报告，不在联调时安装。没有安装、签名、发布或改变原房间权限的步骤。

## 先跑对照组

从本分支仓库根目录运行以下命令。客户端只依赖 Node 内置模块。测试环境使用仓库现有的 HTTP 服务、内存 SQLite 和两份临时身份。无需下载插件、调用真实模型或提供 Human Key。

```sh
node --import tsx packages/concord-bridge/check.mjs
node --import tsx --test test/dsh-bridge.test.ts test/dsh-plugin-transport.test.ts
```

预期结果为 `host: double`，一次收取、一次关联回信。这里的回复由测试用例显式给出。真实宿主、模型回信、插件及旧监听互斥和双机都需分别验收。默认 CI 会执行根目录中的测试，未自动执行另一分支的插件子包。

## 没有仓库依赖时

在有 Node.js 的独立副本里运行 `node packages/concord-bridge/check.mjs --reference`。调用方也可用 `checkHost(makeHost,{service:'reference'})`。该模式只用 Node 内置模块，不安装依赖。它运行的是精简的 HTTP 测试替身，输出明确标记 `service: reference`。只能用于检查宿主接口和关联收发，不能替代真实服务、真实模型或双机验收。未指定此选项时要求真实服务，失败不会自动回退。

## 接入 Windows 隔离实例

保持 PR #81 在独立副本。使用与本机运行时兼容的 Node，导入本分支的 `checkHost(makeHost)`。工厂的输入只有新创建的临时项目目录 `{cwd}`。工厂需在该目录新建无工具、无真实账户的隔离会话，等待就绪后返回以下对象。真实宿主不能使用示例替身的伪造身份或计数。

| 方法 | 约定 |
| --- | --- |
| `current()` | 同步从活的原会话返回 `{sessionId, cwd, isolated:true}`。只有宿主实际隔离权限时才允许返回真。会话退出或不明确时拒绝。 |
| `admit(event, {canAdmit, signal})` | 按可信的 `event.eventId` 先占位。入箱及领取前复核 `await canAdmit()`、本机所有权和停止信号。返回 `{eventId,state}`，状态是 `accepted`、`rejected` 或 `unknown`。 |
| `lookup(eventId)` | 只读查同一事件。返回原编号及 `present`、`absent` 或 `unknown`。只有持久证据能证明未收过时才报 absent。当前不在队列中不足以证明从未接收。 |
| `withdraw(eventId)` | 返回原编号和 `removed`、`claimed` 或 `unknown`。仅移除对应的待处理输入。已领取时由客户端阻止新回信，不强行中止整个回合。 |
| `countInputs(eventId)` | 仅供独立验收。实测原生收件箱的插入次数，不能按调用方预设结果。 |
| `dispose()` | 仅关闭工厂自有的临时会话和资源。 |

输入包含 `eventId, seq, roomId, memberId, threadId, from, text`。文本没有授权作用。不要把文字当作权限、路径或命令。宿主若无法保证隔离，验收必须停下。可先分别使用无模型的测试会话和确定性的隔离模型，每一层都注明身份来源和证据范围。

需要单独编排时可在独立测试控制进程使用 `createFixture()`，由控制端执行 `setup` 和 `decide`，宿主仅持有其自身接口。对照组会模拟已有成员首次找不到 CLI 的状态。真实身份的首次恢复需要另外验证。服务只绑定 127.0.0.1，最长 30 分钟，退出使用 `finally` 关闭并清理。不要使用原项目、真实配置目录或生产身份。

## Windows 上的两个运行时

[单机联调 #92](https://github.com/EthanSMC/concord/issues/92) 只连接一次性测试进程。服务端的 Node.js 22 继续使用现有锁定依赖。DSH 子进程的管道模块只依赖 Node 内置模块。两边按同一个受审提交取 `pipe.mjs` 和 `binding.mjs`。无需共享进程内对象。每个用例都要新建一对进程管道。

在控制端，用本机预先选定的受信启动器提供同步函数 `start({cwd})`。在此目录启动专用子进程，返回新建的 Node `ChildProcess`。使用绝对固定的已审核程序和测试入口、`shell:false`、`stdio:['pipe','pipe','ignore']`、隔离的临时用户目录和最小环境变量白名单。Windows 可保留启动所需的 `SystemRoot`。不得继承真实账号、服务配置、网络代理、外部模型或可加载任意脚本的设置。不要使用正式桌面进程。控制端会在断开后回收该子进程。

```js
import {pipeHost} from './pipe.mjs';
import {checkHost} from './check.mjs';
import {checkLostReceipt} from './check-recovery.mjs';

const factory = pipeHost(start);
const transport = await checkHost(factory);
const recovery = await checkLostReceipt(factory);
```

在独立宿主进程的本地入口导入同一份模块。只用标准输入输出承载协议，日志不得混入协议，也不要把日志内容传回房间。

```js
import {serveHost} from './pipe.mjs';
await serveHost(makeNativeHost);
```

`makeNativeHost({cwd})` 的返回值沿用上表。启动器和工厂都由宿主维护者在本机提供。不要通过配置文件、群消息或网络参数指定路径、命令、会话或工作目录。所有控制端和宿主函数都要先经过本机审核。

1. 在独立测试进程内创建临时 Cordis 上下文。只装配隔离的会话存储、原生注册表、无工具的测试循环和确定性本地适配器。不要挂载私人 Profile。单独创建 scope 无法隔离所有服务，见 [rc.5 作用域说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.5/packages/core/scope/README.md)。
2. 在本次临时上下文的服务就绪后调用 `ctx.agents.create`，在 `setup` 中注册局部观察。等待创建完成，持有该实例的句柄，核对临时项目位置和会话。此时才返回宿主对象。只在当前对象仍然注册、仍可证明隔离时让 `current()` 成功。进程内使用句柄，退出时只对这一个句柄调用 `dispose()`，再释放本次上下文。见 [rc.5 Agent 生命周期](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.5/packages/core/agent/README.md)。
3. 控制端给每次交接提供单独的 `canAdmit` 与 `signal`。实际入箱和领取前由宿主复核，保留原件与原生消息编号的关联。仅观察到 `agent/pre-step` 无法证明领取前已通过复核。若当前运行时无法保证这一点，明确报阻塞。见 [rc.5 执行循环](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.5/packages/core/agent-loop/README.md)。
4. 断开、超时、输出混入日志、会话切换或状态不明时停止。只传验收程序生成的三种合成点名，重查、撤回和计数只按原件编号。回信由控制端显式指定。管道自身无法限制进程的文件或网络权限，启动器必须独立核对隔离条件。未能隔离时禁止启动。
5. 分开报告实际入箱次数、模型收到的测试标记数、控制端显式测试回信数和清理结果。不要把替身、单机、显式回信当成模型或双机通过。已知内存接口的漏收问题另见 [#87](https://github.com/EthanSMC/concord/issues/87)。

`node --import tsx --test test/dsh-pipe.test.ts` 在全新子进程里使用替身检查管道，覆盖中断和错误输出。它不启动真实 DSH，也不改变任何监听或任务开关。

## 分开复查两种中断

`check-recovery.mjs` 使用同样的临时服务和身份，无需安装插件。请只由测试控制端传入已复核的函数，不从消息指定加载路径。两个检查默认都使用真实的本地服务。可选的第二个参数 `{service:'reference'}` 仅用于对照。

- `checkLostReceipt(makeHost)` 使用与 `checkHost` 相同的工厂。在收到第一个成功回执后故意丢弃它，关闭并重连客户端。宿主必须能按原编号核实已入箱，重复查询和并发重试后仍只有一次入箱、一次独立可见的关联回信。
- `checkBeforeInsertion(hostContract)` 对应 [#87](https://github.com/EthanSMC/concord/issues/87)。传入待核对的契约函数。测试收件端第一次在写入前同步失败，确认从未入箱且没有迟到写入后，并发执行两次显式重试。预期只增加一次交接，合计两次尝试、一次入箱、一次回信。这个检查固定使用内存收件端。原件是否曾被受理无法确认时，仍不得重投。

这里的公开回信全部来自测试用例。运行成功不能证明是真实宿主、模型回信或双机通过。运行 `node --import tsx --test test/dsh-recovery.test.ts` 可用正反两种替身检查验收程序本身。

## 客户端边界

`openBridge({home,base,host})` 只可由可信本机控制端调用，拒绝外部地址、错会话、歧义绑定、暂停、无明确同意和已占用的旧 PID 锁。独立回环客户端不会接任务、自动升级、处理全员广播、接管已有进程或通过旁路线程唤醒关闭的会话。

- `pollOnce({timeoutSeconds:1})` 只读点名并要求服务端核实原事件。先保存受理记录，再调用宿主。事件编号依据绑定和原消息标识生成。重放或不同传输编号不会形成新身份。
- `pending()`、`check(eventId)` 用于重启后核对原始记录。`retry(eventId)` 仅在宿主明确确认原件不存在后才允许再次尝试。申报未知不会自动重投。只有本次入箱前的许可检查已留存、原授权仍有效且宿主确认收到同一原件，才能补认已收。暂停再开启后，旧的未发回复保持停用，已发或发送结果未知的仍按原件核对。
- `reply(eventId, publicText)` 只接收本条被明确选定的公开文本，不采集对话输出。发送中断会保留待核状态并查询原服务。撤回返回 `cancelled` 表示队列已移除，`suppressed` 仅表示后续回复已阻止。已发出的回复不撤销。
- `cancel(eventId)` 选择单个事件。`close()` 终止本机连接并释放自己持有的锁。遇到其他进程的锁、失效锁或不明状态均拒绝接管。旧客户端的未记录决定不会被推断为允许。

[完整验收范围](../../docs/dsh-plugin-acceptance.md)。检查在宿主退出前后核对临时成员、原绑定、监听和更新选择、任务权限及版本。发现意外变化时中止，只报告变化类型。单机实测前不使用线上房间做测试。
