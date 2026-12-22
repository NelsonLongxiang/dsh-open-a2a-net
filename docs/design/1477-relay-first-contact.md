# #1477 3b-5：经中继首接、中继 home 与双向体检

> 状态：设计稿（第三版，按第二轮评审改）。3b-5 开工前要有两样东西（[1477-decision-gates.md](1477-decision-gates.md) §4）：首接控制报文的审查结论，和独立指纹核对的留痕格式。本文把两者写定，送非作者评审；代码按第 13 节分片。协议约束见 [1477-pairing-relay-protocol.md](1477-pairing-relay-protocol.md) §5，中继的本跳证明见 [1477-relay-hop.md](1477-relay-hop.md)。

## 1. 终点

A、B 两台主机互相连不上，各自都和 R 配过对、复核过；R 是属主自己的主机。做完以后：

- A、B 经 R 完成首次配对。两端属主各自经独立于 R 的渠道，核对对方完整的 64 位十六进制公钥指纹和地址，核对结果留在本机的配对行上。
- 配对之后，A→B、B→A 的业务都经 R 走已有的 `direct` 面，结果经 R 回来。3b-3b 接上了经 R 的发送和回程，但今天 A 要先在目录里找到 B：目录只认 `config.peers` 里、能直连读到名片的主机（`src/index.ts` 的 `resolutionPeers`、`directoryPeerCandidates`），B 只经 R 可达时找不到它（[1477-relay-send.md](1477-relay-send.md) §6）。第 13 节第 6 片补上这一步。
- 经中继的对端有明确的 home：它自己的 origin。
- 双向体检经 R 跑通，报告写明每一腿是不是经了 R；两端各自记下收到的那一腿。
- 属主动作一共四步：R 批准端点对、B 发邀请、A 提出、B 接受。授权在 A、B 两端的确认并进提出和接受（第 8 节），与 #1477 终点「提出 1、两端同意各 1、中继同意 1」对得上：B 的邀请和接受合起来是对端同意。

## 2. 前提与本片不做

- R–A、R–B 两条配对有效，且在 R、A、B 上都复核过（`review` 存在）。R 打开 `originClaimPinnedKeys`，用钉选验 A 的签名。B 验 R 的本跳用的是 B–R 配对行的公钥，与这个开关无关（`src/relay-hop-check.ts` 的 `checkRelayHop`）；经中继的提出里，A 的签名用正文名片的公钥验（第 5 节），也不看这个开关。配对之后两端收经中继的业务，照 3b-3a 都要打开这个开关：B 收 A→B，A 收 B→A。
- 每个经中继的面各有一个能力位，写在 B 的名片 `capabilities` 里。R 转发前核对应的那一个，不声明就回 409，与今天的 `relayHop` 同法（`src/faces/relay-forward.ts` 的 `declares`）：`direct` 看 `relayHop`（今天就有），`pair` 看 `relayPair`，`check` 看 `relayCheck`。
- 本片不做：经中继的 CLI 请求方准入（经中继的请求拒 CLI 身份，照旧）、端到端加密、多跳、自动挑选中继。

## 3. 流程

| 步 | 谁 | 做什么 |
|---|---|---|
| 0 | R 的属主 | 在 R 上批准端点对 (A,B)：一次生成两条授权，A→B 一条、B→A 一条，作用面 `pair`、`direct`、`check` |
| 1 | B 的属主 | 在 B 本机界面发邀请（照今天：nonce、完整指纹、地址、15 分钟），地址里要有 R 拨 B 用的那个 |
| 2 | A | 向 R 取要约（第 4.3 节），挑目标指纹等于邀请指纹、B 的地址在邀请地址里的那条；经 R 取 B 的名片（第 4.1 节），核名片公钥的指纹等于邀请里的指纹 |
| 3 | A 的属主 | 提出：贴邀请、选中继 R、选核对依据（第 7 节），看着要约同意。A 建蓝图、签名、算邀请证明，经 R 发出（第 4.2 节） |
| 4 | B | 收件（第 5 节），回签名的待定回执；R 原样带回 |
| 5 | A | 用名片里 B 的公钥验回执，写自己一半：配对行和两条授权记录（第 6、8 节） |
| 6 | B 的属主 | 在 B 本机界面接受：选核对依据，打进 A 的完整指纹，确认 A 的地址；对上才写配对行和两条授权记录 |
| 7 | 任一端属主 | 体检（第 10 节），可选；接受时勾 `verifyLink` 就在第 6 步之后自动跑 |

第 5 步之前，A、B 之间没有任何业务可达；第 6 步之前，B 不认 A 的任何业务请求。

## 4. R：新作用面与入口

授权的作用面（`scope`）增加两个值：`pair` 只在 relay 角色上有意义，`check` 三端都有。`card` 不另立作用面：授权有效（角色 relay、在期内），就能经 R 读目标的名片。名片本来是公开的，R 自己就读得到；配对前 A 用它核邀请指纹，配对后两端用它在目录里找对端（第 13 节第 6 片）。

### 4.1 取名片：`GET /a2a/relay/<grantId>/card`

- 这是发给 R 本身的请求，不转给 B：调用方带 OriginClaim（Sig2），受众是 R 的这个地址。授权已经指定了目标配对，所以不用目标的地址。
- R 依次核对：
  1. 限速、路径；
  2. 不收已带 `x-a2a-relay-` 头的请求；
  3. 授权 `grantId` 有效，角色 relay，在期内；
  4. 调用方的签名在 R 的钉选路径上验过，配对就是授权的源配对。
- R 从目标配对的地址取名片（宿主的 `peerFetch`，经名片缓存），按名片缓存所存的交回。调用方已经验过身份，所以取不到名片时回 502 `relay-unreachable`，与 `direct` 相同。
- R 可以交回任何一张自签名片。拦住调包的是调用方核公钥：配对前 A 核「名片公钥指纹 = 邀请指纹」，前提是邀请经独立渠道拿到（第 7.1 节）；配对后核「名片公钥 = 配对行钉的那把」（第 13 节第 6 片）。这里 R 只是传话，信任锚是邀请里的指纹或钉选的公钥，所以这不是 #1477 不采用的「中继代取名片」。
- 拒绝一律回同一个不透明 404，与 `direct` 相同。

### 4.2 提出：`POST /a2a/relay/<grantId>/pair`

- A 带 OriginClaim（Sig3，绑正文），受众是 `<B 的地址>/a2a/pair/propose`。B 的地址是邀请里的地址之一，并且等于要约里 R 认得的 B 的地址（第 8 节）；对不上就不能经这个 R 提出。
- 正文是 `{invite:{id, fingerprint, proof}, fromUrl, blueprint, card}`：
  - 不带 nonce。R 为了核 Sig3 会读到整份正文，所以 nonce 不出 A；`id` 和 `proof` 见第 5.2 节；
  - `card` 是 A 自己的自签名片，只放签过名的字段（`name`、`session`、`team`、`capabilities`、`expiresAt`、`records`）和 `publicKey`、`signature`。`peers` 这类不在签名里的字段 B 验不了，不放。名片计入 32 KiB 正文上限，不另设上限；A 发出前核总大小，超了不发，告诉属主。
- R 的核对同 4.1，正文上限是 B 的提出面的 32 KiB（`PAIR_WIRE_MAX`），另核作用面含 `pair`，受众的 origin 是目标配对的地址、路径是 `/a2a/pair/propose`（与 `direct` 同法），B 的名片声明 `relayPair`（第 2 节）。核过之后：
  1. R 按 [1477-relay-hop.md](1477-relay-hop.md) 签本跳；
  2. 再加一个头 `X-A2A-Grant-Offer`，内容是 R 签过的这条授权的要约（第 8 节）：要约 `{ text, signature }`（与 `offers` 应答里的一项相同）的 JSON 文字（UTF-8）的标准 base64（`src/relay-offer.ts` 的 `relayOfferHeader`）；B 先用 `readRelayOfferHeader` 读出这个对象，再用 `readRelayOffer` 验签、读原文。只在成对批准的授权下转（第 4.3 节那样的一对），单条授权回不透明 404。这个头不用 `x-a2a-relay-` 前缀：本跳规范要求 B 读到的中继头恰好是那五个，这条规则不动；
  3. 转给 B，B 的应答原样交回 A。

### 4.3 取要约：`GET /a2a/relay/offers`

- 发给 R 本身。调用方带 OriginClaim（Sig2），R 用钉选验过。受众是 R 的名片地址或 R 配的 `originClaimAudiences` 之一：R 只认这些，不把请求到达的地址算进去（第 4 片的 A 照此签）。与 R 配对过、复核过的主机都能取：A 在提出前取；B 接受时用随提出送到的那份（第 8 节）。
- R 列出调用方是源或目标、还没撤销、在期内的授权，签名交回（第 8 节）。没有就回空表，不回 404，因为调用方已经是 R 的配对对象。
- 一对授权按两个方向各出一份要约，各以自己那条在前，所以一对的两端各拿到两份。只列成对批准、两行都有效、都在期内、互相指着的授权；单条批准的（`approve`）不列，首接两步都要同时写两条。
- 调用方用本机与 R 那条配对钉选的公钥验要约签名。
- A 的提出页用它找这样的要约：作用面含 `pair`，要约里 A 的指纹是自己的，目标指纹等于邀请指纹，B 的地址在邀请地址里。本机已持有的授权号跳过：同一授权号只在它钉的配对上再确认（第 12 节），首接时新配对还没有授权钉着。没有对得上的，就不能经中继提出。
- 旧 R 对这个 GET 回 404（今天 `/a2a/relay/` 入口只收 POST）。页面把它读成「这个 R 还不支持经中继首接」。
- 实现（第 4 片的第一步，`src/faces/relay-contact.ts`，A 的配对面动作 `relay-offers`）：属主给出邀请和本机与 R 那条复核过的配对。A 向 R 取要约（受众是那条配对的地址，配对时取自 R 的确认地址），用钉选的公钥验签，按上一条挑；再经第一条对得上的要约的授权取 B 的名片（第 4.1 节），核自签名和「公钥指纹 = 邀请指纹」。R 回 404 读作 `relay-refused`，不通或取不到名片读作 `relay-unreachable`，读不懂读作 `relay-answer`，没有对得上的读作 `no-offer`，名片不是邀请那把钥匙读作 `key-mismatch`。这一步只读：不写账本，邀请也不花。第 4 片的提出复用同一步。
- 要约会在 B 的属主同意之前，把 B 的地址和指纹交给 A。R 的属主已经逐个端点对批过（第 3 节第 0 步），这在批准的范围之内。

## 5. B：收经中继的提出

入口还是 `/a2a/pair/propose`。今天这个入口不读请求头：`src/faces/pair.ts` 的提出处理依次是限速、读正文、核邀请字段、核蓝图、`halfFor`、核签名人、核账本可读、花邀请、核 ops 范围、取名片、入待定，不经 `verifyOriginClaim`。「别的面见到中继头一律拒」写在 `verifyOriginClaim` 走的 `relayedClaim` 里（`src/relay-hop-check.ts`，`not-open`），提出入口不经过它。所以今天带中继头的提出会被当成直连提出处理。

对旧 B 的保护有三层：

- R 先核 `relayPair`，B 不声明就回 409（第 2 节）；
- 经中继的正文不带 nonce，旧 B 读不到 `invite.nonce`，在核蓝图之前就回 404；
- 经中继的蓝图两半为空，旧 B 的 op 下限（`src/pair-blueprint.ts` 的 `opsRefusal`）也会在花邀请之前拒掉。

新 B 按有没有 `x-a2a-relay-` 头分支：有，只走经中继这一支，验不过回 404，不落回直连那一支；没有，照今天走直连那一支。第 3 片对两边各有一条测试。

### 5.1 核对

B 核对下面各条，任一不成立回不透明 404：

1. 限速与正文上限照今天：读正文之前按套接字地址限速（经中继时就是 R 的地址，每分钟 5 次，配对少见，够用），正文 32 KiB。
2. 本跳：照 [1477-relay-hop.md](1477-relay-hop.md) §5 的顺序核。这一支与 `direct` 有四处不同：
   - B 这时还没有这条授权的 receiver 记录，授权号、代次和期限对照要约（第 4 条）；
   - A 的签名不走钉选，用正文名片的公钥验（第 5 条）；
   - 没有 `sourcePairId` 可比，改核要约里 A 的指纹（第 4、5 条）；
   - 受众路径是 `/a2a/pair/propose`，作用面是 `pair`。

   所以这一支不复用 `relayedClaim`（它写死 `direct`，没有钉选结论就拒）：用 `readRelayHop` 读头、`verifyRelayHop` 拿 B–R 配对行的公钥验本跳签名，其余各条在这一支里逐条核。
3. 中继配对：`relayKeyId` 指 B–R 那条配对，有效且复核过。
4. 要约：`X-A2A-Grant-Offer` 用同一把 R 的钉选公钥验过；授权号、代次与本跳一致，本跳时刻在要约写的期限内；B 是要约里 A→B 那条的目标，作用面含 `pair`；要约里 B 的指纹等于本机指纹。
5. A 的身份自洽：
   - 正文里 `card` 的自签名有效；
   - 名片公钥 = 蓝图签名人 = OriginClaim 签名人，它的指纹等于要约里 A 的指纹；
   - OriginClaim 的 Sig3 用这把公钥验过，时刻在 ±5 分钟内，正文摘要对得上（O1 A：带正文的请求只认 Sig3）。第 6 条说 R 冒充不了重试，靠的就是这一步；
   - 团队一致：名片的 `team` = 蓝图里 A 的 host id 的团队 = `x-a2a-caller`（今天直连收件就核 `card.team`）；
   - 正文 `fromUrl` 与 OriginClaim 的 `callerUrl` 同 origin，两者都在 A 的 Sig3 之下；这个 origin 也等于要约里 A 的地址的 origin，那是 R 与 A 那条配对行的地址（第 8 节）。这与 A 核要约里 B 的地址对称（第 4.2 节）。

   今天的名片里没有地址字段。直连时 B 从 `fromUrl` 取回名片来证明地址；经中继没有这一步，A 的地址是 A 签过名的自述，与 R 认得的 A 的地址一致，仍要由 B 的属主在第 6 步明确确认（第 7.1 节）。B 不取 A 的名片（连不上），A 是谁、在哪，都等第 6 步属主核对。
6. 重复提出：待定项或有效配对行里已有同一 `pairId`，且记的 A 公钥等于这次的，就到此为止，只回一份新签的回执（第 5.3 节）。同一 `pairId` 而钥匙不同，或碰上的是墓碑行，回 404。
7. 邀请证明（第 5.2 节）核过。
8. 新增的收件检查：A 的钥匙和地址不在本机配对账本的有效行里（R 的钥匙就在里面）。今天这一条在接受时由 `checkPairedEligible` 核，经中继的提前到收件。碰上墓碑的照今天，接受时由属主选 `replaceRevoked`，与 `src/paired-peers.ts` 的 `add` 规则一致。
9. 其余照今天：
   - 蓝图签名与 `halfFor`（A 的钥匙不是本机的，今天就由核蓝图兜住）；
   - ops：经中继的蓝图两半必须为空（第 9 节）；
   - 配对账本可读；
   - 花掉邀请。

第 6 至 9 条在一个同步步骤里做完。花掉邀请之前什么都不改，拒绝又都是同一个 404，所以花邀请之前各条的先后不影响结果（代码的次序是 6、9 的蓝图、8、7，再花邀请、写待定）。待定满了（同来源 3 条、全局 20 条）时邀请已经花掉，与直连一样：A 重试只会碰上 `used`，要 B 的属主另发邀请。

实现：第 2 至 5 条在 `src/relay-pair-intake.ts` 的 `checkRelayedProposal`，不读写账本；第 6 至 9 条在 `src/faces/pair.ts` 经中继那一支。这一支从读完正文到回执不让出执行，所以并发的重试在第 6 条就碰上已写的待定项，不会走到写待定。邀请簿按邀请 id 存，直连按 nonce 算出 id 再找（`src/pair-intake.ts` 的 `spend`、`spendByProof`）。第 8 条用 `checkPairedEligible`，墓碑照今天留给接受时的 `replaceRevoked`。

[1477-decision-gates.md](1477-decision-gates.md) §3 定的是：经中继进入、要按钉选验的请求，记录缺失即拒。经中继的提出正是「A 在 B 上还没有记录」，所以这一支是那条规则唯一的例外：只限这个入口，只产生待定项；写配对行要等第 6 步属主核对。decision-gates §3 有一句指向这里。

收下后写待定项：

- 待定项多记 `relay: {pairId: B–R 配对号, offer}`；
- 公钥取 A 的名片里的；
- 待定上限的来源键用「B–R 配对号 + A 的指纹」，不用 R 的套接字地址。写进待定之前，邀请证明已核过、邀请已花掉，所以这个键由邀请次数兜住；
- 页面上标「经中继，须独立核对指纹和地址」。属主入口的待定列表给这一项带上 `relay`（R 的配对号和要约原样），页面据此标注。

### 5.2 邀请证明

经 R 的正文不带 nonce，带：

- `id`：nonce 的 UTF-8 文字（不先按十六进制解码）的 SHA-256，小写十六进制；
- `fingerprint`：A 从邀请里读到的 B 的指纹，照今天；
- `proof`：以 nonce（UTF-8）为钥匙，对下面这个数组的 JSON 文字（UTF-8）算 HMAC-SHA256，十六进制：

  ```
  ["a2a-pair-invite-proof/1", pairId, A 的指纹, B 的指纹]
  ```

B 按 `id` 找到自己发出的邀请，照今天核期限、是否用过和指纹，再用存着的 nonce 算一遍 `proof`，按常量时间比对。核过才花掉邀请。

- R 只看到 `id` 和 `proof`，算不出 nonce，也就不能经 B 的直连入口花掉这个邀请（直连那一支照今天要 nonce 明文）。`proof` 绑了 A 的指纹，R 拿去配不了别的钥匙。
- 协议 §5「经 R 传递的邀请码一律视为已暴露」照旧成立：经 R 走的只是证明，信任锚仍是第 7 节的独立核对。
- 邀请本身若经 R 传给 A，R 手里就有 nonce，可以经 B 的直连入口花掉它。这是今天直连配对就有的风险，本稿不改；所以邀请要经独立渠道给 A，经 R 转来的邀请不能当依据（第 7.1 节）。
- 直连提出不变，照今天带 nonce。

算法在 `src/relay-pair-proof.ts`（`inviteIdOf`、`inviteProofOf`、`inviteProofHolds`）。比对前先核 `proof` 是 64 位小写十六进制。冻结向量（`tests/unit/relay-pair-proof.spec.ts`）：A、B 的钥匙同第 8 节的要约向量，nonce 是 `000102030405060708090a0b0c0d0e0f`，`pairId` 是 `pair_00000000000000e1`；`id` 是 `d65df89f702eec58ca3c7bf2001c9ffc7cd80553ae01d42a799ba26756142d96`，`proof` 是 `666360ac3693679994cf4e99524e2f4205befb85b8677ec24980607974559600`。HMAC 的正文是下面一行：

```
["a2a-pair-invite-proof/1","pair_00000000000000e1","788de5096f8b530eef97a4015cffb7cfeb260c23795b846bf8112682a93b1101","c7c4c473d09d1bdb37e2a6c5aae8dc137b666abf926c4ca9c8f0a177c5e31a62"]
```

### 5.3 回执

应答 200 是 `{ok, pairId, state, ts, ack}`。`state` 是 `pending`，B 已接受时是 `paired`；`ts` 是 B 签的时间（毫秒，十进制字符串），A 用它重建原文：

- `ack` 是 B 的节点钥对下面这个数组的 JSON 文字的签名：

  ```
  ["a2a-pair-pending/1", pairId, 邀请 id, A 的指纹, B 的指纹, state, ts]
  ```

- 签的是邀请 id（nonce 的摘要），所以回执里不出现 nonce。配对行和待定项都不存邀请 id，两种状态的回执里，邀请 id 都取自这次请求，B 不另核。所以和 B 配过对的 R，用自己的钥匙、拿 B–R 那条配对的 id 发一份经中继的提出，也能拿到一份 `paired` 回执；回执里的源指纹是 R 自己的，A 核不过，所以无害。
- `state` 签在数组里，R 改不了。A 的页面照它显示「对端待接受」或「对端已接受」。
- 重复提出（第 5.1 节第 6 条）回一份新签的回执，`ts` 换成当下，不新增任何状态。A 丢了应答、R 扣下回执时，A 原样重试就能拿到。R 签不出 A 的 Sig3，冒充不了重试。
- 签名是标准 base64，与本跳证明、要约一致（`src/relay-pair-proof.ts` 的 `signPairPending`、`pairPendingHolds`）。冻结向量（`tests/unit/relay-pair-proof.spec.ts`）：B 的钥匙同第 8 节的要约向量（公钥 `MCowBQYDK2VwAyEAF0VTtFbd38aQjsqxwQH+arIeK6oGF3lbfUOmNIKZP9U=`），字段同第 5.2 节的向量，`state` 是 `pending`，`ts` 是 `1766275200000`；签名是 `GOGdl+uUHKDpCK1rSCq+hHY79YsNQdkZ/aq/rTIRaxYov9XM4WywgutNRPlkIFoT45lOdZdBIpkbIvzGbepWBg==`，原文是下面一行：

  ```
  ["a2a-pair-pending/1","pair_00000000000000e1","d65df89f702eec58ca3c7bf2001c9ffc7cd80553ae01d42a799ba26756142d96","788de5096f8b530eef97a4015cffb7cfeb260c23795b846bf8112682a93b1101","c7c4c473d09d1bdb37e2a6c5aae8dc137b666abf926c4ca9c8f0a177c5e31a62","pending","1766275200000"]
  ```

## 6. A：验回执、写自己一半

- 回执用第 2 步核过指纹的 B 的公钥验过，`pairId`、邀请 id 与这次提出一致、`ts` 在 ±5 分钟内，A 才写：
  - 配对行：`baseUrl` 是邀请里的 B 的地址（第 4.2 节），不写进 `peers`；
  - `review`（第 7 节）；
  - 两条授权记录（第 8 节）。

  授权记录写不进去时，撤回刚写的配对行，不留半截，照今天 `commitHalfAndPair` 的回滚做。B 接受时同样。
- 为了重试，A 留住这次提出：`pairId`、蓝图、名片、`invite` 三项和这次用的授权号，放在内存里，到拿到回执或邀请过期为止。重试时经同一条授权原样再发，只重签 OriginClaim，因为 Sig3 的时窗只有 ±5 分钟。B 的待定项记的是第一次送到的要约，第 5.1 节第 6 条不比授权号，换一条授权重试，两端写下的授权就对不上。今天 A 每次提出都新生成 `pairId`，经中继的重试不这样做。A 重启丢了它，按第 12 节收拾。
- 回执验不过或缺失：A 不写任何东西，可以原样重试（第 5.3 节）。R 回 409 是 B 还不支持，A 告诉属主「对端不支持经中继首接」。
- 今天直连时，A 凭 B 不签名的 200 就提交。经中继时那个 200 只是 R 转来的话，所以要签名。
- 实现（第 4 片的第二步，A 的配对面动作 `propose` 带 `relayPairId`）：属主给出邀请、本机与 R 的配对和自己的依据（`basis`，`note` 可选，第 7.1 节）。A 照第一步取要约和名片，只在属主看过的那条要约下提出：两条授权的授权号与代次（`grantId`、`generation`、`reverseId`、`reverseGeneration`）都要与 R 现在给的要约相同，R 的属主在此期间改过授权，代次就变了，回 `no-offer`，属主重读要约看过新条款再提出；`fromUrl` 取本机已确认地址里与要约 A 地址同源的那个，没有就回 `address`；本机没有签名名片（`announce` 关着）时什么也不问 R，回 `own-card`（读要约 `relay-offers` 也一样），正文超过 32 KiB 回 `card-too-large`。回执的 `state` 读 `pending` 或 `paired` 都写（B 的属主可能已经接受）；配对行的 `verifiedCallerUrls` 照直连提出写邀请地址的根 origin。R 回 409 读作 `peer-unsupported`，回 429 读作 `rate-limited`（读要约和名片时也一样），回 404 读作 `peer-refused`（R 和 B 的拒绝都是不透明的 404），回执不对读作 `receipt`。留住的提出最多 32 份，邀请到期的先清掉，满了先丢最早的；重试只走它出去时那条授权：R 不再给那条授权，回 `no-offer`；在别的授权下提出，回 `kept-grant`；这两种都要请 B 的属主另发邀请。

## 7. 独立指纹核对与留痕格式

### 7.1 核对

两端属主各核一次，核对的依据都要独立于 R：

- **A（提出时）**：依据是邀请本身。属主在 B 本机界面拿到邀请（`peer-host-ui`），或者从 B 的属主那里线下拿到（`offline`）。宿主核「名片公钥指纹 = 邀请指纹」；B 的地址也取自邀请（第 4.2 节），所以 A 这一行的指纹和地址都独立于 R。邀请如果是经 R 转来的，就不能当依据：属主要另外打进经独立渠道得到的完整指纹。
- **B（接受时）**：属主在 A 本机界面读到 A 的指纹和地址（`peer-host-ui`），或者线下核对（`offline`），然后打进完整的 64 位十六进制指纹，宿主核它等于待定项公钥的指纹。接受页列出 A 的地址（`fromUrl` 的 origin），属主要明确确认（打进或勾选），像今天 `review-pair` 要填地址那样；确认的 origin 记进这一行的 `verifiedCallerUrls`（第 9 节）。

实现（第 3 片，`src/faces/pair.ts` 的 `accept`）：

- 带 `relay` 标记的待定项，属主照 `review-pair` 的写法给出依据：`basis`、完整 `fingerprint`、`addresses`，`note` 可选。宿主用 `reviewMismatch` 核指纹是待定项公钥的、每个地址是 `fromUrl` 的 origin（与 `review-pair` 核配对行同一条规则）。
- 宿主再核 B–R 配对仍有效，用它的公钥重读待定项里的要约，然后先写配对行（`review.relay` 记 B–R 配对号），再经授权账本的 `confirmAll` 一步写下两条授权（第 8 节），审计一行。
- 写不进授权，就撤回刚写的配对行（`unpair`，不留墓碑），待定项留着。撤回也失败时回 500 `relay-grants-unwithdrawn`：配对行还在，属主先 `unpair` 它，再接受或拒绝。带 `replaceRevoked` 接受时，同钥或同址的墓碑在写配对行时已经换掉，撤回后不复原：属主带这个选项，本来就是要换掉它（页面不带）。
- 这类待定项不收 `admit`（`admit-relay`），`verifyLink` 回 `unavailable`，到第 5 片体检经 R 为止。

经中继首接只收 `peer-host-ui` 和 `offline` 两种依据，与 `PAIRED_REVIEW_BASES` 的注释（L7 A）一致：经中继的消息、缓存的名片都不算依据。两端的指纹和地址都由属主独立核过，所以 L7 A 对这两种依据的定义在经中继的行上照旧成立。`pairing-confirmation` 只留给直连配对。

### 7.2 留痕

协议 §5 要确认记录留下依据的来源、被核对的端点、完整指纹、确认者与时间，以及相应配对记录的引用。这几样都在配对行上：

- 完整指纹：这一行钉的公钥。复核和接受时，宿主都核过属主打进的指纹等于它的指纹，所以 `review` 不再重抄。
- 被核对的端点：同一次提出、接受或复核写下的 `verifiedCallerUrls`，只由属主的这三个动作写。经中继时，A 提出写的是取自邀请的 B 的地址，B 接受写的是属主确认的 A 的 origin（第 7.1 节）。
- 确认者、时间、依据种类：`review` 的 `by`、`at`、`basis`，今天就有。
- 相应配对记录的引用：就是这一行本身。

`review` 加两个可选字段，记属主补写的依据细节和经过的中继：

```
review: {
  by: 'browser-owner', at, basis,          // 今天就有
  note?: '<1–200 个字符，按码点计>',        // 属主补写的依据细节，比如「在 B 本机界面，12-21」；不得含邀请码
  relay?: '<本机与 R 的配对号>'             // 经中继首接时填
}
```

- 协议 §5 要的依据来源就是 `basis`（走的哪条渠道），今天就存。`note` 是属主补写的细节（哪台主机的界面、何时），可选；`review-pair`（事后复核）也收它。账本写入时守 `note` 的规则：1–200 个字符（按码点计）的纯文本，不收单独出现的 32 位十六进制串。读取时只要是文字就读得过。
- 回退兼容：
  - 旧版本的 `validReview` 只核 `by`、`at`、`basis`（`src/paired-peers.ts`），所以多出的字段读得过；
  - 旧版本只在对这一行再做一次 `review-pair` 时整个换掉 `review`，这几个字段才会丢，降为只有依据种类的复核，不会判坏。旧版本的 `revoke` 和写别的行都原样保留它们。
- 缺依据、指纹对不上、`note` 里单独出现 32 位十六进制串（邀请码的样子）：不写，给属主说明原因；接受时留在待定。

## 8. 授权要约与确认

- R 批准端点对时（属主入口的 `approve-pair` 动作）生成两条授权（A→B、B→A），各自的字段同今天（[1477-pairing-relay-protocol.md](1477-pairing-relay-protocol.md) §5.1）。两行一次写下，每行记对面那条的 id（`reverseId`），要约据此列出这一对。旧版本读得过多出的字段，撤销时也原样保留。R 的属主批准时选作用面；对端还是第 1 片之前的版本时只选 `direct`，因为它们的 `confirm` 只收 `direct`。
- 要约是一段文字加 R 的节点钥对它的 ed25519 签名。文字是下面这个数组的 JSON 文字（UTF-8）：

  ```
  ["a2a-relay-offer/1", R 的指纹, ts,
   [源→目标 的 id, generation, scope, notBefore, expiresAt],
   [目标→源 的 id, generation, scope, notBefore, expiresAt],
   源的指纹, 源的地址, 目标的指纹, 目标的地址]
  ```

  `ts` 是 R 签的时间。地址是 R 认得的两端的地址（R 与两端那两条配对行的 `baseUrl`），由 R 担保：R 直连核过它们。向量随第 2 片冻结。

  第一个授权格（第 4 项）是这份要约的那条授权，源和目标按它读：A→B 那条的要约里 A 是源，B→A 那条的要约里 B 是源。`ts`（毫秒）和代次写成十进制字符串，签名是标准 base64，与本跳证明一致（`src/relay-hop.ts`）。应答是 `{ ok: true, offers: [{ text, signature }] }`；收方验签后读交来的原文，不再序列化（`src/relay-offer.ts` 的 `readRelayOffer`：各格类型不对、代次或 `ts` 不是十进制字符串的，一律读不出）。

  冻结向量（`tests/unit/relay-offer.spec.ts`）：R 的钥匙同本跳向量（种子 0x20…0x3f，公钥 `MCowBQYDK2VwAyEAKay64UG8yvCyLhqU000LxzYeUm0L/hLIl5S8kyKWbdc=`），A、B 的钥匙种子是 0x40…0x5f、0x60…0x7f。三把钥匙都按本跳向量的 PKCS#8 前缀由种子生成（[1477-relay-hop.md](1477-relay-hop.md) 第 4 节），指纹是公钥 SPKI DER 的 SHA-256 十六进制。原文是下面一行，签名是 `5UOI7W3buxeBZmL3T7Y0Lmr0xGafYMK91txaR1IopkLTtMs9huS1ICJ50H/OkazX1jx/X1/UAaPhjctU+UalBw==`。

  ```
  ["a2a-relay-offer/1","824c89aa8efb95ef93629b4519599129cace4adac9a6180daba31ceed41ecee6","1766275200000",["grant_00000000000000c3","3",["direct","pair","check"],"2025-12-21T00:00:00.000Z","2026-01-21T00:00:00.000Z"],["grant_00000000000000d4","1",["direct","pair"],"2025-12-21T00:00:00.000Z","2026-01-21T00:00:00.000Z"],"788de5096f8b530eef97a4015cffb7cfeb260c23795b846bf8112682a93b1101","https://host-a.example.invalid","c7c4c473d09d1bdb37e2a6c5aae8dc137b666abf926c4ca9c8f0a177c5e31a62","https://host-b.example.invalid/mount"]
  ```
- 要约这样到 A、B：
  - **A**：A 向 R 拉（第 4.3 节），A 上不开新的入站面；
  - **B**：随经中继的提出送到（`X-A2A-Grant-Offer`），接受时用的就是这一份，R 签过，B 用钉选的公钥重读。
  - 要约只在提出、接受的页面上显示和使用，不直接改授权账本。A 的提出页在属主选了中继、读入邀请时拉，每换一次都再拉。
- 确认：
  - A 的提出一步写 A→B 的 sender 记录、B→A 的 receiver 记录；
  - B 的接受一步写 A→B 的 receiver 记录、B→A 的 sender 记录。

  页面在提出、接受前列出要约内容（中继、作用面、期限、代次、对端地址），属主是看着要约同意的。L2 A「接收端只认本机确认过的授权」照旧成立。
- 实现（第 4 片的页面，`nexus-stage/src/wb-host-pairings.ts` 的「向对端提出配对」）：属主把对端给的一次性邀请粘进输入框，读进内存就从框里清掉，邀请码不进页面。然后选直连，或者选经某条有效的配对。选了中继就拉一次要约，列出第一条要约的两条授权（作用面、期限、代次）、R 认得的两端地址和经中继读到的对端名片；属主看着它选依据（邀请是在对端本机界面上拿到的，或是线下从对端属主拿到的），写备注，再提出；提出带上这条要约两条授权的授权号与代次，A 只在它下面提出。提出回 `no-offer`（R 的属主在此期间改过授权）、属主也还在这条路线和这份邀请上时，页面丢掉所示要约，动作结束后再读一次，状态行写明要约变了，属主核对新条款再提出；别的拒绝（`kept-grant` 也是）留着要约，状态行写宿主的错误和下一步，再点提出就原样重发。宿主的应答带名片公钥的指纹，页面拿它和对端地址再与邀请核一次；读不出的粘贴连同之前读到的邀请一起忘掉。页面按回执显示「对端待接受」或「对端已接受」；被拒时邀请留着。直连走同一个入口。
- 这两步写授权时，「两条配对都须有效」用的是刚写下的 A–B 配对行，所以先写配对行，后写授权。
- 变更：R 上 `change` 后代次加一，R 从此用新代次签本跳（`src/faces/relay-forward.ts`）；接收端只认本机确认过的代次（`src/relay-hop-check.ts`）。所以从变更到接收端的属主确认新代次，这条授权上经 R 的请求被拒，业务停着：A→B 等 B 确认，B→A 等 A 确认。这是今天的规则，本片不改，也不设两代并存。两端属主用今天的 `confirm` 确认新代次。
- 撤销同今天：任一端撤销，本机就不再收发这条授权。

## 9. home 与配对行

- 经中继的对端，home 是它自己的 origin：
  - B 看 A：`fromUrl` 与 OriginClaim `callerUrl` 的 origin，B 的属主接受时明确确认过（第 7.1 节）；
  - A 看 B：邀请里的 B 的地址，也等于要约里 R 认得的那个，是 A 配对行的 `baseUrl`。A 经中继发 `direct` 时按它找授权（`src/relay-send.ts` 的 `relayRouteFor`），签名受众也用它。
- R 不进 home，也不进受众表（C-min）。走哪个 R 是传输事实，记在授权上，不记在 home 上。
- 配对行的 `verifiedCallerUrls`：直连时是 B 直接核过的地址；经中继时是 A 的 `callerUrl` 的 origin，B 的属主接受时独立确认过（第 7.1 节）。R 只转发 `callerUrl` 在 R–A 配对 `verifiedCallerUrls` 里的请求（callerUrl 白名单对经中继照留，O3 A），这是第二道。
- 经中继的蓝图两半必须为空 op 列表：配对只写配对行，不改 `peers`、受众和画布，免得把连不上的地址写进 `peers`，引出发现取数。写法：
  - `verifyPairBlueprint` 加一个显式选项「两半须为空」，默认照今天「每半至少一个」。只有经中继那一支核过本跳之后，以及接受带 `relay` 标记的待定项时的复核（`src/faces/pair.ts` 接受处的 `verifyPairBlueprint`），才传这个选项；永远不从蓝图内容推断；
  - A 只在经中继提出时签空 op 的蓝图；
  - 测试：直连提出两半为空，在花邀请之前回 404；经中继的提出带了 op，回 404；不带 `relay` 标记的待定项，接受时仍要每半至少一个 op。直连提出两半为空在收件时就被拒，所以不会有不带标记、两半为空的待定项；接受处传的是 `relay !== undefined`，两个方向的错误各由一组测试拦住：直连接受的用例（带 op）和经中继接受的用例（两半为空）。
- 任务与回执沿用 3b-3a、3b-3b：任务行记 `relayGrantId`、`targetPairId`、`peerKey`。结果由 R 发到它配对账本里 A 那一行的 `baseUrl`，R 并核受众在 A 的地址之中（今天的 `/result` 转发）。换中继或改走直连时，沿用 #57 的同任务对账。

## 10. 双向体检经 R

- `POST /a2a/relay/<grantId>/check` 转到 B 的 `/a2a/link-check`，作用面 `check`；R 先核 B 的名片声明 `relayCheck`（第 2 节）。其余与 `direct` 同法，正文上限是 B 的体检入口的 4 KiB（`LINK_CHECK_BODY_MAX`），不带要约。
- 发起一侧（第 5b 片）：本机对对端有含 `check` 的 sender 授权时，体检经 R 走这个入口（`src/index.ts` 的 `linkCheckPeer`，`relayRouteFor` 按作用面 `check` 取路），没有就照旧直连配对行的 `baseUrl`。配对面的 `link-check` 动作、体检页的 `?peer=` 和 B 的回程都经它。经中继不带 `X-API-Key`（R 凭 A 的签名收，B 凭授权收），时限是中继发送的 20 秒。R 回 409 读作 `unsupported`（B 的名片不声明 `relayCheck`），回 502 读作 `unreachable`；别的拒绝读作 `refused`，并注明可能是 R 拒的，也可能是 B 拒的。
- B 的体检入口收经中继的请求，核对与 `direct` 相同：本跳、receiver 记录、A 走钉选的签名。经中继时：
  - 不要 `X-API-Key`；
  - 调用方不必在 `config.peers` 里。今天的入口要求 `x-a2a-caller-url` 是本机的对端（`src/faces/net-doctor.ts` 的 `peerConfigured`），经中继改由授权和 receiver 记录把关；
  - 报告里的 `you.dialledHost` 是 R 拨 B 用的地址，不是 A 拨的；`you.inPeers` 今天写死为 `true`，经中继时不写这一项。
- `bilateral` 时，B 的回程与 B 发起的体检同路（`src/faces/net-doctor.ts` 的 `d.linkCheck`，第 5b 片）：B 有对 A 含 `check` 的 sender 授权就经 R，走 B→A 那条授权：`POST /a2a/relay/<B→A grantId>/check`；没有就直连 `claim.callerUrl`。回程不带 `bilateral`，所以不递归（C-min）；今天直连的回程本来就不带，经中继照旧。
- 报告每一腿写 `via: 'relay'`，带本机与 R 那条配对的号和授权号（`relay: { relayPairId, grantId }`），或者写 `via: 'direct'`。回程那一腿是 B 写的，A 只收这两个值，号的格式不对就不收 `relay`，也不写 `via`。
- 经 R 带回的报告是 R 转来的话，页面标「经 R 转述」。双向通不通，以两端各自的本机记录为准：每端在收到对端经 R 的体检、本跳和签名都验过时记一笔（日志一行，`/__dsh_a2a/state` 的 `relayCheckTaken`；体检入口随第 5a 片记，A 收到 B 经 R 的回程随第 5b 片）。3b-6 验收取这两笔记录。

## 11. 幂等登记（3b-4 的规则）

开放新路由前，在 [1477-decision-gates.md](1477-decision-gates.md) §1.2 各补一行。R 在第 2 片开这几个入口，这几行随第 2 片补上：

- `pair`：
  - 去重键是邀请 id，一次性花掉，期限 15 分钟，不短于签名时窗 ±5 分钟；
  - 同一 `pairId`、同一把 A 钥匙的重复提出回一份新签的回执，不新增状态（第 5.3 节）；别的重放回不透明 404；
  - 回执签了邀请 id，A 收到的旧应答对不上新的提出。
- `card`、`offers`：只读，没有副作用，是发给 R 本身的请求。
- `check`：
  - 只读，加一次不递归的回程；
  - 按来源限速照今天（每分钟 30 次，经中继时来源是 R 的地址）。

## 12. 失败、回退与升级次序

- **R 不通或拒绝**：A 那边提出失败，什么都不写，可以原样重试；B 若已收下，重试拿到回执（第 5.3 节）。
- **只有一端有配对行**：
  - A 有、B 没有（B 的属主拒绝、待定项过期，或 B 重启丢了只在内存里的待定项）：A 经中继发的请求在 B 回 404，A 的页面照普通失败报出。A 的属主在 A 上 `unpair` 这一行，再撤销本机这一对授权记录。
  - B 有、A 没有（A 没拿到回执，也没重试）：A 原样重试，拿到回执，写上自己一半；A 不再重试的话，B 的属主在 B 上 `unpair`，再撤销本机这一对授权记录。
  - 要重来：各端先撤销本机的旧授权记录，再由 R 的属主另批一对，B 的属主再发邀请。重新配对接不过旧授权：同一授权号再确认，要代次更高、钉的配对相同（`src/relay-grants.ts`；协议 §5）。所以 A 的提出页跳过本机已持有的授权号（第 4.3 节）。今天 `add` 遇到同钥或同址的有效行会拒，所以重来之前先 `unpair`。
- **授权账本回退**：
  - 第 1 片起，账本认得 `pair`、`check`，回退到第 1 片之后的版本照常读。
  - 第 1 片之前的版本只认 `direct`。账本里只要有一行带 `pair` 或 `check`，整本读作 unreadable，这台主机不再经中继收发（作为 A，发给 B 的请求改走直连；失败即关）。撤销过的行也算：撤销只加 `revokedAt`，作用面留着，墓碑还要保留最近 256 条（`src/relay-grants.ts`）。
  - 账本里有这类行，又要回退到第 1 片之前时：停服务，把 `<dsh-home>/a2a/relay-grants.json` 移到别处留档，再回退。旧版本读到没有账本，就是空账本，读得通（`src/relay-grants.ts` 的 `list`）。代价是本机只含 `direct` 的其他授权也一起停了。之后 R 的属主重批（只选 `direct`），两端确认新的一对。配对账本不动。
  - 回退的是 R 或 B 时，没回退的各端先撤销本机的旧授权行，再确认新的。`relayRouteFor` 取账本里第一条有效的 sender 行，旧行不撤会一直选那条回退的一端已经不认的。
  - 发版说明写进升级注意。
- **升级次序**：先升 R，再升 B，最后升 A。
  - 旧 R 不认 `pair`、`card`、`check` 路径，回 404；对 `GET /a2a/relay/offers` 也回 404，A 的页面读成「R 不支持」。
  - B 不声明 `relayPair`、`relayCheck` 时，R 回 409，与 `relayHop` 同法。

## 13. 分片

1. 账本两处：
   - `review` 加 `note`，`review-pair` 收属主补写的依据细节；`relay` 随第 3 片写；
   - 授权账本认得 `pair`、`check`，只认得，不开面。测试：带这两个作用面的行（墓碑也算）读得通；账本文件不在时读作空账本（今天就这样，补一条断言，第 12 节的回退步骤靠它）。

   这一片不开任何经中继的新面。
2. R：批准时选作用面、一次写一对并互记 `reverseId`；入口 `offers`、`card`、`pair`、`check`，转发前核对应的能力位，签要约；第 11 节几行补进 decision-gates §1.2；交要约向量。
3. B：
   - 经中继的提出收件，按第 5.1 节逐条核（分支、本跳、要约、身份、重复提出、邀请证明、新增的收件检查、空 op 选项），签名回执；
   - 接受时核指纹、确认地址，写配对行与授权记录，写不进授权就撤回配对行；
   - 接受页对经中继的待定项不给 `admit`：今天它会直连读对端的主机名片和 CLI 名片，经中继的准入留给 [838-cross-host-link-remaining.md](838-cross-host-link-remaining.md) 的经中继场景；`verifyLink` 在第 5 片之前对经中继的待定项回「不可用」；
   - 在 decision-gates §3 补一句，指向第 5 节的例外；
   - 名片声明 `relayPair`；交邀请证明与回执向量。
4. A：向 R 取要约、经中继取名片与提出、留住提出以备重试、验回执、写一半，写不进授权就撤回配对行；用第 2、3 片的向量和假 R 测。
5. 体检经 R，两侧都做，分三步：
   - 5a（B 收）：B 的体检入口收经中继的请求，名片声明 `relayCheck`，本机记一笔（日志与 `relayCheckTaken`）；`bilateral` 先只答单程；
   - 5b（发）：A 的控制面体检对只经 R 可达的对端改走 R，B 的 `bilateral` 回程经 R，两处共用一个发送半边（`relayRouteFor` 按作用面取路）；报告每一腿写 `via`；
   - 5c（页面）：页面的「经 R 转述」，经中继的待定项的 `verifyLink`。
6. 经 R 可达的配对对端进候选池：
   - 读对端名片改在一处：`src/index.ts` 的 `fetchPeerCard`（目录经 `cachedCardFetch` 也落到它）。本机对这个地址有经中继的路（`relayRouteFor`），就经 R 读（第 4.1 节），读到的公钥要等于配对行钉的那把，不等就当读不到；没有路照今天直连。经它读名片的各处因此都读得到只经 R 可达的对端；不经它的直连读名片，这一片逐个列出，改走它或写进已知限制；
   - 目录的来源：`resolutionPeers()` 在 `config.peers` 的种子和委托之外，加上本机配对账本里有效、复核过、`relayRouteFor` 有路的配对行。配对行是属主确认的，与种子同属「属主连上的主机」（#282 S4 的口径），可以绑团队名；
   - 测试：A、B 互相连不上，只配了经 R 的授权；A 发一条消息到 B 上的团队，收齐回执；B→A 同理；
   - 仍是已知限制，3b-6 之后再做：请求恢复要直连 B 的 `/a2a/direct`，回执外发箱结果不明时的查询要直连 B 的 `/a2a/query`，B 只经 R 可达时照 [1477-relay-send.md](1477-relay-send.md) §6 停下或记结果不明。#1477 终点第 7 项要的是实发一条消息并收齐回执，不靠这两条。
7. 现场验收归 3b-6。

## 14. 请评审重点看

第二轮的阻塞 B5 和应改都改了。改法里新定的几件事：

1. B5 的补法（第 13 节第 6 片）：读对端名片统一走一处，有经中继的路就经 R 读、核钉选公钥；目录多收经 R 可达的配对行。这样 #1477 终点第 7 项是否做得到，还有没有别的直连读会挡住第一条消息。
2. 经 R 读名片不看作用面（第 4 节）：名片本来公开，这样是否合 O5。
3. 回执签进 `state`（第 5.3 节），A 留住原提出重试（第 6 节）。
4. 重来和回退时旧授权行的处理（第 12 节）。
