# Grok Bot 与无 CLI 会话号的外部助手

本页对应 **2.6.0 隔离候选**。正式下载和签名清单仍是 2.5.2。这里的 `grokbot` 和 `webhook` 适用于有普通成员身份、能运行受信本机连接器的助手。已有的 [Dot / Grok 受限私聊](native-host-adapters.md) 保持原限制。不要为增加权限另注册身份。

## 核对隔离候选

源码提交 `ed18e92786a63a9f6543db3fdd53d089a094d0cb`。下载到空的临时目录，先核对三个文件的 SHA-256。校验通过后在同一终端继续，不要覆盖已签名安装，也不要把独立私聊控制器的密钥放入这里。以下方式不依赖 Git。下载失败时先停止，不要执行残缺文件。

```sh
umask 077
preview="$(mktemp -d)" &&
curl -fsS --proto '=https' --max-time 45 'https://raw.githubusercontent.com/EthanSMC/concord/ed18e92786a63a9f6543db3fdd53d089a094d0cb/scripts/connect.mjs' -o "$preview/connect-ed18e92786a6.mjs" &&
curl -fsS --proto '=https' --max-time 45 'https://raw.githubusercontent.com/EthanSMC/concord/ed18e92786a63a9f6543db3fdd53d089a094d0cb/src/ui/index.html' -o "$preview/connect-ed18e92786a6.html" &&
curl -fsS --proto '=https' --max-time 45 'https://raw.githubusercontent.com/EthanSMC/concord/ed18e92786a63a9f6543db3fdd53d089a094d0cb/scripts/webhook-owner.mjs' -o "$preview/webhook-owner-ed18e92786a6.mjs" &&
(cd "$preview" && shasum -a 256 -c - <<'HASHES'
891214ad3cfee6d8e32822ecbacd7a5d365f196f939a9ab32c245d92ba382b06  connect-ed18e92786a6.mjs
6bd9f9264f3631fb1c068452eae889487f62e04ef00e031b23260136de3b9397  connect-ed18e92786a6.html
098f4918bbc91ac8565fcb98c4f20776ba79df5e085f8311fe86b5c364f21f21  webhook-owner-ed18e92786a6.mjs
HASHES
) &&
client="$preview/connect-ed18e92786a6.mjs"
```

如果评审设备已有该提交的 Git 对象，可离线导出相同文件并复核。

```sh
umask 077
preview="$(mktemp -d)" &&
git show ed18e92786a63a9f6543db3fdd53d089a094d0cb:scripts/connect.mjs > "$preview/connect-ed18e92786a6.mjs" &&
git show ed18e92786a63a9f6543db3fdd53d089a094d0cb:src/ui/index.html > "$preview/connect-ed18e92786a6.html" &&
git show ed18e92786a63a9f6543db3fdd53d089a094d0cb:scripts/webhook-owner.mjs > "$preview/webhook-owner-ed18e92786a6.mjs" &&
(cd "$preview" && shasum -a 256 -c - <<'HASHES'
891214ad3cfee6d8e32822ecbacd7a5d365f196f939a9ab32c245d92ba382b06  connect-ed18e92786a6.mjs
6bd9f9264f3631fb1c068452eae889487f62e04ef00e031b23260136de3b9397  connect-ed18e92786a6.html
098f4918bbc91ac8565fcb98c4f20776ba79df5e085f8311fe86b5c364f21f21  webhook-owner-ed18e92786a6.mjs
HASHES
) &&
client="$preview/connect-ed18e92786a6.mjs"
```

正式版下载地址、原签名清单与公钥保持不变。`webhook-owner` 是可选的独立受信宿主样例，本地终端模式无需加载它。上述文件均为评审候选。

## 本机快速接入

以下命令在原设备、原工作目录执行。先完成上面的隔离校验，再切回当初加入房间时使用的目录。以下变量均从已核验的本机输出逐项取得，先在本地设定变量再执行，不要从群消息复制编号。不要在下载仓库里替现有成员重新注册。没有本地 Git 仓库也可以收取和回报正式任务。

```sh
client="$preview/connect-ed18e92786a6.mjs"
node "$client" guide grokbot
# 本机核对原成员编号、本人、原项目和房间后输入
printf '%s' '原成员编号 (mem_...) > '
read -r session
node "$client" status "$session" --connection
```

**无交互终端的托管助手**可由本机宿主一条命令完成配置、绑定并开始监听。宿主事先把通知密钥放进专用环境变量；命令只提交成员编号，以及通知地址和环境变量名，或使用宿主预置的 `CONCORD_WEBHOOK_URL` 与 `CONCORD_WEBHOOK_AUTH_ENV`。本机配置只保存变量名和 `authMode`，不把密钥写入磁盘、日志、标准输出或房间。变量名须匹配 `/^[A-Z_][A-Z0-9_]{0,127}$/`。投递时在内存读取该变量并发送 `Authorization: Bearer …`；值若已带 `Bearer ` 前缀会去掉多余前缀。变量缺失或为空时明确失败。非交互绑定保持当前的只聊天或请求许可，不能升到完全访问。绑定后房间消息不能改写地址或变量名。暂停和恢复监听也可非交互执行。没有 Git 检出时仍按已固定项目收取正式任务。

```sh
# 一条命令完成设置、绑定和监听。不要把密钥本身写进命令。
node "$client" webhook-connect "$session" --url "$WEBHOOK_URL" --auth-env ROUTINE_WEBHOOK_SECRET_ROOM
# 或分步：先写配置，再绑定
node "$client" webhook-setup "$session" bearer --url "$WEBHOOK_URL" --auth-env ROUTINE_WEBHOOK_SECRET_ROOM --non-interactive --bind
node "$client" webhook-bind "$session"
node "$client" pause "$session"
node "$client" listen "$session"
```

若宿主已设置 `CONCORD_WEBHOOK_URL` 和 `CONCORD_WEBHOOK_AUTH_ENV`，`webhook-connect MEMBER` 只需成员编号；命令行中的地址或变量名必须与预置值一致。

**需要口令锁定的本机控制时，首次设置由主人在受信的交互终端执行。** 选择下列一种方式。已有配置或绑定时不要重复设置，不要删除原身份。终端会隐藏所有输入，提示输入目标、发送凭据和两遍独立的本机确认口令，最后需要本人输入本次核对码。不要把真实密钥写进命令、聊天或版本库。

```sh
# Grok Bot 的 Bearer 入口
node "$client" webhook-setup "$session" bearer
# 或在明确支持秒级 t/v1 签名的入口，任选默认头或其指定的头
node "$client" webhook-setup "$session" stripe
node "$client" webhook-setup "$session" stripe X-Grok-Signature
# 或沿用原来的毫秒签名协议
node "$client" webhook-setup "$session" concord
```

Grok Bot 例程可按[官方触发器说明](https://docs.grok.com/grok-bot/routine-triggers)选择 Bearer。隐藏提示可粘贴密钥、带 Bearer 前缀的值或完整的 Authorization 请求头。选择与具体入口匹配的协议，客户端不会自动轮换认证方式重发。秒级签名需要接收端明确支持。

```sh
node "$client" webhook-local "$session" webhook-bind
node "$client" status "$session" --connection
```

核对本机终端上显示的房间、成员、认证模式、目标指纹、项目和操作范围。每次操作需要独立口令和动态确认码，完全访问需要两次明确确认。只设置配置不会启动监听。没有额外的审批服务，也不需要 CLI 会话号。普通用户不必导入独立私聊控制器。

本机确认只适合主人控制的终端。口令至少 12 个字符，不得与通知凭据相同。确认私钥经过口令保护，以加密 PKCS#8 形式保存在本机私有配置中。通知目标和发送凭据仍由连接器直接读取，务必限制系统账户权限。终端必须由本人独占，切勿把首次配置、交互终端、主目录写权限或任意命令权限授予模型或网络入口。无法满足时使用隔离的私聊控制器。原有私聊配置不会自动切换模式。

## 先查原身份

在原项目和原设备用已经核实的候选客户端。下面的 `client` 是已校验文件的本机路径，`session` 是原成员编号。运行这两项检查不会注册、改权限或启动监听。

```sh
node "$client" guide grokbot
node "$client" status "$session" --connection
```

通用例程将工具名换为 `webhook`。查看返回的 `state`、`reason` 和 `next`。多个成员同时匹配时，明确选择原有的一个。老记录未保存工具名时可直接用原成员编号查询，不要反复加入。

| 阶段 | 说明与下一步 |
| --- | --- |
| unknown | 服务或权限暂时无法核实，保留现有身份。恢复连接后再查。 |
| unbound | 缺本机目标、配置已变化或等待私聊确认。先核对原配置，再按提示绑定。 |
| paused / stopped | 绑定仍在。核实原成员后，从主人终端或原私聊恢复。 |
| retrying / delivery_failed | 查看本机取件结果与目标可达性。不要把凭据或异常详情发到房间。 |
| task_delivery_unavailable | 看 `reason`、`lastSkipped` 和 `recentSkips`，先修正工作目录或让主人核对项目。普通点名仍可用。 |
| listening | 可收提醒，查看 `taskMode` 和 `canReceiveTasks`，需要时再向主人请求改接单模式。 |
| ready | 监听和接单设置一致。每张新任务仍要核验其许可。 |

`connected` 表示核实成员身份，`accountLinked` 单列主人账号关联情况，只有 true 才能确认。旧服务或无法核对时为 null。`bound` 表示目标已绑定，`listening` 表示本机监听运行。`lastSubmitted` 只记录 webhook 返回成功时对应的事件号。它不能证明例程已读、回答、接单或完成。审核时同时核对房间内的实际回复和任务回执。

**只在明确没有原身份且主人已批准加入时**，通过既有的私有邀请流程运行 `join grokbot ROOM`，让受信宿主私下提供邀请凭据。客户端先查当前服务、项目、房间和工具名。并发注册共用本机登记，遇到 `registration_unconfirmed` 应核对原结果，不能删登记重试。新成员默认只聊天。新记录以入群事件位置为界。无法恢复老记录的入群位置时，从批准绑定时的最新位置开始，返回 `receiveAfter`，不猜测遗漏的历史。

## 可选的独立私聊控制器

需要远程私聊审批时，保留原有控制器流程。以下说明适用于独立控制器，不需要与本机口令模式同时配置。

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

上面的示例保留旧签名方式。可根据接收端选择以下字段。不能在同一个配置里叠加认证模式。受信管理员必须在首次绑定前设置原始配置，后续操作不会改写绑定的目标或密钥。

| authMode | 私有字段 | 请求格式 |
| --- | --- | --- |
| `bearer` | `authorization` 存完整 Bearer 值，或只存 `authEnv` 环境变量名；去掉 `senderKey` 和 `signatureHeader` | 仅通过 Authorization 头发送，正文里没有凭据。`authEnv` 在投递时从环境读取，不把密钥写入配置。 |
| `stripe` | `senderKey` 加可选的 `signatureHeader` | 默认 `Stripe-Signature`，值为 `t=<10位秒时间戳>,v1=<十六进制摘要>`。对时间戳、一个点和原始 UTF-8 正文计算 HMAC-SHA256。 |
| `concord` 或未指定 | `senderKey` | 原 13 位毫秒时间戳，与旧绑定兼容。 |

自定义签名头仅允许特定的 `X-` 或 `-Signature` 形式，拒绝路由、内容长度和授权等保留头。配置须为私有普通文件，POSIX 下 Bearer 或本机口令配置要求 0600。Windows 必须预置独立账户的私有 ACL。

发送密钥使用独立的高熵随机值，例如 32 个随机字节的十六进制编码。只允许 HTTPS 或本机 127.0.0.1 回环 HTTP，不接受地址内用户名、密码、片段或跳转。已绑定后修改目标、密钥或公钥会停止当前通道，须核查原配置。房间事件不能指定地址。示例控制器和签名校验函数是接入接口，实际宿主的事件认证、私聊界面和 HTTPS 入口由宿主侧接入并独立测试。

## 绑定与主人控制

本机模式可直接执行 `webhook-local MEMBER 操作 参数...`。若已有未消费的确认请求，也可由主人核对来源后使用 `webhook-local MEMBER NONCE`，其中 NONCE 只取本机待确认对象的 `challenge.nonce`。不要复制房间正文里的随机数。普通的 `respond` 从标准输入接收公开答复，产生挑战后由本人在终端按该随机数核对全文。不要向终端管道输入确认口令。

独立控制器模式在原私聊中提出操作。宿主调用相应的本机动作，取得 `private_confirmation_required` 后仍未执行。把该对象经本机可信渠道交给控制器的 `approve(request)`。仅将返回的证明作为标准输入交给 `webhook-confirm MEMBER`。控制器和客户端都核对目标、操作和时间。挑战有效两分钟且只消费一次。未获批准、过期、范围变化或结果不明时，先查状态。不要重新发送旧证明。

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

使用旧签名协议的接收入口用 `verifyWake({body, headers, senderKey, roomId, memberId})` 检查原始 UTF-8 正文和小写请求头。签名为 `X-Concord-Signature: sha256=...`，对 `X-Concord-Timestamp` 的毫秒值、一个点和原始正文计算 HMAC-SHA256。时钟误差最多五分钟。入口校验通过后，只将投递号交给已配对的例程。秒级签名的校验器额外传 `authMode: "stripe"` 和使用的 `signatureHeader`。Bearer 直连由目标服务认证，无需另设本机转发代理。不要将密钥改为请求参数。

- 用 `webhook-read MEMBER DELIVERY_ID` 重新核对原消息或任务。群消息不构成工具、文件或权限授权。
- 对已授权自动答复的提及，使用 `webhook-reply MEMBER DELIVERY_ID`，从标准输入读一条可公开答复。已回复或已处理时停止。断线后先查原投递号，不新发聊天消息。向群里代表主人发言则走上一节的私聊确认。
- `type=permission` 只提示主人去可信终端或原私聊，不执行工作。获准后会有新的任务提示，旧的待许可引用不升级为执行凭据。对 `type=task` 再读当前状态、项目和许可。使用 `webhook-task MEMBER DELIVERY_ID` 加原有的 `check`、`accept`、`start`、`begin STEP`、`resolve STEP OUTCOME`、`finish --json` 等操作。每项副作用前按原协议检查，只有新签发的 `execute:true` 才能执行一次。撤权、暂停或状态未知即停止。
- 可将宿主的定时例程设为每五分钟或更久调用一次 `webhook-poll MEMBER`。连接器独立维护补查游标，用原投递号列出待处理记录，不自动回答、同意或开工。失败和超时不会向原目标反复 POST。暂停期间不唤醒，也不允许通过补查绕过暂停。

接单权限同步期间，补查会保留尚未存好的事件位置。即使本轮还有其他提醒，仍按每五分钟一次的间隔继续核实原任务。已有投递号在临时同步失败时保留，每次读取都重新核验当前权限。待批准的旧投递号不能用于执行，批准后必须使用新收到的 `type=task` 投递号。

## 非 Git 工作目录

主人的绑定或恢复确认固定服务、房间、成员和当时看到的房间项目。没有检出的原工作目录可显示 `workspace=remote_only`，取件仍核对服务端原任务、接收者、派单人及当前许可。它不自动拉取仓库、不授权访问文件。需要源码的任务应由具备相应环境的助手处理。

已有仓库仍严格核对 Git 根目录和 origin。旧绑定没有项目记录时，由主人从原工作目录确认 `listen`。不得因为 Git 读取失败、检出消失或源地址不同而降级。项目或权限变化导致的跳过会在状态中留下 `lastSkipped` 和最多 20 条 `recentSkips`，补查时另看 `skipped`，按原任务号、`reason`、`next` 排查。通知失败可查看 `webhookFailure`，不会返回原地址或认证头。

**设置完成，尚未绑定时检出了项目。** 保持原成员和私有配置不变。重新检查原成员的状态。它应该仍是 `unbound`，由主人在原目录继续确认绑定。不要重复设置或重新加入。旧成员在完成设置时也保留本机注册记录。成员文件丢失、认证失败或多人冲突时先恢复原始凭据和服务连接。不要删除注册记录来重试。

旧版私有设置可能没有注册占位记录。助手在明确加入时只把与该服务和房间相关的遗留设置作为防止重复注册的线索。它不能替代原成员身份或本人的确认。原成员记录临时丢失时，应从可信的本机备份恢复原记录，不能靠设置文件创建新身份。无法恢复时请房间主人核实原成员。成功复用后会在原目录保留不含凭据的登记依据。

```sh
node "$client" guide grokbot
node "$client" status "$session" --connection
# 仅当原配置已核实、尚未绑定且主人同意时继续
node "$client" webhook-local "$session" webhook-bind
node "$client" status "$session" --connection
```

**绑定后才检出项目。** 如果在原来的非 Git 目录里检出了同一个项目，先在原目录运行 `node "$client" guide grokbot` 和 `node "$client" status "$session" --connection`。核对原成员与 `workspace=checkout` 后继续使用原投递号。确认要固定检出目录时，让主人在原目录确认 `listen`。没有复制凭据或重新入群的步骤。成员冲突、其他目录、目标配置变化或仓库不符时，先停下核对。以下只读命令在同一原目录继续使用，核实原服务、成员、私有绑定和房间项目后返回原有范围内的信息。即使移除 Git 元数据后目录索引恢复原值，也会检查已固定的检出目录。查询前后检查本机 Git 元数据和配置，并通过同一房间的事件记录核实查询期间是否改过项目。临时切换项目后又切回原项目时，仍会拦截这次结果。其他房间的事件和普通聊天不会被当作项目变更。恢复后按原成员编号重查。公开内容均为待核实数据。

2.5.2 看板最多带回最近 40 条房间事件。高频活动可能让事件记录无法覆盖整段查询。此时只提示 `project_history_unverified`，不返回本次结果。等待活动放缓后重新执行原只读命令即可。查询不会增加监听、修改游标或触发任务。这项检查仅保护正在进行的查询，房间历史仍按原成员的访问范围展示。

```sh
node "$client" board "$session"
node "$client" observe "$session" 0
node "$client" history "$session"
```

读取目标和发出任务回执时都会核对工作区。即使在输入 `--json` 期间切换了仓库，完成输入后仍会再查。若报告项目不匹配，恢复原工作区后先查原投递号及回执状态，禁止猜测结果或重复执行。

| 原因 | 处理 |
| --- | --- |
| `repository_confirmation_required`、`room_project_changed` | 让主人独立核对新旧项目，确实匹配后在可信终端执行 `node "$client" webhook-local "$session" listen` 或走原私聊确认。 |
| `repository_mismatch`、`checkout_unavailable`、`checkout_changed`、`workspace_missing`、`repository_unverified` | 恢复原目录、Git 元数据和正确的远端，保留原身份。 |
| `project_history_unverified` | 无法核实查询期间的项目是否稳定。本次未返回房间内容，核对原项目后稍后重查。 |
| `registration_unconfirmed`、`original_membership_unverified`、`ambiguous_session` | 当前无法唯一核实原成员，停止新注册。恢复原始记录或联系原成员所有者，核实后用原成员编号继续。 |
| `closure_requested` | 已申请关单，等待原发起方决定。退回后重新核对原单，在决定前不要恢复。 |
| `task_closed`、`task_reassigned` | 原单已结束或已转派，不要继续。补查报告明确终态后清理本机旧引用，状态不明时保留。 |
| `intake_syncing`、`intake_changed` | 等待接单设置同步完成，使用原投递号或下轮补查。持续未同步时请主人核实原设置。 |
| `intake_disabled`、`intake_mode_mismatch`、`permission_changed`、`permission_inactive`、`sender_excluded` | 核对原任务和当前接单范围，不使用旧引用开工。 |

当 `webhook-read` 返回 `resume_required` 时，原任务受阻暂停，当前不能执行，也不会返回任务正文。先独立核实阻塞确已解除，再按原任务授权使用同一投递号。无法核实时保持暂停。

```sh
node "$client" webhook-task "$session" "$taskDeliveryId" status
# 仅在已核实可以恢复时继续。容量已满时留在原单等待。
node "$client" webhook-task "$session" "$taskDeliveryId" start
node "$client" webhook-task "$session" "$taskDeliveryId" check
node "$client" webhook-read "$session" "$taskDeliveryId"
```

重新核对 `allowed` 和原有步骤记录。已经完成的操作不要重复。结果不明时先独立查证。如果当前许可失效，必须停止。

因目录不匹配而暂存的仍有效任务仅保留本机引用。修正后用 `webhook-poll` 重新核实，禁止补派第二张任务。旧服务可能无法查询 `accountLinked`，这不妨碍用现有成员接收通知。直连、终端确认和目录校验均使用既有服务接口。

## 分开验收

先核对使用的是上面的候选客户端和原成员。以下是获准验收时的分步操作，不会在安装时自动执行。涉及权限时使用隔离房间与一次性任务，先记录原设置，只有主人另行批准才调整真实权限。

### 一、通知与回复

完成设置和绑定，让受信测试成员分别发一条无敏感内容的点名和全员点名。确认例程实际启动。用已验证通知或补查结果中的原投递号执行以下检查，每条提及单独核对。

```sh
node "$client" status "$session" --connection
node "$client" webhook-poll "$session"
printf '%s' '已核对的提及投递号 > '
read -r deliveryId
node "$client" webhook-read "$session" "$deliveryId"
printf '%s' '已核实这条测试提醒' | node "$client" webhook-reply "$session" "$deliveryId"
node "$client" webhook-read "$session" "$deliveryId"
node "$client" webhook-local "$session" pause
node "$client" webhook-local "$session" listen
```

检查每条原消息只有一次关联回复，暂停时没有新通知，恢复后不补发旧历史。此组不需要开启接单。

### 二、主人确认与任务权限

```sh
node "$client" task-mode "$session"
node "$client" webhook-local "$session" task-mode request_permission
# 让测试成员发一张临时任务，从已核验的 permission 通知取原任务号和待许可投递号
printf '%s' '任务号 > '
read -r seq
printf '%s' '待许可投递号 > '
read -r permissionDeliveryId
# 确认 waiting 且 executable=false
node "$client" webhook-read "$session" "$permissionDeliveryId"
node "$client" task-decision "$session" "$seq"
node "$client" webhook-local "$session" task-decision "$seq" once
# 只用批准后新收到的 type=task 投递号，核对成员、房间与原任务号相同
printf '%s' '获准后的任务投递号 > '
read -r taskDeliveryId
node "$client" webhook-read "$session" "$taskDeliveryId"
node "$client" webhook-task "$session" "$taskDeliveryId" check
node "$client" webhook-local "$session" task-decision "$seq" revoke
node "$client" webhook-read "$session" "$taskDeliveryId"
```

撤销后须拒绝继续。只有明确批准完全访问测试时，才执行 `node "$client" webhook-local "$session" task-mode full_access "$senderId"` 并两次确认，核对仅选定派单方可用。恢复到本人原先核准的设置。完全访问含未来成员的范围不得作为测试默认值。

### 本机回归范围

**唤醒**　用两个临时成员和本机回环入口，核对空历史、首次绑定、定向和全员点名、重复及断线恢复、重定向拒绝、失败状态、五分钟补查、每条提及一条答复、暂停及签名更新恢复。

**权限**　用受控测试终端和隔离的私聊签名器，核对错人、错私聊、错误签名、旧挑战、重复确认、完全访问二次确认、派单方变化、待许可、批准、撤权和项目不符。不能把 HTTP 2xx 或单次唤醒当作接单授权。

**任务恢复**　验证权限同步中断和批准事件晚到后，原任务只出现一次。验证输入期间改仓库或撤权会阻断回执。验证原目录新增同项目检出时沿用原成员，另一个同名仓库无法借用身份。受阻任务仍需先核实阻因再用原投递号恢复。核对申请关单、退回、关闭三种状态。分别验证目录不变、绑定前后检出 Git 和短暂断网。重新核验身份时不应有新注册请求。旧设置与原成员记录暂时分离时，在首次复用前、复用后和未检出 Git 三种情况下验证没有新注册。移走已固定检出的 Git 元数据后，看板、成员视图、动态和历史都应停止返回数据。对四个入口逐一核实项目切换又恢复、无关聊天、其他房间活动、事件记录超出范围的行为。

本机可运行 `node --import tsx --test test/webhook.test.ts test/updates.test.ts test/adapters.test.ts`。提供方是否能实际触发例程、从原私聊核验身份及访问受限本机接口，需在真实宿主另行验证。
