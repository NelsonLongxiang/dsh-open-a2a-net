# SDK：`sdk/wire`（给请求方的免凭据线上格式包）

`@nelsonlongxiang/dsh-open-a2a-net/sdk/wire` 是给 A2A 请求方用的纯格式库——工作台市场第一个用户（docs/design/superagent-root-team.md §R9）。它把请求方要发和要读的线上格式做成一个入口，请求方不再手写这些格式。

```js
import { formatDispatch, parseDispatch, parseReceipt, taskKind } from '@nelsonlongxiang/dsh-open-a2a-net/sdk/wire'
```

## 它是什么、不是什么

- **是**：派工行、回执、名册这些**线上格式**的同一份实现——宿主自己用的就是这些函数（src/dispatch.ts、src/receipt.ts），不是平行副本。
- **不是**：网络客户端。不做请求、不落盘、不带任何节点凭据；`node:fs`/`node:crypto` 都不 import。挂在宿主进程里的部分（凭据、户口、路由）不属于这个包。
- **不会有的**：属主侧的 `sdk/owner` 是另一件事（以后做），永远不会给市场。

## 派工行（指名席位 / 打回重做）

请求正文第一行是派工行，宿主只在**签名来信、画布上钉住公钥、名片声明对应能力**时才信它（`directedSeats` / `reworkReturns`）：

```js
// 指名一个席位
const request = formatDispatch({ for: 'seat-11112222' }, '把上一季的对账表做出来')
// => '[A2A dispatch] {"for":"seat-11112222"}\n把上一季的对账表做出来'

// 打回一次交付（of 是那次交付的任务号）
const rework = formatDispatch({ rework: { of: 'wbe-1.d26.q7.a1' } }, '第三列算错了')
```

- `formatDispatch` 拒绝空行（for、rework 都没有）、超过 128 字的 `for` 或 `rework.of`——返回 `undefined`，此时就发普通文本。
- `parseDispatch` 读回同样的行；宿主存储的请求带着网络自己的投递头（`[A2A direct] … sent:` 加空行），它会先剥掉这一个头。

## 回执

`parseReceipt` / `formatReceipt` 与信封类型（`by`（含 `seatId`）、`artifacts`、`question`、progress、tickets）——同 src/receipt.ts。请求方按任务号分类收到的回执：

```js
taskKind('ack-direct-000000000001')   // { kind: 'ack', task: 'direct-000000000001' } —— 已收（任务号里的 '-' 不碍事：按前缀和最后一段读）
taskKind('progress-direct-000000000001-3') // { kind: 'progress', task: 'direct-000000000001', n: 3 }
taskKind('attention-direct-000000000001-q1a2b3') // { kind: 'attention', task: 'direct-000000000001', questionId: 'q1a2b3' }
taskKind('receipt-wbe-304f27617fe74277.d26.a1') // { kind: 'receipt', task: 'wbe-304f27617fe74277.d26.a1' }
taskKind('roster-ab12cd34-1770000000000') // { kind: 'roster', host: 'ab12cd34' } —— 名册，不是回执
```

- `taskHoldsRow(id)`：这个任务号上的回执**持行不结清**吗（ack / attention / progress 持行；`receipt-<task>` 结清；名册不算）。手里已有信封时用回执模块自己的 `holdsRow(envelope)`（同一问题、按信封判）。
- `receiptTaskId(task, disposition, …)`：回执模块自己的构造器——`'result'` 得 `receipt-<task>`、`'acknowledged'` 得 `ack-<task>`、progress/attention 带各自末段。

## 名册

`parseRoster(text)` 读 `[A2A roster] <fp8> <时刻>` 加一行 JSON：`{ host, at, seats }`，席位带 `seatId`。头与体的 host 不一致（体的 host 不以头的 fp8 开头）返回 `undefined`——这行不被信任。

名册席位可带 `teamLabel?: string`，取该席位所属画布团队的显示名。`name` 仍是席位名，`team` 仍是画布路由地址。无显示名时，宿主在完整快照里省略 `teamLabel`。消费方应以新快照为准，省略时清掉旧显示名并回退到现有展示。解码器按画布显示名的校验规则忽略无效的 `teamLabel`，仍保留席位。

成员席位的 `blocked?: number` 和 `waiting?: number` 分别统计当前持有、仍开放的工单中，当前执行分派的最新回报为 `blocked` 或 `waiting` 的工单。运行中和挂起均计，同一工单只计一次。这两项是 `active` 的细分，单纯排队的工单仍由 `queued` 表示。新节点对成员席位报零值，总工、观察者席位省略这两项。旧节点省略时按未提供显示。解码器保留有效的非负安全整数，忽略无效计数字段并保留席位。

## 能力

`CAPABILITIES` 列出四个已定义能力（`progressReceipts`、`teamRoster`、`directedSeats`、`reworkReturns`）；`declares(card, name)` 只在名片 `capabilities[name]` **恰为 true** 时为真（字符串 `"true"` 不算）。

## `sdk/user`

市场侧先用 `checkUserScopeEcho(requested, started.scope)` 核验配对开始应答，只有数组按原样回显才领取委托。领取后用 `acceptScopedUserDelegate(requested, collected)` 核验最终回显，再将返回的 `delegate` 交给 `createUserClient({ baseUrl, delegate, onBehalfOf })`。不带范围的原有委托仍可通过 `createUserClient({ baseUrl, controlKey, delegate })` 使用。

客户端提供会话列表、分页读取、插话、排队、停止和团队决卡。返回结构化错误（`UserFailure`：除 `ok: false`、`status`、`code`、`error` 外，运行时原样保留节点拒绝答复里的附加字段，类型上声明可能出现的 `why`、`next`、`confirm`、`request_id`、`images`、`sent`、`total`、`command`、`takes`、`limit`、`id`、`state`），写操作不重试，会话正文不缓存。凭据由调用方持有。节点拒绝范围外动作，调用方的人员授权须在市场服务端判定。

### 团队顾问方法（#903，`client.builder`）

直达某个节点的组队顾问，四类动作各对应一个委托范围：`builder.read`（`inventory()`、`builders()`、`thread(id)`、`blueprint(id)`、`plan(planId)`）、`builder.request`（`request({ builder, scene, text, plan? })` 起草需求、`answer({ id, text })` 回答顾问的提问）、`builder.review`（`review({ blueprint, sha256, verdict, notes? })`）和 `builder.withdraw`（`withdraw({ blueprint, reason? })`）。需求只是带宿主归属的起草请求，评审只是记录，都不是批准：蓝图仍须属主在节点上亲手同意。

- **每个客户端只绑定一个节点**（`baseUrl`），节点自己核委托、动作和有效期。不跟随重定向，不把凭据转给别的节点。
- **范围分开**：四个动作互不蕴含。带范围的委托缺哪一项，对应方法在本地直接返回 `403 owner-delegate-scope`，不发请求；节点按请求体里的 `action` 核同一项，返回同一个拒绝。旧的不带范围的委托不在客户端核范围，由节点按原有规则判定，行为不变。
- **评审与撤回**：`review` 绑定读到的完整 `sha256`，`verdict` 为 `pass` / `changes` / `reject`；`pass` 评审会让节点照原规则给浏览器属主出 P0 卡，SDK 不能决这张卡。`withdraw` 只撤待批蓝图，且代理只能撤自己需求产出的蓝图（别人的返回 `403 not-requester`），所以通常要和 `builder.request` 发给同一份委托。
- **旧节点**：不认识 `builder.review` / `builder.withdraw` 的节点在配对时拒绝该范围（`checkUserScopeEcho` 得不到原样回显），直接按失败处理，不要退回不带范围的委托。节点一旦发出带这两项的委托又降级，旧版本读不懂该条委托记录，按无此委托拒绝。
- **写没完成按结果未知处理**：`request` / `answer` / `review` / `withdraw` 请求没有完成（网络断开、超时）时返回 `code: 'outcome-unknown'`，**客户端绝不自动重发**；先读回（`thread(id)`、`blueprint(id)` 或 `inventory()`），再决定是否重发。
- 不做通用远程控制，不批准、不执行蓝图，不建会话。

跨节点看同一份计划用独立导出的 `collectBuilderPlan([{ home, client }, …], planId)`：每个节点只用它自己的客户端读（需要 `builder.read`），不复用凭据、不写任何东西。节点支持 `view=plan` 时一次读全，含还没出蓝图的请求线程；只有节点以 `code: 'view'` 拒绝该视图（旧节点）才退回清单加逐张蓝图，此时看不到无蓝图的请求，持有多于清单所列时标 `truncated`、`ok` 为 `false`。其他拒绝单列为该节点的失败行。结果与 `a2a-net user builder plan` 同形。