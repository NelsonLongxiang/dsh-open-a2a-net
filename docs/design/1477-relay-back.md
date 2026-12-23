# #1477 3b-3b-ii-d：B 的结果经中继回到 A

状态：ii-d-1 补记替本机 CLI 转发的中继事实（第 6 节，#1594）。ii-d-2 接上 R 的结果转发（第 4 节，`src/faces/relay-forward.ts`，#1595）。ii-d-3 接上 B 这一侧（第 2、3、5 节）：入站行记授权号（`src/task-ledger.ts`、`src/task-ledger-rows.ts`、`src/faces/wire.ts`），回执外发箱把最终结果经 R 发回（`src/index.ts`、`src/relay-send.ts`、`src/a2a-client.ts`）。

底稿：
- `docs/design/1477-relay-result.md`：A 的结果入口（#1583）；
- `docs/design/1477-relay-forward.md`：R 的转发入口（#1590）；
- `docs/design/1477-relay-send.md`：A 经 R 发出（#1592）；
- `docs/design/1477-wire-options.md` §5：L5 A。

## 1. 范围

本片接上中继的最后一段：B 收下经中继来的任务后，把最终结果签好名，经 R 送到 A 的 `POST /a2a/relay-result`，A 照 #1583 结清。分三处：

- B：记下任务是经哪条授权来的；回执外发箱发最终结果时改走 R。
- R：转发结果的入口 `POST /a2a/relay/<grantId>/result`。
- A：结果入口不动。替本机 CLI 转发出去的任务，任务行补记中继事实（#1592 评审应改 1）。

L8 A 里经中继的两条（开关翻转后的处置）由 ii-e 接上，见第 10 节。

## 2. B 记下经中继来的任务

B 收下经中继的请求时，核对结果带着授权号（`relay-hop-check.ts` 的 `relayedClaim` 返回 `relay: { grantId, relayPairId }`）。直投面在主路径上记入站任务行时，把授权号写进任务行的 `relayGrantId`。入站行只记授权号：R 的配对取授权的 `relayPairId`，A 的配对取 `sourcePairId`。A 的外发行上已经有这个字段，在那里与 `targetPairId` 成对（#1583）；三端的授权号是同一个。

直投面另外四处记入站行的地方不记授权号：

- 跨主机交接：A 把交接记在自己的入站行上，A 的结果入口只认带 `relayGrantId` 与 `targetPairId` 的行（`src/faces/relay-result.ts`），经 R 发回会被拒。交接的结果照旧走对端通道，见第 8 节。
- 同步路径：要带 `X-A2A-Guard`，R 不转这个头（`relay-forward.ts` 的 `carriedHeaders`），经中继的请求到不了这里。
- CLI 信箱：`relayedClaim` 不限目标，目标是 B 上已存放的 CLI 句柄、或绑定了 CLI 信箱的团队时，经中继的请求会落到这里。结果由 CLI 自己的回执经 B 的转发发回（`src/direct-forward.ts` 用 `routeDirect` 直连 A，只有 B 自己持有对 A 的 sender 授权时才经中继），不经外发箱，也不用这条 receiver 授权。B 连不到 A 时送不到，见第 8 节。
- 请求恢复：A 的恢复直连 B，不经 R。只有手工经 R 发出、且 B 的属主已给过恢复同意的请求会到这里；这时入站行已先记下，主路径不会再写授权号，结果走通道。

任务账本有三处照此放行：`trackInbound` 记入；`withRouting` 载入入站行时，只留下格式正确的授权号；`routingOf` 归档时照抄。

授权号不写进 `auth`。`auth` 经 `canonicalAuthorization` 算进回执记录的出生哈希（`receipt-outbox.ts` 的 `receiptBirth`）。往 `auth` 里加字段，降级到旧版后，在途回执的哈希会对不上。授权号记成任务行自己的字段，出生哈希不变。旧版载入时会丢掉它：降级到旧版再升级回来，在途的经中继任务没有了授权号，最终结果改走对端通道，先过通道的核对。B 只经 R 到得了 A 时，A 多半不在 B 的种子对端或委托名单里，记录当场记 `RECEIPT_AUTHORITY_CHANGED` 停下；B 读不到 A 的名片时记 `RECEIPT_ROUTE_UNAVAILABLE` 等着。两步都过了，还没投递过的记录直连发给 A；经 R 投递过、结果不明的记录停在 `sending`，只做对账，直连查 A 的 `/a2a/query`。A 记的是 `relay-result <taskId>`，查不到，记录一直是结果不明，等到 23 小时的窗口结束（`RECEIPT_REPLAY_WINDOW_ENDED`），期间不再发。

## 3. B 怎么发结果

回执外发箱投递一条记录时，先看它的任务行：

- 经 R 发：任务行带 `relayGrantId`，B 验明了调用方（`auth.proof` 为 `origin-claim`），回执的通道指向对端主机（`peer`），且这条回执是最终结果。回调写成 B 上已存放的 CLI 句柄时，通道是本机信箱，不经 R，照信箱的规矩核存放的钥（#1597 评审）。最终结果的判法与 A、R 的入口相同（`relay-result.ts` 的 `resultIn`），见 `docs/design/1477-relay-result.md` §2 第 4 条：`disposition` 为 `result`、不带 `question` 的 `attention`，或没有 `disposition`。
- 照旧走对端通道：其他回执。不结清的回执经中继怎么走，仍留给以后（同文 §2 第 4 条）。

验明的调用方，回执记录出生时的通道就是指向 A 的 `peer`；回调写成 B 上已存放的 CLI 句柄时是本机信箱（上文）。未验明的经中继来的任务，记录出生时没有回 A 的通道，回执照旧等通道或按目录找收件方，与有中继之前相同。经中继的行上实际只有 `claim-mismatch`：钉选验签总给 `bound: true`，`unbound` 走不到，一并防住。它若经 R 发出，记录投递过而通道仍未解析；外发箱恢复时只认没投递过的未解析记录（`receiptLaneMatchesBirth`），会把整个外发箱判为损坏，所以不分给 R。

经 R 发的步骤：

1. 读本机授权账本里的这条授权，须读作 `active`、角色 `receiver`、在期限内、作用面含 `direct`。R 的地址取授权的 `relayPairId` 那条配对，须未撤销。
2. 受众取任务行 `auth.claim.origin`，也就是 A 签请求时用的地址的 origin。A 的入口按本机名片地址的 origin 核它（#1583 §5）。
3. 用 B 的节点钥签：`signRelayResult(正文, 受众, 节点私钥)`。正文是这条回执的整段文字（UTF-8）。每次投递都重签，时间戳跟着变，正文不变。外发箱记录的正文至多 16000 字节，在结果的上限 64 KiB 之内。
4. `POST <R>/a2a/relay/<grantId>/result`，R 的地址去掉结尾的 `/` 再拼路径，正文原样。请求头只有：
   - `Content-Type: text/plain; charset=utf-8`；
   - 三个结果头；
   - 照 ii-c，按 R 的地址取的 `X-API-Key`。

   不带 B 自己的 OriginClaim 头：结果自带 B 的签名。
5. 预算 20 秒（R 等 A 15 秒）。

第 1 步不成立（授权撤销、过期、R 的配对没了）时，这条回执停下，记 `RECEIPT_RELAY_GRANT`，不重试，照外发箱现行做法提醒。

经 R 发的回执，核对时由第 1 步的授权和 R 的配对把关，A 的结果入口再核 B 的签名与受众。对端通道直连的几步不用于它，B 连不到 A 时它照样发得出。分流在解析通道之前，所以通道未解析时按目录直连找 A 的那一步也不走；记录出生时绑定的通道算进 `receiptPayloadHash`，保持不变。不走的几步是：

- 不要求 A 在本机的种子对端或委托名单里；
- 不直连读 A 的名片；
- 不看与 A 的链接状态。

与通道无关的几步照旧：回执的出生与本机身份、隔离、作者仍在、作者的权限。发出后结果不明的对账也经 R 重发。A 按 `relay-result <taskId>` 和正文去重：去重条目还在时，同一份再到回 200，另一份回 409（见第 5 节）。

## 4. R 的结果转发

入口与请求转发同一族：`POST /a2a/relay/<grantId>/result`。R 只搬运字节，不加本跳证明（L5 A）。核对按顺序：

1. 按来源地址限速，与请求转发同一个限速器（每地址每分钟 60、总共 240），超了回 429。
2. 方法须是 `POST`，路径须是这个样子；不是就按请求转发的 `path` 拒。
3. 正文上限 64 KiB（`RELAY_RESULT_MAX_BYTES`），超了回 413，读不完回 400。
4. 单跳：带中继头的拒。
5. 授权须满足四条：本机账本读作 `active`，角色 `relay`，在期限内，作用面含 `direct`。授权里 A、B 两条配对都在、未撤销。
6. 读出结果的三个头和正文，须是一份结清任务的结果；用 R 为 B 钉下的公钥（授权 `targetPairId` 那条配对）验 B 的签名。
7. 受众须是 A 在本机配对里的地址之一（授权 `sourcePairId` 那条配对的 `baseUrl` 或 `audiences`）的 origin。R 的属主若在另一台主机的配对里写了 A 的 origin，又批准了那台主机经本机到 B 的授权，签给 A 的结果也能经那条授权送到那台主机。这要 B 签过的字节，以及 R 属主自己的配对与授权；请求转发也有同样的性质。
8. 转给 A 的 `/a2a/relay-result`。带上正文、`Content-Type` 和三个结果头，别的头不带。发送走宿主唯一的对外出口 `peerFetch`。15 秒内拿到 A 的完整应答，就把状态码与正文原样交回，不跟随跳转；拿不到回 502 `relay-unreachable`。

第 2 步和第 4 至 7 步的拒绝都回同一个不透明 404（第 2 步记在请求转发的 `path` 下），与请求转发一样，不让调用方看出 R 上登记了哪些授权与配对。`/__dsh_a2a/state` 另有两项，与请求转发的计数分开：

- `relayResultsForwarded`：转给了 A 的次数，A 怎么应答都算；
- `relayResultsForwardRefused`：按原因分项，原因有 `relayed`、`grant`、`input`、`signature`、`audience`、`unreachable`。

A 已收下同一任务的另一份结果时回 409，R 照样交回 B。

## 5. B 这边的应答处理

| 应答 | 外发箱 |
| --- | --- |
| 200 | 送达。A 结清了，或者同一份结果再到一次 |
| 409 | A 已收下这个任务的另一份结果：停下，记 `RECEIPT_RELAY_CONFLICT`，不重试 |
| 前一次结果不明之后的 404 | A 对已结清的任务，去重条目过期（24 小时，或被挤出：至多 256 条，与 `/a2a/direct` 共用）后也回 404。记 `RECEIPT_ACCEPTANCE_UNKNOWN`（结果不明），不重试，照外发箱现行做法提醒 |
| 其余的 404、400、413 等 | R 或 A 拒收：停下，记 `RECEIPT_RELAY_REFUSED`，不重试 |
| 429 | 记 `RECEIPT_RELAY_BUSY`，按外发箱退避重试。前一次结果不明时仍记结果不明：记录留在 `sending`，下一次照旧只对账，之后的 404 仍记 `RECEIPT_ACCEPTANCE_UNKNOWN` |
| 502、其他 5xx、超时、连接断开 | 记 `RECEIPT_RELAY_UNREACHABLE`（结果不明），按外发箱退避重发。去重条目还在时，A 对同一份回同样的 200 |

映射在 `relay-send.ts` 的 `relayResultAttempt`。

## 6. A 这边

主路径不动。#1592 起，经中继发出的任务行带三项：`relayGrantId`、`targetPairId`，以及为 B 钉下的 `peerKey`。结果入口据此核对。

替本机 CLI 转发的任务（`src/direct-forward.ts`）也经中继发出，任务行同样带上路由结果里的这三项（ii-d-1）。不带的话，它的结果会被入口拒收。

## 7. 顺带改正

- ii-d-1，`docs/design/1477-relay-send.md`（#1592 评审应改 2 与小意见）。经中继的范围与失败处理照代码写清：
  - 经中继的是所有 `routeDirect` 调用方；
  - 502 只对回执外发箱留到重发；
  - 回执外发箱投递前先直连读名片；
  - 请求恢复直连；
  - 同一个 B 有两条授权时只试第一条；
  - 「停在送达」只在 B 连不到 A 时成立。
- ii-d-2，`src/faces/relay-forward.ts`（#1590 评审应改与小意见）：
  - 发送走 `peerFetch`；
  - 502 的含义写进 `1477-relay-forward.md` §4；
  - 补用例：真发送器不跟随跳转、应答超上限、授权过期，mesh 计数整体比对；
  - 注释步号对上设计；
  - `path` 拒绝记 debug。
- ii-d-3（#1595 评审）：结果入口补「尚未生效的授权」的用例，注释步号指向本文第 4 节；`1477-relay-send.md` 照 #1594 评审应改 1、2 与小意见 1、2 改正。
- #1596 评审：429 保留结果不明（第 5 节）；只把验明调用方的任务分给 R（第 3 节）；第 2 节列全四处入站行，补降级时 `sending` 记录的去向；第 8 节补升级次序与 CLI 信箱；`1477-relay-send.md` 补「查不到就等到窗口结束」。

## 8. 已知限制

- 不结清的回执（`acknowledged`、`progress`、带 `question` 的 `attention`）仍走对端通道。对端通道要 A 在 B 的种子对端或委托名单里，并直连读 A 的名片；B 连不到 A 时，这些回执送不到。
- 授权在 B 收下任务后被撤销或过期时，这个任务的结果送不回 A，停在 B 的外发箱里，等属主处理。
- 经中继的跨主机交接，B 的结果仍走对端通道，B 连不到 A 时送不到。要经 R 回来，A 的结果入口得先认交接记下的入站行。
- 经中继发到 B 上 CLI 信箱的任务，结果由 CLI 的回执经 B 的转发直连 A（第 2 节），B 连不到 A 时送不到。
- B 没验明调用方的经中继任务，结果照旧走通道（第 3 节），B 连不到 A 时送不到。
- 升级次序：先把中继节点升到本版，再升接收方。B 先升而 R 还是 0.8.15 时，R 没有结果入口，回 404：B 收下的经中继任务，最终结果记 `RECEIPT_RELAY_REFUSED` 停下，不重试，R 升级后也不会再发。升级前，B 能直连 A 时这些结果经通道送到。

## 9. 分片

- ii-d-1：第 6 节替本机 CLI 转发的补记，第 7 节对 `1477-relay-send.md` 的更正。
- ii-d-2：第 4 节 R 的结果转发，以及第 7 节对 `relay-forward.ts` 的几处改正。
- ii-d-3：第 2、3、5 节 B 记授权号、经 R 发结果，以及整环用例 A→R→B→R→A。
- ii-e：第 10 节 L8 A 里经中继的两条。

## 10. 开关关掉时（L8 A，ii-e）

裁定 L8 A（#1477 评论 7872545050，`1477-wire-options.md` §8）里经中继的两条：

- 准入时再看一次开关。B 在直投面业务准入的末尾（`src/faces/wire.ts`，路由器拒绝之后、记版本之前）再读一次 `originClaimPinnedKeys`。请求经中继来而开关已关，就照核对失败回同一个答复（`reason: relay-hop`），计进 `relayHopRefused.unpinned`，记一行 warn。这个请求在核对时已计进 `relayHopTaken`。准入中途要等的几处由它兜住：请求恢复的读取、远端 CLI 的证明、回执等出生、超级助理收件读 A 的名片。
- 收进会话时再看一次（#1599 评审 B1）。再看之后还有几处要等：目标会话是冷的，要等唤醒；跨主机交接要向 A 的源取成员；请求恢复要核对恢复绑定；回执还有一处等出生。所以 B 在把请求收进会话的那一步再读一次开关：投递的开头，请求恢复则在核对之后。这一步和转进会话、记任务行在同一个同步段里，中间没有等待，开关翻不进去。关着就回同一个答复，同样计数、记 warn。这时请求已经占了幂等的任务号，拒绝时把它放开，开关开回后同一任务能重发。同步请求（`wait` 不为 `false`）走另一条路，不经过这一步，所以经中继来的同步请求在准入末尾就拒，答复相同，计进 `relayHopRefused.waits`（#1599 评审小意见 7）；A 的客户端经中继发的总是异步。
- 翻转时的对账清单。属主经 owner-settings 关掉开关的那一刻（`onHomeA2aWritten`），B 把还没结的经中继任务写进 `a2a/relay-rollback.json`（`src/relay-rollback.ts`）。还没结的经中继任务，指入站、行上记着授权号、状态仍是 `pending` 的任务：还在执行，或结果还没送达。每项记任务号、团队、来方、授权号和开始时间。下一次回退整个替换它。状态面的 `relayRollback` 给出本进程最近一次的时间和件数，warn 一行列出任务号。这些任务照进入时的判定做完，结果照回执外发箱走；经 R 回 A 的那条路不看开关（第 3 节）。
- 清单只列行上记着授权号的任务，也就是主路径上收下的（第 2 节）。经中继的跨主机交接、CLI 信箱和请求恢复记下的入站行没有授权号，不在清单里，它们的结果也不走 R。要把它们列进来，得在这几种行上另记一个「经中继」的标记（不能记授权号，记了结果就会改走 R），留到以后（#1599 评审应改 1）。超级助理团队收下的请求走的是 CLI 信箱这一支。

同一片还做了 #1590 评审小意见 3：B 核对经中继的请求时，拒绝不再逐条记 warn。它和别的来源声明拒绝一样，按原因计进状态面的 `relayHopRefused`，最近的几条进 `claimRejectsRecent`。两处再看开关的拒绝仍记 warn：只有过了核对的请求、又赶上开关翻转，才会碰到它。

还留到以后的一处：请求转发的 `path` 拒绝记 debug，补一条用例（#1595 评审小意见 3）。
