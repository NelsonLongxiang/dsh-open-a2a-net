# #1477 3b-3b-i：中继的本跳证明

> 状态：3b-3b 的第一片（#1584）只交规范与签、读、验的纯函数（`src/relay-hop.ts`）；3b-3b-ii-b 接上 B 的一侧（第 5 节，`src/relay-hop-check.ts`）。R 的转发入口在 ii-a 接上（[1477-relay-forward.md](1477-relay-forward.md)），A 经 R 发任务在 ii-c 接上（[1477-relay-send.md](1477-relay-send.md)）；B 的结果经 R 回来在 ii-d 接上。决策闸门 §4 给 3b-3b 列的三样（本跳证明规范、冻结向量、单跳与篡改测试）都在本片。依据 L1 A、L3 A（[1477-wire-options.md](1477-wire-options.md) §1、§3，#1477 issuecomment-7872545050），C-min §2.1 末段的端到端头约定与 §4.3 的中继合同。行号按 `next/0.8@854e110f`。

## 1. 范围

A 经中继 R 把请求发给 B。R 原样转发 A 的端到端头与正文，另加五个本跳头，用自己的钥对一份绑定了 A 原始请求的签名域签名；B 用本机钉下的 R 公钥验它，同时照旧用本机钉下的 A 公钥验 A 自己的签名。本片定下本跳头、请求摘要、签名域、冻结向量，以及签、读、验三个函数；R 的转发入口、B 对授权与配对的核对、名片里的 `relayHop`（L4 A）、经中继发任务和结果回传，随 3b-3b-ii 接线。

## 2. L1 A、L3 A 的几处读法

1. **`relayKeyId` 是 R–B 那条配对的 id。** 配对 id 由提议方生成（`src/faces/pair.ts` L453、L711、L758），接受方按蓝图里同一个 id 存（同文件 L891–892，`id: half.pairId`），所以 R 和 B 手里是同一个 id：R 的 relay 授权行里是 `targetPairId`，B 的 receiver 授权行里是 `relayPairId`（3b-2，[1477-pairing-relay-protocol.md](1477-pairing-relay-protocol.md) §5.1）。B 据此在本机配对账本里取 R 钉下的公钥，正合 L1 A「接收方据此在本地 `paired-peers.json` 查出中继的钉选公钥」。
2. **代次和 `ts` 是十进制字符串。** L1 A 写「十进制整数字符串」，代次的 1 到 2^53 − 1 出自 L2 A；不带前导零、`ts` 也限在 1 到 2^53 − 1，是本片定的写法，与 `String(number)` 的输出一致（#1584 评审小意见 1）。现行 OriginClaim 的数组里 `ts` 是 JSON 数字（`src/origin-claim.ts` L86–93），3b-3a 的结果数组沿用了它；几种数组的标签各不相同，各自的写法固定，不会混。
3. **「全部 `X-A2A-Caller-*` 头」读作名字以 `x-a2a-caller` 开头的全部头**，含 `X-A2A-Caller` 本身，与判断请求带不带信封的写法一致（`src/origin-claim.ts` L260）。各签名头（`Sig`、`Sig2`、`Sig3`）和只读不签的 `X-A2A-Caller-KeyFp` 都在内，R 的证明连 A 的签名一起绑定。
4. **头名按小写读；摘要或证明读到的头出现两次即不读。** 这些头是两族（`x-a2a-caller…`、`x-a2a-relay…`）加 `X-A2A-Body-Sha256`，从收到的原始头（`rawHeaders`）里读，不读合并后的值。L3 A 规则 3 只点了中继头；端点头重复时 A 的签名本来也对不上，一并拒更简单，也免得两端合并重复值的方式不同。
5. **`audienceB` 取 `X-A2A-Caller-Aud` 的 origin**；缺了或不是 origin 就不读。摘要数组和签名域里是同一个值，B 接线时再核它是自己的受众之一。
6. **签名域里没有跳数**（L3 A「为什么不把跳数写进签名域」）。单跳靠两条规则：R 不给已带任何 `x-a2a-relay…` 头的请求签名（规则 1）；B 读到的中继头只能是下表五个，每个恰好一次（规则 3）。中继头指名字以 `x-a2a-relay` 开头的全部头，与 `x-a2a-caller` 一样不带横线，裸的 `X-A2A-Relay` 也算（#1584 评审小意见 2）。

## 3. 线上格式

R 原样转发 A 的请求（方法、路径、查询串、正文、全部 `x-a2a-caller…` 头和 `X-A2A-Body-Sha256`），另加：

| 头 | 值 |
|---|---|
| `X-A2A-Relay-Id` | R–B 配对的 id，`pair_<16 位十六进制>` |
| `X-A2A-Relay-Grant` | 中继授权的 id，`grant_<16 位十六进制>` |
| `X-A2A-Relay-Gen` | 授权代次，十进制 |
| `X-A2A-Relay-Ts` | 签名时刻，十进制毫秒 |
| `X-A2A-Relay-Sig` | Ed25519 签名，标准 base64 |

请求摘要 `requestSha256` 是下面这个数组的 JSON 文字（UTF-8）的 SHA-256，base64url 编码，与 `originBodySha256` 同法：

```
["a2a-relay-request/1", audienceB, METHOD, path, bodySha256, [名, 值], ...]
```

`METHOD` 大写；`path` 用 `pathOf()`，不含查询串（与 OriginClaim 相同，L1 A「查询串」一段）；`bodySha256` 是 `X-A2A-Body-Sha256` 的值，没有时为空串（没有这个头与值为空摘出同一段文字：带 `Sig3` 时空摘要在 A 的签名一步就被拒，`src/origin-claim.ts` L259；不带 `Sig3` 时正文本来就不受签名约束）；其后每个 `x-a2a-caller…` 头一对 `[小写名, 值]`，按名排序。签名域：

```
["a2a-relay-hop/1", relayKeyId, audienceB, requestSha256, grantId, generation, ts]
```

## 4. 冻结向量

R 的私钥由 32 字节种子 `202122…3e3f`（0x20 到 0x3f）按 PKCS#8 前缀 `302e020100300506032b657004220420` 生成，公钥（SPKI DER，base64）`MCowBQYDK2VwAyEAKay64UG8yvCyLhqU000LxzYeUm0L/hLIl5S8kyKWbdc=`。A 的请求：`POST /a2a/direct`，正文 `{"team":"zone-b","message":"hello","caller_session":"s-1","wait":false,"task_id":"t-hop-vector-1"}`（`bodySha256` 为 `caX50EubN9N7B6mvNLFkskAL8GJUM7OzVb-eWwhYveg`），端到端头 `X-A2A-Caller: zone-a`、`X-A2A-Caller-Url: https://host-a.example.invalid`、`X-A2A-Caller-Ts: 1766275200000`、`X-A2A-Caller-Aud: https://host-b.example.invalid`，以及 A 用种子 0x40 到 0x5f 的钥签的 `Sig2`、`Sig3`。摘要数组的文字：

```
["a2a-relay-request/1","https://host-b.example.invalid","POST","/a2a/direct","caX50EubN9N7B6mvNLFkskAL8GJUM7OzVb-eWwhYveg",["x-a2a-caller","zone-a"],["x-a2a-caller-aud","https://host-b.example.invalid"],["x-a2a-caller-sig2","JqL6Xry3vbNeOdDtGi4rxxkuTekxB4XBQtJiGX7wxD5XQlhsOeBCi01paHZDlFYMbstLfrwoV/K33TXVk8yrBQ=="],["x-a2a-caller-sig3","MJByNgXExnt/tsnE8Vt/+glY2qhuXmOewDBYiQt/rH962V070XTtKB7Y3dTK7jTeAJ2s7Fh0MugwKraNYxYpBg=="],["x-a2a-caller-ts","1766275200000"],["x-a2a-caller-url","https://host-a.example.invalid"]]
```

`requestSha256` 为 `LDc0GASvhrvsHfC7zKzuEKJDYT3G4MszWACVmg5IAbk`。本跳 `relayKeyId` `pair_00000000000000b2`、`grantId` `grant_00000000000000c3`、代次 3、`ts` 1766275201000，签名域的文字：

```
["a2a-relay-hop/1","pair_00000000000000b2","https://host-b.example.invalid","LDc0GASvhrvsHfC7zKzuEKJDYT3G4MszWACVmg5IAbk","grant_00000000000000c3","3","1766275201000"]
```

签名：

```
gBjpP1A8Y/B1nNwD6zKUEf9HnZX0Uk+3Nv9yas5tA+VOnVBCOcVJJclnAiF/tN5DMLR94FDovG7Fu5PpawbUCg==
```

这些值是不经实现、只用 Node 自带的 crypto 照本节算出的；`tests/unit/relay-hop.spec.ts` 第一条用例逐项核对实现。

## 5. 签、读、验

- `signRelayHop(hop, request, privateKey, now)`：R 对它照原样转发的请求签名，回五个头。请求已带任何 `x-a2a-relay-` 头（规则 1）、有头出现两次、没有受众或路径，或者配对 id、授权 id、代次、时刻的格式不对，都回 `input`。
- `readRelayHop(request)`：B 读请求带的本跳。一个中继头也没有回 `none`（不是经中继来的）；有头出现两次、有五个以外的中继头、五个里缺了或格式不对、没有受众或路径，回 `input`。签名按 base64 读，`==` 前一位的低 4 位不核，非规范的写法也读得进、验得过；签名文字现在不作任何键，以后拿它作去重键或日志键时，先要求规范写法（#1584 评审小意见 3）。
- `verifyRelayHop(fields, signature, publicKey, now)`：`ts` 离现在超过 5 分钟回 `stale`（`ORIGIN_CLAIM_SKEW_MS`，与 OriginClaim 同窗，L1 A），`now` 不是有限数或 `ts` 不是十进制数时也回 `stale`（#1584 评审应改 1），签名在给定公钥下不成立回 `bad-sig`，否则 `ok`。

B 的核对（3b-3b-ii-b，`src/relay-hop-check.ts` 的 `relayedClaim` 与 `checkRelayHop`）按这个顺序，任一不成立即拒：

1. 读出本跳。一个中继头也没有，就不是经中继来的，照原样处理。
2. 这个面收经中继的请求：`/a2a/direct` 收作用面 `direct`，`/a2a/link-check` 收作用面 `check`（#1477 3b-5 第 5a 片，[1477-relay-first-contact.md](1477-relay-first-contact.md) 第 10 节），授权不开这个面就拒（`scope`）；别的面见到中继头一律拒（`not-open`）。
3. 本跳的头齐全、格式对（`readRelayHop`）。
4. A 的 OriginClaim 只走钉选路径验（[1477-pairing-relay-protocol.md](1477-pairing-relay-protocol.md) §4 第 1 点）：不回落到在线取卡，不认 CLI 身份。A 自己的签名不成立时回 A 的拒绝，与直投相同。
5. 按 `grantId` 取本机 receiver 授权，读作 `active`（L2 A 第 1、4 条）。
6. `relayKeyId` 等于授权的 `relayPairId`，那条配对未吊销、经属主复核（L7 A，#1584 评审应改 2），取它钉下的公钥。
7. 验本跳签名，含时窗（`verifyRelayHop`）。
8. 代次等于授权当前代次（L2 A）。
9. 证明的时刻落在授权期限内（L2 A 第 4 条）。
10. 受众是 B 自己的（名片地址与 `originClaimAudiences`）。
11. A 的配对等于授权的 `sourcePairId`。
12. 业务面在授权范围内（当前只有 `direct`）。

对外一律只回 OriginClaim 的拒绝原因 `relay-hop`，不透露本机有哪些授权（[1477-pairing-relay-protocol.md](1477-pairing-relay-protocol.md) §6）；细分原因进本机日志，`/__dsh_a2a/state` 计 `relayHopTaken` 与按原因分项的 `relayHopRefused`。B 不转发经中继来的请求：转发只给本机寄存的 CLI（`src/direct-forward.ts`），经中继的请求不认 CLI 身份（第 4 步）。名片 `capabilities` 声明 `relayHop: true`（L4 A）。请求没有 OriginClaim 信封时不走验签，中继头在那里不起作用，也不给它加任何权限。

## 6. 对照 C-min §4.3 与 L3 A

- **中继不是信任根**（§4.3 第 1 点）：本跳证明只证明 R 有资格转这一次；A 是谁仍由 B 用本机钉下的 A 公钥独立验 A 的 `Sig3` 定。
- **受众锁定**（第 2 点）：摘要和签名域都绑 `audienceB`。R 改受众、路径、方法、正文摘要或任一端点头（`x-a2a-caller…` 与 `X-A2A-Body-Sha256`），本跳证明都失效（`tests/unit/relay-hop.spec.ts` 的篡改用例），A 的签名也失效。
- **单跳**（第 4 点）：见第 2 节读法 6，用例逐条钉住：R 不签已带中继头的请求，B 拒第二个 `X-A2A-Relay-Id`、第二份证明、证明之外的中继头。
- **`X-A2A-Guard`**：不在 A 的签名里，也不在摘要里（L1 A），R 可以删改它，得到的不比 A 自己不带这个头多：入口只在它写明跳数用尽时拒（`src/recursion-guard.ts`），而经中继的请求不会被 B 再转发（第 5 节）（#1584 评审应改 3）。
- **查询串**：不进摘要，与现行 OriginClaim 相同（L1 A）。经中继开放的业务面不得靠查询串做授权或路由判定；现在只开 `/a2a/direct`，它不读查询串。

## 7. 本片交付什么，以后归谁

- 本片：本文、`src/relay-hop.ts`、`tests/unit/relay-hop.spec.ts`（冻结向量、篡改、单跳、格式与时窗）。
- 3b-3b-ii，按 ii-b → ii-a → ii-c → ii-d 接：
  - ii-b（#1589，已合入）：B 的核对（第 5 节）与名片 `relayHop: true`（L4 A）。
  - ii-a（已接上，[1477-relay-forward.md](1477-relay-forward.md)）：R 的转发入口（按来源限速、不透明 404，C-min §4.3 第 3 点）与授权检查；B 的名片缺 `relayHop` 即回 `relay-capability-missing`（L4 A）。设了 `apiKey` 的 B 对经中继的请求不要密钥，由第 5 节的核对来定（#1589 评审应改 1）。`relay-hop-unsupported` 不另设，见 [1477-relay-send.md](1477-relay-send.md) 第 5 节。
  - ii-c（已接上，[1477-relay-send.md](1477-relay-send.md)）：A 有对 B 的 sender 授权时，发往 B 的直投经 R 发出，任务行上写 `relayGrantId`、`targetPairId` 和 B 钉下的 `peerKey`（3b-3a 设计第 8 节）。
  - ii-d：B 的结果经 R 回 A 的 `/a2a/relay-result`。L8 A 里经中继的两条也归 ii-d（#1589 评审应改 4）：开关翻转后，还没过业务准入的经中继请求一律拒，准入时再看一次开关；翻转时已在执行的经中继任务，记进回退时刻的对账清单。ii-d 要让 B 把经中继来的任务记下来、结果经 R 送回 A，这两条用的正是这份记录。两条已由 ii-e 接上，见 [1477-relay-back.md](1477-relay-back.md) 第 10 节。
  - #1583 第一轮评审应改 2（`relay-result:` 去重键与 `/a2a/direct` 共用存储的问题）已由 #1585 改掉。
