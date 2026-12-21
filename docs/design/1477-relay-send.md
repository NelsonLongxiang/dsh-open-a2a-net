# #1477 3b-3b-ii-c：A 经中继发出直投

状态：3b-3b-ii-c 接上。底稿：`docs/design/1477-relay-hop.md`（§7 分片）、`docs/design/1477-relay-forward.md`（R 的转发入口）、`docs/design/1477-pairing-relay-protocol.md`（§5 授权账本）。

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
- 一律 `wait: false`，不带 `X-A2A-Guard`（R 也不转它）。任务号由 A 生成，随请求走。
- 本次请求的预算是 20 秒（`RELAY_SEND_BUDGET_MS`）。R 等 B 最多 15 秒，B 的应答或 R 自己的 502 先回到 A。
- 客户端 `A2aClient` 的选项 `relayFor` 在 `routeDirect` 里统一选路。所以三处调用一样经中继：
  - 主路径的候选循环；
  - 送达不确定时的重发通道；
  - 取消通知。

## 4. 任务行

成功的路由结果带 `relay: { grantId, targetPairId, peerKey }`。A 记欠单时，把前两项写进任务行的 `relayGrantId`、`targetPairId`（`task-ledger-rows.ts` 已有这两个字段），`peerKey` 写 A 为 B 钉下的公钥，不用在线读到的名片（`docs/design/1477-relay-result.md` §8）。B 的结果回来时，`/a2a/relay-result` 按这两项核授权与配对（#1583 §5），结清判定靠 `peerKey` 认出 B。

## 5. 失败

| R 的应答 | A 这边 |
| --- | --- |
| 200 | B 的应答原样，照直投处理（经中继一律异步，送达即回） |
| 404 `{ok:false}` | 中继拒收，不说哪一步。是哪一步要看 R 状态面的 `relayForwardRefused`；R 是旧版时没有这一项。照普通失败报出，候选循环试下一个 |
| 409 `relay-capability-missing` | B 的名片没声明 `relayHop`（B 是旧版）。照普通失败报出 |
| 429 `rate-limited` | R 限速。照普通失败报出 |
| 502 `relay-unreachable`、连接断开、超时 | 送达不确定（`acceptance: unknown`，带任务号），单子留到重发通道。重发照样经 R，带同一任务号，B 的直投幂等存储去重（L6 A） |

拒绝码不另设 `relay-hop-unsupported`（`docs/design/1477-wire-options.md` §4 把它放在接收方一侧）。R 转发前已核 B 的名片，缺 `relayHop` 回 `relay-capability-missing`，旧版 B 收不到经中继的请求；B 自己的拒绝统一回 `relay-hop`（#1589）。L4 A 的「能力在名片中声明，缺失即拒绝」由 B 的 `relayHop` 加 R 的核对覆盖。

## 6. 已知限制

- A 的候选池仍要先找到 B：目录与名片照旧。B 只能经 R 到达时，候选池找不到 B 的情形留给以后。
- 只有直投经中继。A 发往 B 的其他请求仍直连 B，例如读名片，以及重发遇到 B 回 replay 后的结果查询（`queryOutcome`）。B 只能经 R 到达时，这些请求会失败。B 已按任务号去重，所以重发不会重复投递；这一单记为 `RECEIPT_REPLAY_UNCONFIRMED`，按原规则留待重试。
- B 在 A 配对簿里的地址，要与 A 路由到 B 用的地址同源、同挂载路径，才认得出这条配对。
- B 的最终结果要等 3b-3b-ii-d 才经 R 回来。在那之前，经中继的任务停在送达，按任务号对账。
