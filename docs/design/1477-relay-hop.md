# #1477 3b-3b-i：中继的本跳证明

> 状态：3b-3b 的第一片，只交规范与签、读、验的纯函数（`src/relay-hop.ts`），不接线，合入后在用节点的行为不变。决策闸门 §4 给 3b-3b 列的三样（本跳证明规范、冻结向量、单跳与篡改测试）都在本片。依据 L1 A、L3 A（[1477-wire-options.md](1477-wire-options.md) §1、§3，#1477 issuecomment-7872545050），C-min §2.1 末段的端到端头约定与 §4.3 的中继合同。行号按 `next/0.8@854e110f`。

## 1. 范围

A 经中继 R 把请求发给 B。R 原样转发 A 的端到端头与正文，另加五个本跳头，用自己的钥对一份绑定了 A 原始请求的签名域签名；B 用本机钉下的 R 公钥验它，同时照旧用本机钉下的 A 公钥验 A 自己的签名。本片定下本跳头、请求摘要、签名域、冻结向量，以及签、读、验三个函数；R 的转发入口、B 对授权与配对的核对、名片里的 `relayHop`（L4 A）、经中继发任务和结果回传，随 3b-3b-ii 接线。

## 2. L1 A、L3 A 的几处读法

1. **`relayKeyId` 是 R–B 那条配对的 id。** 配对 id 由提议方生成（`src/faces/pair.ts` L453、L711、L758），接受方按蓝图里同一个 id 存（同文件 L891–892，`id: half.pairId`），所以 R 和 B 手里是同一个 id：R 的 relay 授权行里是 `targetPairId`，B 的 receiver 授权行里是 `relayPairId`（3b-2，[1477-pairing-relay-protocol.md](1477-pairing-relay-protocol.md) §5.1）。B 据此在本机配对账本里取 R 钉下的公钥，正合 L1 A「接收方据此在本地 `paired-peers.json` 查出中继的钉选公钥」。
2. **代次和 `ts` 是十进制字符串。** L1 A 的表与 L2 A 的代次规则都这样写：1 到 2^53 − 1，不带前导零。现行 OriginClaim 的数组里 `ts` 是 JSON 数字（`src/origin-claim.ts` L86–93），3b-3a 的结果数组沿用了它；几种数组的标签各不相同，各自的写法固定，不会混。
3. **「全部 `X-A2A-Caller-*` 头」读作名字以 `x-a2a-caller` 开头的全部头**，含 `X-A2A-Caller` 本身，与判断请求带不带信封的写法一致（`src/origin-claim.ts` L260）。各签名头（`Sig`、`Sig2`、`Sig3`）和只读不签的 `X-A2A-Caller-KeyFp` 都在内，R 的证明连 A 的签名一起绑定。
4. **头名按小写读；摘要或证明读到的头出现两次即不读。** 这些头是两族（`x-a2a-caller…`、`x-a2a-relay-…`）加 `X-A2A-Body-Sha256`，从收到的原始头（`rawHeaders`）里读，不读合并后的值。L3 A 规则 3 只点了中继头；端点头重复时 A 的签名本来也对不上，一并拒更简单，也免得两端合并重复值的方式不同。
5. **`audienceB` 取 `X-A2A-Caller-Aud` 的 origin**；缺了或不是 origin 就不读。摘要数组和签名域里是同一个值，B 接线时再核它是自己的受众之一。
6. **签名域里没有跳数**（L3 A「为什么不把跳数写进签名域」）。单跳靠两条规则：R 不给已带任何 `x-a2a-relay-` 头的请求签名（规则 1）；B 读到的中继头只能是下表五个，每个恰好一次（规则 3）。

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

`METHOD` 大写；`path` 用 `pathOf()`，不含查询串（与 OriginClaim 相同，L1 A「查询串」一段）；`bodySha256` 是 `X-A2A-Body-Sha256` 的值，没有时为空串；其后每个 `x-a2a-caller…` 头一对 `[小写名, 值]`，按名排序。签名域：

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
- `readRelayHop(request)`：B 读请求带的本跳。一个中继头也没有回 `none`（不是经中继来的）；有头出现两次、有五个以外的中继头、五个里缺了或格式不对、没有受众或路径，回 `input`。
- `verifyRelayHop(fields, signature, publicKey, now)`：`ts` 离现在超过 5 分钟回 `stale`（`ORIGIN_CLAIM_SKEW_MS`，与 OriginClaim 同窗，L1 A），签名在给定公钥下不成立回 `bad-sig`，否则 `ok`。

B 接线后（3b-3b-ii）的核对按这个顺序，任一不成立即拒：读出本跳 → 按 `grantId` 取本机 receiver 授权且有效（L2 A 第 1、4 条）→ `relayKeyId` 等于授权的 `relayPairId`，那条配对未吊销，取它钉下的公钥 → 验本跳签名 → 代次等于授权当前代次（L2 A）→ 受众是 B 自己的 → A 的 OriginClaim 只走钉选路径验（[1477-pairing-relay-protocol.md](1477-pairing-relay-protocol.md) §4 第 1 点），A 的配对等于授权的 `sourcePairId` → 业务面在授权范围内（当前只有 `direct`）。拒绝码随接线定。

## 6. 对照 C-min §4.3 与 L3 A

- **中继不是信任根**（§4.3 第 1 点）：本跳证明只证明 R 有资格转这一次；A 是谁仍由 B 用本机钉下的 A 公钥独立验 A 的 `Sig3` 定。
- **受众锁定**（第 2 点）：摘要和签名域都绑 `audienceB`。R 改受众、路径、方法、正文摘要或任一端点头，本跳证明都失效（`tests/unit/relay-hop.spec.ts` 的篡改用例），A 的签名也失效。
- **单跳**（第 4 点）：见第 2 节读法 6，用例逐条钉住：R 不签已带中继头的请求，B 拒第二个 `X-A2A-Relay-Id`、第二份证明、证明之外的中继头。
- **查询串**：不进摘要，与现行 OriginClaim 相同（L1 A）。经中继开放的业务面不得靠查询串做授权或路由判定；现在只开 `/a2a/direct`，它不读查询串。

## 7. 本片交付什么，以后归谁

- 本片：本文、`src/relay-hop.ts`、`tests/unit/relay-hop.spec.ts`（冻结向量、篡改、单跳、格式与时窗）。
- 3b-3b-ii：R 的转发入口（按来源限速、不透明 404，C-min §4.3 第 3 点）与授权检查；B 的核对（第 5 节顺序）；名片 `relayHop: true` 与缺失即拒（L4 A，拒绝码 `relay-capability-missing`、`relay-hop-unsupported`）；A 经 R 发任务时在任务行上写 `relayGrantId`、`targetPairId` 和 B 钉下的 `peerKey`（3b-3a 设计第 8 节）；B 的结果经 R 回 A 的 `/a2a/relay-result`；#1583 第一轮评审应改 2（`relay-result:` 去重键与 `/a2a/direct` 共用存储的问题）在经中继发任务之前改掉。
