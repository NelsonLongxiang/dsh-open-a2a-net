# #1477 3b-3a：经中继发出的任务，结果怎么回、怎么结清

> 状态：3b-3a 的规范与 A 一侧的实现。决策闸门 §4 要的三样（签名工件规范、冻结向量、与回执状态机的关联规则）在前，A 上的 `POST /a2a/relay-result` 照它们写成（第 10 节）。依据 L5 A、L6 A（[1477-wire-options.md](1477-wire-options.md) §5、§6，#1477 issuecomment-7872545050），C-min §4.1 的去重门槛与 §4.3 的中继合同。行号按 `next/0.8@8d971f00`。

## 1. 范围

A 经中继 R 把任务发给 B（3b-3b），B 把最终结果签好名，经 R 或直接送回 A 的 `POST /a2a/relay-result`，A 用本机钉选的 B 公钥验签、核对这个任务确实是经那条授权发给 B 的，再按现行回执状态机结清。本片定下请求的样子、签名、A 的核对顺序、应答，以及它和任务台账、幂等存储怎么接；B 怎么经 R 发、R 怎么转，归 3b-3b。

## 2. L5 A 的四处读法

L5 A 的文字与现行代码有四处要先读定（事实依据见各条）：

1. **请求体是整段回执文字。** L5 A 写「请求体为回执信封 v2 的 JSON 对象」，又写「`taskId` 即信封头行携带的任务号」。信封 v2 是文字：头行 `[A2A receipt] task <id> <摘要>`、紧接一行机器行 JSON、其后人读文字（`docs/protocol/receipt-envelope-v2.md` L46–50），机器行里的任务号已按 #61 退役（同文 L28）。所以请求体取整段回执文字，UTF-8 原样字节，与今天 `/a2a/direct` 里 `message` 带的那段相同；L5 A 说的「JSON 对象」指其中的机器行。任务号照 L5 A 取自头行，用现行的 `parseReceipt`（`src/receipt.ts` L264–279）解析。
2. **签名之外再带两个头。** 签名域里有 `ts` 和 `audienceA`，A 验签时要拿到发送方写进去的值，所以照 OriginClaim 的 `X-A2A-Caller-Ts`、`X-A2A-Caller-Aud`（`src/origin-claim.ts` L143–158），另带 `X-A2A-Result-Ts`（十进制毫秒）与 `X-A2A-Result-Aud`（A 的 origin）。签名本身在 `X-A2A-Result-Sig`。
3. **签名域与 OriginClaim 同构。** 标签放第一位，`JSON.stringify` 整个数组，`ts` 是 JSON 数字（毫秒），`bodySha256` 是原始字节 SHA-256 的无填充 base64url（43 字符），签名是 Ed25519 的标准 base64，都与 `src/origin-claim.ts` L41、L86–93、L142 相同。`outcome`、`disposition` 取现行解析器从机器行读出的值，没有就写 JSON `null`。两端用同一个解析器，所以算出的数组相同；解析器认不得的新值读成 `null`，签名就对不上，按拒绝处理。
4. **这个入口只收最终结果。** L5 A 是「最终结果的承载入口」。会结清任务的回执才收：`disposition` 为 `result`、不带 `question` 的 `attention`，或没有 `disposition`。只标记不结清的三种（`acknowledged`、`progress`、带 `question` 的 `attention`，`src/receipt.ts` L137–139）回 `not-a-result`；它们经中继怎么走，留给以后的切片。

## 3. 请求

`POST /a2a/relay-result`，`Content-Type: text/plain; charset=utf-8`，请求体是整段回执文字，至多 64 KiB。

| 头 | 值 |
|---|---|
| `X-A2A-Result-Ts` | 签名时刻，十进制毫秒 |
| `X-A2A-Result-Aud` | A 的 origin，与 A 发任务时 B 看到的发起方受众相同 |
| `X-A2A-Result-Sig` | Ed25519 签名，标准 base64 |

签名域：

```
JSON.stringify(["a2a-relay-result/1", audienceA, taskId, outcome, disposition, bodySha256, ts])
```

## 4. 冻结向量

种子 `000102…1f`（32 字节，十六进制 `000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f`）的 Ed25519 密钥，SPKI 公钥 `MCowBQYDK2VwAyEAA6EHv/POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg=`。

- 请求体（`\n` 为换行）：`[A2A receipt] task t-relay-vector-1 done\n{"outcome":"completed","disposition":"result"}\nThe report is attached.\n`
- `audienceA`：`https://host-a.example.invalid`；`ts`：`1766275200000`
- `bodySha256`：`y7llfJbf9754hBwzwONSr3oSD_YeTrgp4GFFBApN6BY`
- 签名域：`["a2a-relay-result/1","https://host-a.example.invalid","t-relay-vector-1","completed","result","y7llfJbf9754hBwzwONSr3oSD_YeTrgp4GFFBApN6BY",1766275200000]`
- 签名：`wDmd3OzhF3TiujOzJllsZXVFwW676uOb9Ymlr+sCU+DSimzqQbwwcANQ8cCHeuVlqsG/fVXoKXrNhS+0d1EICg==`

Ed25519 签名是确定的，实现的单测照这组值逐项比对；另配反例：请求体改一个字节、`ts` 加 1、`audienceA` 换一个，签名都不再成立。

## 5. A 的核对顺序

读请求体之前：

1. 方法是 `POST`，声明长度不超过 64 KiB（超了回 413）；按来源地址限速，超了回 429。两项都在读体之前，照 `/a2a/pair/propose` 的做法（`src/faces/pair.ts` L1172–1190）。

读体之后，任一项不成立即停：

2. 三个头齐全、格式对；请求体按 UTF-8 精确解码（开头的 BOM 留在文字里）后是一份回执，头行有合法任务号；它会结清任务（第 2 节读法 4）。不成立回 400（`input` 或 `not-a-result`）。
3. `X-A2A-Result-Aud` 是 A 自己的受众之一。
4. 任务台账里有这个任务，行上记着发它所用的授权 `relayGrantId` 和 B 在 A 这里的配对 `targetPairId`（第 8 节）。
5. A 的授权账本对这条授权读作 `active`、角色 `sender`、`targetPairId` 与行上的相同。`active` 即没有撤销，且所列两条配对仍是 A 的属主确认时的样子（3b-2 记下的完整公钥指纹与配对时间都没变）；配对解除、重新配对或换过钥，授权读作 `unpaired`，结果一律不收。授权过期不影响收结果：任务是在有效期内发出的，L6 A 只把撤销算作失效。
6. 用配对 `targetPairId` 的公钥按第 3 节验签；它的指纹就是授权里为这条配对记下的那一个（第 5 项已核），也要等于行上记着的 `peerKey`：配对解除后换钥重配、授权再确认，不会让换钥前发出的任务重新收得到结果（#1583 评审）。
7. 按第 7 节与回执状态机、幂等存储对上，决定结清、重放、冲突或失效。

第 3 至 6 项任一不成立，以及第 7 项判为失效，一律回同一个不透明的 404，不说是哪一项：调用方探不出 A 有哪些任务、哪些授权。

`ts` 不拿来拒绝：在 ±5 分钟内算新到，窗外算迟到（L6 A），迟到的照样往下走，只多记一次迟到计数。签名域里有任务号和正文摘要，旧签名只能结清它本来就签的那个任务。

## 6. 应答

| 情况 | 应答 | B 的回执外发箱 |
|---|---|---|
| 新到并结清 | 200 `{ ok: true, taskId, outcome }` | 停 |
| 同一任务、同一正文又到（重放） | 200，与首次逐字节相同 | 停 |
| 同一任务、另一份正文（冲突） | 409 `{ ok: false, code: 'relay-result-conflict' }`，任务不变，首份为准 | 停 |
| 请求体或头不对 | 400 `{ ok: false, code: 'input' 或 'not-a-result' }` | 停 |
| 太大 / 太频 | 413 / 429 | 413 停，429 稍后重试 |
| 其余（方法不是 `POST`，第 5 节第 3 至 7 项） | 404 `{ ok: false }` | 停 |
| A 出错 | 5xx | 稍后重试 |

## 7. 与回执状态机、幂等存储的关联

去重键是 `relay-result <taskId>`（中间是空格：任务号不能含空白，`/a2a/direct` 收的任务因此占不到这个键，#1583 评审应改 2），载荷指纹是 `bodySha256`，用现行的 `IdempotencyStore`（`src/idempotency-store.ts`：`claim` L212–238 回 `fresh`、`replay` 或 `conflict`，`recordOutcome` L291–304 首写为准，`query` L315–326）。A 先找这个任务的外发行（`src/index.ts` 的接线：未结的从 `peek()` 里找，已结的从 `archive()` 里找，入站行不算），再按下表走：

| 任务行 | 存储 | 做什么 |
|---|---|---|
| 未结（`pending` 或 `dead`） | `fresh` | 照 `/a2a/direct` 上的一份回执结清（`settleWithVerdict`，见下文），回执头点名的就是这一行；`dead` 行照既有规则算迟到结清。行进了归档就 `recordOutcome` 记下，重放时回同样的 200。没结成（`enforce` 下结清判定拒了）就 `releaseUncompleted` 放掉这个键、回 404，之后另一份结果还能来 |
| 未结 | `replay`，且没有记下的应答 | 上一次领了键却没做完（例如中途停机），当作新到处理 |
| 未结 | `conflict` | 回 409，任务不变 |
| 已结（归档） | 记下的应答、指纹相同 | 重放，回首次的 200 |
| 已结 | 指纹不同 | 冲突，回 409 |
| 已结 | 存储里没有这个键 | 回 404：任务已由别的路径结清（`/a2a/direct` 的回执、回声、属主放弃或取消），或键已过 24 小时、被 256 条上限挤出 |
| 台账里没有 | 不看 | 回 404：没发过，或已挤出 64 行的归档 |

已结的任务行一律不再交给结清（`settleWithVerdict` 里的 `resolveFromMessage`）：它对已归档的行会用新回执改写结果（`src/task-ledger.ts` L790–795），而 L6 A 要首份保持权威。所以「任务已结」是最后一道防线，不依赖存储里还有没有键（L6 A「存储淘汰后的兜底」）。

结清用现成的判定，不加新凭据。第 5 节各项都成立后，A 把第 2 项读出的那段回执文字当作一份经线路来的回执交给 `settleWithVerdict`（`src/index.ts`），结清方是 `{ caller: 行上的 peerHost（没有时用 relay-result）, proof: 'origin-claim', claimKey: B 在 A 这里钉下的公钥, ingress: 'wire' }`。`judgeSettlement`（`src/task-auth.ts`）在 `claimKey` 等于行上的 `peerKey` 时认它来自行上的对端（#139）：回执没写代办方时角色是 `compat`，写了就按 `host-face` 核。3b-3b 发任务时把 `peerKey` 记成 B 钉下的公钥（第 8 节），`observe` 与 `enforce` 下就都结得成；`AuthProof`、链上角色和结清记录都照旧。

交去结清的就是第 2 项读出的文字，请求体不另解一次：它点名的正是第 4 项刚核过未结的那一行，核对与结清之间没有等待，所以 `settleWithVerdict` 走回执头那条路，到不了只在没点名未结行时才走的回声兜底（`resolveEcho`）。（#1583 评审 B1：曾经读时去掉 BOM、结清时又留着，回执头认不出，正文里提到的别的任务行被回声结清。）

结清之后告诉发起的一方（`src/index.ts` 的 `tellAsker`）。直投来的回执点名了收件方，照来信投过去就行；经中继来的结果只点名任务，所以 A 从任务行的发送方取：团队页发的归团队页，本机寄存的 CLI 进它的信箱（离线也收，写明任务已结清），其余归本机自己的会话（别的主机名片上有同样地址的不算），工作台上以会话名义发的也归那个会话；睡着的先替它存下这段话，再叫醒。文字和抬头与直投的回执相同，来源写验明的 B。行进了归档才告诉，重放和冲突走不到这一步，所以只告诉一次；没告诉成只记一行 warn，任务照样已结。

计数在 `/__dsh_a2a/state`：`relayResultSettled`、`relayResultReplay`、`relayResultConflict`、`relayResultRefused`、`relayResultLate`，从宿主启动算起。net-doctor 的告警随 3b-3b 的发送一起定。

## 8. 任务行的两个新字段

| 字段 | 值 | 谁写 |
|---|---|---|
| `relayGrantId` | A 发这个任务所用的授权，`grant_<16 hex>` | 3b-3b：A 经 R 发出时 |
| `targetPairId` | B 在 A 的配对账本里的配对 id，`pair_<16 hex>` | 同上 |
| `peerKey`（已有） | B 在 A 这里钉下的公钥，结清判定靠它认出 B（第 7 节） | 同上 |

两个字段进 `routingOf`（`src/task-ledger-rows.ts` L159），随行进归档，结清之后仍能分辨重放与冲突；读的一侧进 `withRouting`。台账读取按已知字段逐个挑，回退到旧版时这两个字段会被丢掉而不报坏：回退期间经中继发出的任务，之后只能靠别的回执路径结清。没有这两个字段的行，这个入口一律不结（第 5 节第 4 项）。

## 9. 对照 C-min §4.1 与 §4.3

- §4.1 硬门槛（`docs/protocol/delivery-origin-auth-c-min.md` L185）：新回调路由要有 ≥ ±5 分钟的去重，才能开放中继。这里键 `relay-result <taskId>` 最多留 24 小时：存储与直投共用 256 条的窗口，满了先淘汰最早的（`src/idempotency-store.ts`），直投一多，结果键会提早离开。离开之后，对已结的行同一份结果回 404（`ended elsewhere`）而不是 200，另一份也回 404 而不是 409。±5 分钟的门槛仍由第 7 节不依赖存储的「已结即拒」守住（#1585 评审小意见 1）。
- 读体之前的准入：长度上限与按来源地址限速（第 5 节第 1 项）。
- §4.3：R 只搬运字节。A 只认自己钉下的 B 公钥和自己的授权记录；同一份结果经 R 还是直接到，A 的判定和应答都一样。

## 10. 本片交付什么，以后归谁

- 3b-3a 的代码：`src/relay-result.ts`（签名域、B 用的签名、A 用的验签、头名与常量）；A 上的 `POST /a2a/relay-result`（`src/faces/relay-result.ts`，按来源限速复用配对入口的限速器）；任务行两个字段的类型与读写；`/__dsh_a2a/state` 上的五个计数；用第 4 节冻结向量的单测，以及第 5 至 7 节每一项的用例。
- 合入后在用节点只多一条路由：还没有哪个任务行带这两个字段，所以它对什么请求都回 404 或 400（正文过大回 413，同一来源太频繁回 429）。3b-3b 接上之后，未知任务不验签就回 404，比经中继发出的任务验签不过时回得快。
- 3b-3b：A 经 R 发任务时写这两个字段和 `peerKey`；B 的回执外发箱给经中继来的任务签结果、经 R（或直接）送回；R 转发这个入口。
- 顺带要改的文档：回执信封 v2 文档的 `disposition` 只写了两个值，代码里有四个（`docs/protocol/receipt-envelope-v2.md` L82、`src/receipt.ts` L66）。
