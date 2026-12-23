# #1477 3b-3b-ii-c：A 经中继发出直投

状态：3b-3b-ii-c 接上；替本机 CLI 转发的任务行在 3b-3b-ii-d 补上中继事实，覆盖面与失败处理按 #1592 评审更正。底稿：`docs/design/1477-relay-hop.md`（§7 分片）、`docs/design/1477-relay-forward.md`（R 的转发入口）、`docs/design/1477-pairing-relay-protocol.md`（§5 授权账本）。

## 1. 范围

本片是发送方 A：本机属主确认过对 B 的 sender 授权时，A 发给 B 的直投改经中继 R。R 的转发入口见 #1590，B 收经中继的请求见 #1589。B 的最终结果经 R 回到 A 是 3b-3b-ii-d；A 收结果的入口 `POST /a2a/relay-result` 已在 #1583。

## 2. 什么时候经中继

A 发往 B 的地址先在本机配对簿里找 B 的配对（同源、同挂载路径，`PairedPeers.lookup`）。找到且未撤销时，在本机授权账本里取第一条同时满足下面四条的授权：

1. 角色是 `sender`，`targetPairId` 是 B 的这条配对；
2. 账本读作 `active`：没撤销，钉下的两条配对（与 R、与 B）都在、未撤销、公钥与配对时刻没变；
3. 现在在它的期限内（`notBefore` ≤ 现在 ≤ `expiresAt`）；
4. 作用面含 `direct`。

取到就经它的 `relayPairId` 那条配对的地址发；取不到、配对簿或账本读不出，照旧直投。实现是 `src/relay-send.ts` 的 `relayRouteFor`。

属主确认 sender 授权，就是在说「去 B 走 R」，所以有授权就一律经中继，不先试直投。

## 3. 怎么发

- 发到 R 的 `POST /a2a/relay/<grantId>/direct`。
- A 的签名照直投签给 B：地址是 B 的 `/a2a/direct`，受众是 B。R 和 B 都按这个地址核（#1590 §3 第 6 步、#1589 §5）。
- `X-API-Key` 按实际发往的地址取，也就是 R 的。B 的密钥不发给 R。
- 一律 `wait: false`，不带 `X-A2A-Guard`（R 也不转它）。调用方生成的任务号随请求走。取消通知不带自己的任务号；B 的名片声明 `queuedTaskCancellation` 时，带上要取消的任务号（`cancel_task_id`）。名片经 `fetchPeerCard` 读，本机有到 B 的经中继的路就经 R 读（`1477-relay-first-contact.md` §13 第 6 项），B 只经 R 可达时也带得上。
- 本次请求的预算是 20 秒（`RELAY_SEND_BUDGET_MS`）。R 等 B 最多 15 秒，通常是 B 的应答或 R 自己的 502 先回到 A。R 转发前还要读 B 的名片（#1590 §3 第 7 步），读得慢时 A 的预算先到：A 记为送达不确定，不换候选。
- 客户端 `A2aClient` 的选项 `relayFor` 在 `routeDirect` 里统一选路，所以发往 B 的每一次 `routeDirect` 都经中继：
  - 主路径 `a2a_route` 的候选循环；
  - 替本机 CLI 的转发（`src/direct-forward.ts`）；
  - 回执：智能体自己发的回执、回执外发箱的投递，以及名册与跟进经 `dispatchAnywhere` 的发送；
  - 跨主机交接；
  - 取消通知。

## 4. 任务行

成功的路由结果带 `relay: { grantId, targetPairId, peerKey }`。A 记欠单时（主路径和替本机 CLI 的转发都是），把前两项写进任务行的 `relayGrantId`、`targetPairId`（`task-ledger-rows.ts` 已有这两个字段），`peerKey` 写 A 为 B 钉下的公钥，不用在线读到的名片（`docs/design/1477-relay-result.md` §8）。B 的结果回来时，`/a2a/relay-result` 按这两项核授权与配对（#1583 §5），结清判定靠 `peerKey` 认出 B。

## 5. 失败

| R 的应答 | A 这边 |
| --- | --- |
| 200 | B 的应答原样，照直投处理（经中继一律异步，送达即回） |
| 404 `{ok:false}` | 中继拒收，不说哪一步。是哪一步要看 R 状态面的 `relayForwardRefused`；R 是旧版时没有这一项。照普通失败报出，候选循环试下一个 |
| 409 `relay-capability-missing` | B 的名片没声明 `relayHop`（B 是旧版）。照普通失败报出 |
| 429 `rate-limited` | R 限速。照普通失败报出 |
| 502 `relay-unreachable`、连接断开、超时 | 自带任务号的调用方记为送达不确定（`acceptance: unknown`）：主路径和替本机 CLI 的转发保留这一单，把不确定交回调用方按任务号对账，不自动重发；回执外发箱把这条记录留在 `sending`，之后只对账、不再投递（经 R 读 B 的名片，再直连查 B 的结果，见第 6 节；查不到就一直是结果不明，等到 23 小时的窗口结束）。不带任务号的发送（智能体自己发的回执、取消通知）照普通失败报出 |

拒绝码不另设 `relay-hop-unsupported`（`docs/design/1477-wire-options.md` §4 把它放在接收方一侧）。R 转发前已核 B 的名片，缺 `relayHop` 回 `relay-capability-missing`，旧版 B 收不到经中继的请求；B 自己的拒绝统一回 `relay-hop`（#1589）。L4 A 的「能力在名片中声明，缺失即拒绝」由 B 的 `relayHop` 加 R 的核对覆盖。

## 6. 已知限制

- A 的候选池要先找到 B。B 只能经 R 到达时，属主复核过 A 与 B 的配对、A 又持有到 B 的有效 sender 授权，B 的团队就进 A 的目录，名片经 R 读（`1477-relay-first-contact.md` §13 第 6 项）。
- 经中继的是 `routeDirect` 和读 B 的名片（3b-5 第 6 片起，`fetchPeerCard`）。A 发往 B 的其他请求仍直连 B：属主对账后的请求恢复（先查结果，再重投 B 的 `/a2a/direct`，`src/request-recovery-runtime.ts`），回执外发箱在结果不明之后查 B 的结果（`queryOutcome`，遇到 B 回 replay 后的结果查询也是这一条），CLI 名片（`/a2a/cli/<handle>`），取文件（`a2a_file_fetch`），代读会话日志，替 B 的团队干活时的派活与交活，以及画布改动的通知（`/a2a/canvas-changed`）。B 只能经 R 到达时（属主把 B 的地址列进对端，就当能直连，不算在内）：
  - 请求恢复在准备时就拒，不留恢复记录：它随后要直连 B，只经 R 可达的主机在这里不算连通（`relayedOnly`）；
  - 团队的派活在登记时就拒，写明中继不带派活：A 的会话替 B 的团队干活（页面上的「服务」），B 的会话进 A 的超级助理团队的画布，B 的团队做 A 的子团队；
  - 画布改动的通知送不到，对方照自己的节奏重读名片；
  - 回执外发箱经 R 读 B 的名片核对身份，再经 R 投递；
  - 结果查询失败的一单记为 `RECEIPT_REPLAY_UNCONFIRMED` 或 `RECEIPT_ACCEPTANCE_UNKNOWN`（结果不明），之后只对账、不重发。
- 同一个 B 有两条有效的 sender 授权时，账本里排在前面的那条胜出；它的 R 连不上时照普通失败报出，不改试另一条。
- B 在 A 配对簿里的地址，要与 A 路由到 B 用的地址同源、同挂载路径，才认得出这条配对。
- B 的最终结果经 R 回来，见 `docs/design/1477-relay-back.md`（3b-3b-ii-d）。不结清的回执仍走对端通道，B 连不到 A 时送不到。
