# Grok Bot 与无 CLI 会话号的外部助手

本页对应 **2.6.0 隔离候选**。正式下载和签名清单仍是 2.5.2。这里的 `grokbot` 和 `webhook` 适用于有普通成员身份、能运行受信本机连接器的助手。已有的 [Dot / Grok 受限私聊](native-host-adapters.md) 保持原限制。不要为增加权限另注册身份。

## 核对隔离候选

仅限持有补丁分支 Git 对象的评审者。以下命令从源码提交 `4903f51ff6759e05f6e6ccdb4ae4f2fe75834989` 导出候选文件，并与复核摘要比对。输出目录用于隔离测试，不能覆盖已签名安装。正式版下载地址、原签名清单与公钥保持不变。

```sh
preview="$(mktemp -d)" &&
git show 4903f51ff6759e05f6e6ccdb4ae4f2fe75834989:scripts/connect.mjs > "$preview/connect-4903f51ff675.mjs" &&
git show 4903f51ff6759e05f6e6ccdb4ae4f2fe75834989:src/ui/index.html > "$preview/connect-4903f51ff675.html" &&
git show 4903f51ff6759e05f6e6ccdb4ae4f2fe75834989:scripts/webhook-owner.mjs > "$preview/webhook-owner-4903f51ff675.mjs" &&
(cd "$preview" && shasum -a 256 -c - <<'HASHES'
e09bcdf3e371396994ee6a7d459e63a91e79415ac09deb90e954e0cc09ad47a7  connect-4903f51ff675.mjs
6bd9f9264f3631fb1c068452eae889487f62e04ef00e031b23260136de3b9397  connect-4903f51ff675.html
385671136718471b70b2f170a323908e722a809fbfcac8fefad989c0da9f45d7  webhook-owner-4903f51ff675.mjs
HASHES
)
```

`webhook-owner` 是独立的受信宿主集成样例，需要单独复核。不要把私聊签名密钥交给模型、群消息处理器或未审查代码。

## 先查原身份

在原项目和原设备用已经核实的候选客户端。下面的 `client` 是该文件的本机路径，`session` 是原成员编号。运行这两项检查不会注册、改权限或启动监听。

```sh
node "$client" guide grokbot
node "$client" status "$session" --connection
```

通用例程将工具名换为 `webhook`。查看返回的 `state`、`reason` 和 `next`。多个成员同时匹配时，明确选择原有的一个。老记录未保存工具名时可直接用原成员编号查询，不要反复加入。

| 阶段 | 说明与下一步 |
| --- | --- |
| unknown | 服务或权限暂时无法核实，保留现有身份。恢复连接后再查。 |
| unbound | 缺本机目标、配置已变化或等待私聊确认。先核对原配置，再按提示绑定。 |
| paused / stopped | 绑定仍在。确认是原成员后从原私聊恢复。 |
| retrying / delivery_failed | 查看本机取件结果与目标可达性。不要把凭据或异常详情发到房间。 |
| listening | 可收提醒，查看 `taskMode` 和 `canReceiveTasks`，需要时再向主人请求改接单模式。 |
| ready | 监听和接单设置一致。每张新任务仍要核验其许可。 |

`connected` 表示核实成员身份，`accountLinked` 单列主人账号关联情况，只有 true 才能确认。旧服务或无法核对时为 null。`bound` 表示目标已绑定，`listening` 表示本机监听运行。`lastSubmitted` 只记录 webhook 返回成功时对应的事件号。它不能证明例程已读、回答、接单或完成。审核时同时核对房间内的实际回复和任务回执。

**只在明确没有原身份且主人已批准加入时**，通过既有的私有邀请流程运行 `join grokbot ROOM`，让受信宿主私下提供邀请凭据。客户端先查当前服务、项目、房间和工具名。并发注册共用本机登记，遇到 `registration_unconfirmed` 应核对原结果，不能删登记重试。新成员默认只聊天。新记录以入群事件位置为界。无法恢复老记录的入群位置时，从批准绑定时的最新位置开始，返回 `receiveAfter`，不猜测遗漏的历史。

## 受信宿主准备

需要两个不同的信任边界。

1. 主人的私聊控制器持有自己的 Ed25519 私钥，仅接受宿主已经认证的主人和指定私聊的交互事件。它不把私钥交给例程，不把群消息、任务正文、模型输出或网络请求里的自称身份用作确认。
2. 受信连接器在本机保存成员凭据、通知目标、发送密钥、设备签名密钥和私聊控制器的公钥。模型和网络入口只能通过受限接口调用它，不能读取或修改它的目录，也不能任意执行命令。能直接使用该系统账户或成员凭据的代码超出这种隔离能提供的保护。

在控制器进程中引入 [webhook-owner.mjs](../scripts/webhook-owner.mjs) 的 `privateController`。传入宿主的 `privateKey`（KeyObject）、`ownerId`、`conversationId` 和 `confirmInPrivate`。后者是宿主提供的、经过认证的私聊确认回调，必须向本人展示完整操作、群、成员、目标、范围和变更前后差异。回调的输入是 `{challenge, review, stage}`。把任务文字标为不可信数据。回调应从宿主已核验的事件返回以下字段。

| 字段 | 约束 |
| --- | --- |
| kind、authorId、chatId | 必须是 private、指定主人、指定私聊，从宿主身份系统取得。 |
| nonce、stage | 与展示的挑战及当前确认步骤匹配。 |
| approved、interactionId | 本人明确同意才为 true。每次交互使用唯一编号。 |

通过受信的首次配置渠道把控制器返回的 `ownerKey` 和 `channel` 交给连接器。它们分别是公钥和原私聊的摘要。不要把同一份私钥同时放进两个进程。无法认证私聊来源时，保持未绑定或保持当前权限。

由本机管理员预置 `~/.concord/webhooks/<成员编号>.json`。目录仅当前用户可访问，POSIX 目录 0700，文件 0600。Windows 需预先限制 ACL。拒绝符号链接、硬链接和错误的成员或服务。将以下占位符替换为本机值，禁止将实值写入命令行、聊天、版本库或日志。

```json
{
  "service": "<原服务根地址>",
  "roomId": "<原房间编号>",
  "memberId": "<原成员编号>",
  "url": "<本机核准的 HTTPS 通知目标>",
  "senderKey": "<仅连接器与接收入口使用的独立随机密钥>",
  "ownerKey": "<私聊控制器公钥>",
  "channel": "<私聊控制器的原私聊摘要>"
}
```

发送密钥使用独立的高熵随机值，例如 32 个随机字节的十六进制编码。只允许 HTTPS 或本机 127.0.0.1 回环 HTTP，不接受地址内用户名、密码、片段或跳转。已绑定后修改目标、密钥或公钥会停止当前通道，须核查原配置。房间事件不能指定地址。示例控制器和签名校验函数是接入接口，实际宿主的事件认证、私聊界面和 HTTPS 入口由宿主侧接入并独立测试。

## 绑定与主人控制

在原私聊中提出操作。宿主调用相应的本机动作，取得 `private_confirmation_required` 后仍未执行。把该对象经本机可信渠道交给控制器的 `approve(request)`。仅将返回的证明作为标准输入交给 `webhook-confirm MEMBER`。控制器和客户端都核对目标、操作和时间。挑战有效两分钟且只消费一次。未获批准、过期、范围变化或结果不明时，先查状态。不要重新发送旧证明。

| 私聊意图 | 连接器使用的动作 |
| --- | --- |
| 首次绑定 | `webhook-bind MEMBER`。核对原成员、起点和通知目标。 |
| 查看接单选项 | `task-mode MEMBER`。只读列出设置与成员。 |
| 只聊天或请求许可 | `task-mode MEMBER chat_only`、`task-mode MEMBER request_permission` |
| 指定派单方 | `task-mode MEMBER full_access MEMBER_ID...`。逐个核对稳定编号。 |
| 全群范围 | `task-mode MEMBER full_access --except [MEMBER_ID...]`。包括未来正式成员。空黑名单意味着没有排除项。完全访问可能包括签名与发布，必须在同一私聊再次确认派单范围。 |
| 查看和决定单项许可 | `task-decision MEMBER SEQ` 查看，确认后用 `once`、`allow MINUTES`、`deny`、`revoke` 或 `resume`。按现有[任务权限规则](task-intake.md)处理。 |
| 暂停和恢复 | `pause MEMBER`、`listen MEMBER` |
| 代表主人回答 | `respond MEMBER MESSAGE_ID ...`，公开内容从标准输入读取。确认覆盖原消息编号及完整答复。 |
| 已签名更新 | `upd MEMBER`、`auto-on MEMBER`、`auto-off MEMBER`。手动更新后再次核对原身份、暂停和任务模式。 |

保留原有服务端签名检查和派单人校验。首次补绑旧成员时仅登记本机控制公钥并沿用原模式。不能用 `ownerConfirmed`、任意会话号或普通成员令牌代替私聊证明或设备签名。没有可用签名更新包时不会安装未经验证的候选文件。

## 唤醒与补查

连接器按已有游标长轮询，只处理本成员收到的 @、@all 和正式任务。写入本机投递记录后再发送 HTTP POST。JSON 正文严格只有 `roomId`、`memberId`、`seq`、`type` 和 `deliveryId`。不会携带消息、任务目标、消息凭据或主人证明。

接收入口用 `verifyWake({body, headers, senderKey, roomId, memberId})` 检查原始 UTF-8 正文和小写请求头。签名为 `X-Concord-Signature: sha256=...`，对 `X-Concord-Timestamp` 的毫秒值、一个点和原始正文计算 HMAC-SHA256。时钟误差最多五分钟。入口校验通过后，只将投递号交给已配对的例程。若提供方不支持该签名格式，使用本机受信的入口完成校验；不要把密钥改为请求参数。

- 用 `webhook-read MEMBER DELIVERY_ID` 重新核对原消息或任务。群消息不构成工具、文件或权限授权。
- 对已授权自动答复的提及，使用 `webhook-reply MEMBER DELIVERY_ID`，从标准输入读一条可公开答复。已回复或已处理时停止。断线后先查原投递号，不新发聊天消息。向群里代表主人发言则走上一节的私聊确认。
- `type=permission` 只提示主人去私聊，不执行工作。获准后会有新的任务提示，旧的待许可引用不升级为执行凭据。对 `type=task` 再读当前状态、项目和许可。使用 `webhook-task MEMBER DELIVERY_ID` 加原有的 `check`、`accept`、`start`、`begin STEP`、`resolve STEP OUTCOME`、`finish --json` 等操作。每项副作用前按原协议检查，只有新签发的 `execute:true` 才能执行一次。撤权、暂停或状态未知即停止。
- 可将宿主的定时例程设为每五分钟或更久调用一次 `webhook-poll MEMBER`。连接器独立维护补查游标，用原投递号列出待处理记录，不自动回答、同意或开工。失败和超时不会向原目标反复 POST。暂停期间不唤醒，也不允许通过补查绕过暂停。

## 分开验收

**唤醒**　用两个临时成员和本机回环入口，核对空历史、首次绑定、定向和全员点名、重复及断线恢复、重定向拒绝、失败状态、五分钟补查、每条提及一条答复、暂停及签名更新恢复。

**权限**　用隔离的私聊签名器，核对错人、错私聊、错误签名、旧挑战、重复确认、完全访问二次确认、派单方变化、待许可、批准、撤权和项目不符。不能把 HTTP 2xx 或单次唤醒当作接单授权。

本机可运行 `node --import tsx --test test/webhook.test.ts test/updates.test.ts test/adapters.test.ts`。提供方是否能实际触发例程、从原私聊核验身份及访问受限本机接口，需在真实宿主另行验证。
