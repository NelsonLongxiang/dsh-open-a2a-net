# 协议补充稿：OriginClaim 配对钉公钥模式（C-min，#838 Slice 3a）

- **状态**：Draft 协议补充稿（**纯文档，零运行代码改动**；须先获**非作者安全评审 PASS + 属主明文拍板**后，才可进入 C-min 实现与 `#838` Slice 3b 中继开发）
- **关联议题 / 文档**：
  - `#838`（跨主机建联 Slice 3a）、`#952`（P4 配对收敛）、`#64`（OriginClaim 关窗）
  - 基础协议：`docs/protocol/delivery-origin-auth.md`（v1/v2 受众绑定/v3 正文绑定）
  - 前置设计：`docs/design/838-cross-host-link-remaining.md`、`docs/design/952-host-pairing-and-origin-claim-convergence.md`
- **源码核对基线**：`origin/next/0.8@f278b86fc9cec255d5ec7bbb208ad812de20c063`（2026-12-14）
  - 现行信封签验：`src/origin-claim.ts`（`ORIGIN_CLAIM_SKEW_MS = 5 * 60_000`、`ORIGIN_CLAIM_BOUND_TAG = 'a2a-origin-claim/2'`、`ORIGIN_CLAIM_BODY_TAG = 'a2a-origin-claim/3'`、`isRootOriginUrl`）
  - 现行配对持久化：`src/paired-peers.ts`（`PAIRED_PEERS_VERSION = 1`、`PAIRED_PEERS_MAX = 256`、`PairedPeer`、`PairedLookup`、`unreadable` fail-closed）
  - 现行配对控制面与入站：`src/faces/pair.ts`（`GET/POST /__dsh_a2a/pair` 严格浏览器属主、`POST /a2a/pair/propose` 单次邀请码 + 64 位指纹核验）

---

## 1. 动机与问题陈述

现行 `docs/protocol/delivery-origin-auth.md` 的验证流程（§3）要求接收方对每笔入站请求的 `X-A2A-Caller-URL` 回取 `<callerUrl>/.well-known/agent-card.json`（或命中同 URL 缓存），用该名片里的 Ed25519 `publicKey` 校验信封签名。该模型对**网络层互达**的两台宿主运作良好，但存在两个结构性限制：

1. **不可直达 / 中继场景（`#838` Slice 3b 的硬前置）**：
   - 当发送方 Host A 位于 NAT/内网、接收方 Host B 无法直连 Host A 的 `callerUrl` 回取名片时，现行在线取卡验签必然以 `no-card` 拒绝。
   - 若为了打通不可直达链路而采用「让中继主机 Host R 代取并转述 Host A 名片」，会把中继抬升为新的信任根，破坏「零额外信任锚」底线。
   - **C-min 的解法**：复用 Slice 2 已落地的属主显式配对记录（`<dsh-home>/a2a/paired-peers.json`，mode `0600`），由接收方在配对确认时持久化钉选发送方的 Ed25519 `publicKey` 与经核对的 `verifiedCallerUrls[]`。后续在默认关闭开关显式开启后，接收方直接以本地钉选公钥做端到端验签，无需回拨发送方 `callerUrl`，也不信任中继代背书身份。
2. **已配对直连场景的收敛（与 `#952` P4 同源）**：
   - 已配对宿主在 Slice 2 已由浏览器属主核对过 64 位公钥指纹并写盘 `paired-peers.json`。C-min 在不放松任何签名强度（仍强制受众绑定与正文绑定）的前提下，为已配对来源提供本地钉选验签路径，同时保留对密钥冲突与吊销墓碑的硬阻断。

**明确不在 C-min 范围内**：
- 不引入任何 TOFU（Trust On First Use）或静默自动换钥；
- 不引入「本地钉选与在线名片任一通过即可」的双轨放宽；
- 不在 Slice 3a 落地中继转发代码（中继协议细则与实现归 Slice 3b，待本稿裁定后动工）；
- 不提供端到端载荷加密（E2EE 留后续独立议题；中继场景因此严格限定仅属主自有主机可作中继）。

---

## 2. 线上格式与本地数据结构

### 2.1 线上信封格式（复用现有 v2/v3，严禁 v1）

C-min **不改变**现行 `OriginClaim` 签名规范的算法与主体头格式，继续使用 Ed25519 与 `src/origin-claim.ts` 定义的域分隔标签：

| 请求类型 | 必需请求头 | 签名原文（UTF-8） |
|---|---|---|
| **所有带 body 的 POST/PUT 请求**（如 `/a2a/direct`、`/a2a/canvas-op`、`/a2a/canvas-changed`、`/a2a/blob-stage`、`/a2a/link-check`） | `X-A2A-Caller`、`X-A2A-Caller-URL`、`X-A2A-Caller-Ts`、`X-A2A-Caller-Aud`、`X-A2A-Body-Sha256`、`X-A2A-Caller-Sig3`（可并存 `X-A2A-Caller-Sig2` 供未升级旧对端，但 C-min 只验 `Sig3`） | `JSON.stringify(['a2a-origin-claim/3', caller, callerUrl, ts, audience, METHOD, path, bodySha256])` |
| **无 body 的 GET 请求**（如 `/a2a/log`、`/a2a/blob`、`/a2a/blob-grants`、`/a2a/query`、`/.well-known/agent-card.json`） | `X-A2A-Caller`、`X-A2A-Caller-URL`、`X-A2A-Caller-Ts`、`X-A2A-Caller-Aud`、`X-A2A-Caller-Sig2` | `JSON.stringify(['a2a-origin-claim/2', caller, callerUrl, ts, audience, METHOD, path])` |

**线上新增可选定位头（对应拍板选项 O2，推荐采用）**：

- `X-A2A-Caller-KeyFp`：可选，值为发送方节点 Ed25519 公钥的 8 位或 64 位小写十六进制指纹（`canvasOwnerFingerprint` / `hostKeyFingerprint`）。
- **语义边界**：该头仅作同 `team` 多宿主场景的只读查找提示（O(1) 定位对应 `PairedPeer`），**绝不作为认证依据**；若携带但与命中记录的指纹不一致，直接拒绝 `paired-bad-sig`；若未携带且 `(caller, callerUrl)` 命中多条 `active` 记录，**直接拒绝 `paired-ambiguous`，严禁逐把试签**。

**线上硬约束**：
1. `X-A2A-Caller-Ts` 仍在 ±5 分钟（`ORIGIN_CLAIM_SKEW_MS = 300_000 ms`）内；
2. `X-A2A-Caller-Aud` 必须命中接收方本机的合法受众集合（与 `delivery-origin-auth.md` §2.1 一致，绝不读 `Host` 头）；
3. `X-A2A-Caller-URL` 必须为无凭据、无查询、无片段的规范根 origin（`isRootOriginUrl`，与 `src/origin-claim.ts:53` 一致）；
4. **严禁 v1 信封（仅 `X-A2A-Caller-Sig`）走 C-min**：缺少 `Sig2` 或带 body 缺少 `Sig3` 时，C-min 直接拒绝（`paired-sig-version`），绝不回落 v1。

**面向 Slice 3b 中继的端到端头约定（预留边界，3a 不写中继代码）**：
- 原始发送方 Host A 构造端到端 `X-A2A-Caller-*` 与 `X-A2A-Body-Sha256` 时，`X-A2A-Caller-Aud` **必须填写最终接收方 Host B 的受众 origin**，而非中继 Host R 的 origin；
- Host R 转发时**必须原字节透传**上述端到端头与原始请求体，严禁改写 `Aud`/`Method`/`Path`/`Body`；Host R 的 origin 严禁加入 Host B 的 `originClaimAudiences`；
- Host R 向 Host B 证明本跳中继授权的跳级头（如 `X-A2A-Relay-*`）与端到端头正交隔离，由 Slice 3b 单独定稿。

### 2.2 本地持久化钉选模型（扩展既有 `paired-peers.json`）

不另造第二份信任账本，直接向后兼容扩展 `<dsh-home>/a2a/paired-peers.json`（`src/paired-peers.ts`，mode `0600`，单写者原子 `tmp + rename`）：

```json
{
  "version": 1,
  "peers": [
    {
      "id": "pair_0123456789abcdef",
      "name": "peer-host-label",
      "baseUrl": "https://peer.example.invalid",
      "team": "peer-zone",
      "publicKey": "<pinned-ed25519-spki-base64>",
      "fingerprint": "a1b2c3d4",
      "audiences": ["https://peer.example.invalid"],
      "verifiedCallerUrls": ["https://peer.example.invalid"],
      "review": { "by": "browser-owner", "at": "2026-12-14T10:00:00.000Z", "basis": "pairing-confirmation" },
      "pairedAt": "2026-12-14T10:00:00.000Z",
      "revokedAt": null
    }
  ]
}
```

字段与不变量：
- `team`（peer zone）、`publicKey`（SPKI DER base64 Ed25519 完整公钥，真正的密码学钉选锚点）、`fingerprint`（8-hex 显示字段）、`revokedAt`（吊销墓碑时间戳或 `null`）：全部沿用既有 `PairedPeer` 语义。
- **`verifiedCallerUrls`（可选数组，上限 `PAIRED_AUDIENCES_MAX = 8`）**：
  - 仅允许规范根 origin（`isRootOriginUrl`，去重）；
  - 写入来源严格限定为「配对确认时由属主核对的 `fromUrl` 与已确认地址集」，**严禁运行时根据入站请求自报自动追加（禁 TOFU）**；
  - 兼容已有 `paired-peers.json`：旧记录未含该字段时不推导任何地址（L7 A），见下一条 `review`。
- **`review`（可选对象，L7 A，[裁定](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/1477#issuecomment-7872545050)）**：属主对这条配对的复核，钉选路径只认带 `review` 且带 `verifiedCallerUrls` 的记录。
  - 字段：`by`（固定 `browser-owner`，配对面只认本机浏览器属主）、`at`（ISO 时间）、`basis`（核对指纹与地址所走的渠道，须独立于对端与中继），以及可选的 `note`（属主补写的依据细节，如在哪台主机的界面、何时；1–200 个字符，按码点计，#1477 3b-5）。不存邀请码：`note` 里单独出现的 32 位十六进制串会被拒。
  - 新配对：属主在配对面确认时与 `verifiedCallerUrls` 同时写入，无需二次复核。直连配对的 `basis` 为 `pairing-confirmation`；经中继的配对两端都由属主给出 `basis`（`peer-host-ui` 或 `offline`），见 [1477-relay-first-contact.md](../design/1477-relay-first-contact.md) §7.1。
  - 旧记录（无 `review`）：视为未复核，钉选路径一律拒绝 `paired-unreviewed`；配对管理、撤销、回滚照旧。属主用 `POST /__dsh_a2a/pair { action: "review-pair", id, fingerprint, addresses, basis, note? }` 复核：`fingerprint` 须为钉选公钥的完整 64 位十六进制指纹，`addresses` 为该行已有地址（`baseUrl` 或 `audiences`）的 1–8 个根 origin，`basis` 只收 `peer-host-ui`（在对端宿主本机界面上核对）或 `offline`（线下与对端属主核对）。入站请求自报、名片缓存、经中继传来的内容都不算依据。新配对的地址带路径（挂载）时，确认写下的 `verifiedCallerUrls` 为空，钉选路径回 `paired-url-not-allowed`，同样由属主经 `review-pair` 核对根 origin 后放行；经中继接受的一端例外，它写属主确认的根 origin（1477-relay-first-contact §7.1）。
  - 字段可选，与 `verifiedCallerUrls` 同理：必填会让现存主机读不了账本、失去撤销能力（见 [`1477-paired-record-inventory.md`](../design/1477-paired-record-inventory.md) F2c）。
- **损坏文件 fail-closed**：沿用 `src/paired-peers.ts` 既定规则——文件无法读取、JSON 损坏、版本不认识或任一行校验不通过时返回 `unreadable`；**绝不视为空表**（空表会遗忘吊销墓碑）。

---

## 3. 验签顺序、兼容矩阵与降级规则

### 3.1 总开关与默认行为

- 新增独立配置开关：`originClaimPinnedKeys: boolean`，**默认 `false`**。
- **开关为 `false`（默认）**：100% 保持现行 `verifyOriginClaim` 行为（在线取卡 + 缓存），零行为变化、零兼容风险。
- **开关为 `true`（显式开启）**：按以下严格顺序执行（**零双轨放宽**）：

```text
入站请求携带 OriginClaim
  │
  ├─ 1. 查询 paired-peers.json（按 caller=team 与 callerUrl，可选 KeyFp 消歧）
  │     ├─ 状态 = unreadable        → 硬拒绝 paired-store-unreadable（不回落在线取卡）
  │     ├─ 状态 = revoked（墓碑）    → 硬拒绝 paired-revoked（即便 config.peers 仍有该 URL 亦拒绝）
  │     ├─ 状态 = ambiguous（多条命中）→ 硬拒绝 paired-ambiguous（绝不遍历试签）
  │     └─ 状态 = none（未配对来源：所称 team 没有活记录，也没有墓碑命中）→ 走现行在线取卡 verifyOriginClaim（完整服从 #64 关窗规则）
  │
  ├─ 2. 命中单条 active 配对记录（进入 C-min 本地钉选验签，不再放宽回在线取卡）
  │     ├─ 记录无 review（未复核的旧记录，L7 A）→ 硬拒绝 paired-unreviewed（属主 review-pair 复核后放行）
  │     ├─ 校验 callerUrl ∈ record.verifiedCallerUrls（精确根 origin 集合）
  │     │    不命中 → 硬拒绝 paired-url-not-allowed
  │     ├─ 若携带 X-A2A-Caller-KeyFp 且不匹配 record.publicKey 指纹 → 硬拒绝 paired-bad-sig
  │     ├─ 校验基础形状、ts (±5m)、受众 (audience ∈ ownOrigins)
  │     │    不满足 → 按现行原因拒绝 (bad-caller-shape / bad-ts / wrong-audience)
  │     ├─ 强制信封版本：带 body 或带 Sig3 必须 Sig3 + bodySha256 匹配；其余必须 Sig2；v1 不作证明
  │     │    不满足 → 硬拒绝 paired-sig-version / body-mismatch
  │     ├─ 冲突交叉检查：若本地 cardCache 恰有同 callerUrl 的有效名片且 card.publicKey !== record.publicKey
  │     │    → 硬拒绝 paired-key-conflict 并记录告警（绝不自动切钥、绝不放行）
  │     └─ 用 record.publicKey 验证 Ed25519 签名（Sig3 或 Sig2）
  │          ├─ 验签失败 → 硬拒绝 paired-bad-sig（绝不回落在线取卡）
  │          └─ 验签通过 → 返回 { ok: true, bound: true, bodyBound, verifiedVia: 'paired-pin', ... }
```

基础校验在查询配对记录之后：未配对来源（所称 team 在本机账本里既无活记录、也无墓碑命中）由第 1 步原样交回在线取卡，现行窗口内的 v1 等形式不受本路径影响（§3.2 第一行）。与某个已配对主机同 team 名、却从未确认的地址来的主机不算未配对，按第 2 步拒为 `paired-url-not-allowed`，这是 §4.2「自报伪造 callerUrl 别名」的稳妥读法。`isRootOriginUrl(callerUrl)` 由第 2 步的地址校验涵盖，记录只存根 origin。随 Sig2 或 Sig3 附带的 v1 签名不影响判定：`originClaimUnboundWindow` 开着时现行发送端都会附带它，§3.2 拒绝的是只发 v1 的宿主。实现见 `src/pinned-verify.ts`（3b-1b 的验签器，3b-1b-ii 的请求层 `pinnedClaim`），宿主接线见 §3.4。

### 3.2 与现行协议及 `#64` 过渡窗的兼容矩阵

| 场景 | `originClaimPinnedKeys: false`（默认） | `originClaimPinnedKeys: true`（C-min 开启） |
|---|---|---|
| 未配对的新/旧直连宿主 | 现行在线取卡 `verifyOriginClaim` + `#64` 窗口 | **不变**：继续走现行在线取卡 + `#64` 窗口，零放松。例外：所称 team 与某个已配对主机相同（默认 `dsh` 常见）、又从未确认的地址来时，拒为 `paired-url-not-allowed`；给它配对，或给它另起 team 名 |
| 已配对宿主（新版本，发 `Sig3`/`Sig2`） | 现行在线取卡（需直连可达） | 本地钉选公钥直验通过（零网络取卡；不可直达/中继场景同样可验） |
| 已配对旧版宿主（仅发 v1，或带 body 仅发 `Sig2`） | 按 `#64` 现行窗口规则处理 | **拒绝**（`paired-sig-version`，见选项 O1 推荐：不给 C-min 留 v1/无体绑定降级口；升级对端或临时关闭 `originClaimPinnedKeys`） |
| 已 `revoke` 的宿主 | 若仍在 `config.peers` 则在线取卡仅受现行门禁 | **一律硬拒绝 `paired-revoked`**（不受 `config.peers` 残留或 `cardCache` 影响） |
| 已配对宿主但 `callerUrl` 不在 `verifiedCallerUrls` | 走在线取卡 | **一律硬拒绝 `paired-url-not-allowed`**（不自动加入白名单，禁 TOFU） |
| 已配对但未复核的旧记录（无 `review`） | 走在线取卡 | **一律硬拒绝 `paired-unreviewed`**（属主经 `review-pair` 复核后放行；不从 `baseUrl` 推导地址，L7 A） |
| 已配对宿主换钥（在线名片新钥 ≠ 钉选钥） | 在线取卡用新钥 | **一律硬拒绝 `paired-key-conflict`**（须属主手动 `revoke` + 重新配对核对新指纹） |

### 3.3 独立观测指标（绝不污染 `#64` 7 天关窗计数）

- C-min 本地直验通过的请求**不计入** `legacyInbound`、`unboundInbound` 或 `boundMissInbound`，确保 `#64` 的 `WindowMeasure`（`originClaimWindow`）纯粹反映未配对/旧版流量。
- 在 `/__dsh_a2a/state` 与 `net-doctor` 增加只读独立计数：`pairedPinVerifiedInbound`、`pairedPinKeyConflict`、`pairedPinRevokedRefused`（及 `net-doctor` 对 `paired-key-conflict` 的明确故障提示）。

### 3.4 宿主接线（3b-1b-ii）

- **开关**：`originClaimPinnedKeys` 是第五个热网络键。属主设置面 `POST /__dsh_a2a/owner-settings` 收 `{ "network": { "originClaimPinnedKeys": true | false } }`，要属主证明并记审计（`network.pinned-keys`，target 为 `on` 或 `off`），写入即生效；GET 读回当前值。
- **顺序**：`verifyOriginClaim` 先走钉选路径。没有信封、收 CLI 身份的面上本机寄存的 CLI、开关关、所称 team 未配对，都原样交给在线路径；其余由钉选路径裁决，验过即返回，拒绝不回落。
- **验过的判定**：`bound: true`，验过 Sig3 时 `bodyBound: true`，另带 `verifiedVia: 'paired-pin'`。名片取缓存里同一地址（忽略末尾斜杠）、缓存期内、未过期、同钥同 team 的那张；没有就用记录的 team 与钥拼一张不签名的身份卡，它永不入缓存。下游要签名名片的地方（如画布写入的编辑者卡）用不上它，按缺省收紧；#312 的种子证据回取在钉选路径上跳过，保持零网络。
- **连通**：开关开时，本机账本里有效、已复核、地址已确认、钥与名片相同的配对，算 `callerLinkedToThisHost` 的第 4 基。它与第 3 基同义，都是双方属主各自确认的双边手势。开关关时不加。
- **观测**：`/__dsh_a2a/state` 与 `net-doctor` 给出 §3.3 的三个计数；`pairedPinKeyConflict` 大于 0 时 `net-doctor` 报警告 `paired-key-conflict`；八个 `paired-*` 拒绝码进入拒收记录并带提示。

---

## 4. 安全考量与威胁模型

### 4.1 重放攻击（Replay）与全路由幂等盘点

`OriginClaim` 采用无状态时间戳窗（`ORIGIN_CLAIM_SKEW_MS = ±5 分钟`）。在直连和经中继投递场景下，捕获的合法 `Sig3` 请求在 5 分钟窗内仍可被精确原字节重放；且 C-min 消除在线取卡后，接收方处理延迟更低，必须靠**路由级幂等去重**兜底。

基于 `origin/next/0.8@f278b86f` 全量 `/a2a/*` 入站路由逐条盘点如下：

| 路由 | 源码位置 | 是否有状态副作用 | 现有幂等 / 防重放保护 | 经 C-min / Slice 3b 中继要求 |
|---|---|---|---|---|
| `POST /a2a/direct` | `src/faces/wire.ts:703` | 是（投递消息 / 回执 / 结算） | **已有**：24h `IdempotencyStore`（按 `task_id` 去重，冲突返 `-32002`，重放返 `-32003`）+ 回执状态机幂等 | 复用既有 24h `IdempotencyStore`，不重复造轮子；强制 `Sig3` |
| `POST /a2a/pair/propose` | `src/faces/pair.ts:1105` | 是（入队待确认配对卡） | **已有**：`PairInviteBook.spend` 原子单次消费 `nonce` + 来源限速 + 20/3/24h 上限 | 复用原子单次消费 `nonce`；Slice 3b 经中继首次接触亦须单次消费 |
| `POST /a2a/canvas-op` | `src/faces/wire.ts:384` | 是（远程画布成员/团队写操作） | **需补齐**：当前依赖 `revision`/集合状态，无请求级重放账本 | Slice 3b 允许经中继前，须补齐窗口 ≥ `2 × ORIGIN_CLAIM_SKEW_MS`（推荐 15 分钟或 24h）的 `(callerKeyFp, bodySha256, ts)` 或操作 ID 去重，并强制 `Sig3` |
| `POST /a2a/canvas-changed` | `src/faces/canvas-notify.ts:159` | 轻副作用（触发缓存刷新/通知） | 幂等通知，但可被重放放大刷盘/刷新 | Slice 3b 允许经中继前，补齐按来源限速 + 短期 `(callerKeyFp, bodySha256)` 去重，强制 `Sig3` |
| `POST /a2a/blob-stage` | `src/faces/files.ts:204` | 是（写入暂存附件与授权记录） | **需补齐**：当前按内容/请求暂存，无中继重放去重 | Slice 3b 允许经中继前，补齐窗口 ≥ ±5 分钟的幂等去重键 + 配额上限，强制 `Sig3` |
| `POST /a2a/link-check` | `src/faces/net-doctor.ts:100` | 只读（含可选单次 `bilateral` 反向探测） | 已有按来源滑窗限速（`LINK_CHECKS_PER_MINUTE = 30`）+ 强制 `Sig3` | 保持只读与限速；若经中继，`bilateral` 禁止触发多跳递归 |
| `GET /a2a/log` | `src/faces/wire.ts:491` | 只读 | 只读 + 准入鉴权 | 无状态变更；要求 `Sig2` + 受众绑定 |
| `GET /a2a/query` | `src/faces/wire.ts:601` | 只读 | 只读 + 准入鉴权 | 无状态变更；要求 `Sig2` + 受众绑定 |
| `GET /a2a/blob` | `src/faces/files.ts:135` | 只读（按授权拉取附件） | 只读 + grant 校验 | 无状态变更；要求 `Sig2` + 受众绑定 |
| `GET /a2a/blob-grants` | `src/faces/files.ts:243` | 只读 | 只读 + 准入鉴权 | 无状态变更；要求 `Sig2` + 受众绑定 |
| `GET /a2a/cli/*` | `src/faces/wire.ts:353` | 只读（CLI 名片） | 只读 | 无状态变更；要求 `Sig2` |

> **硬门槛**：Slice 3b 在未对所有允许经中继的副作用路由（`canvas-op`、`canvas-changed`、`blob-stage` 以及任何新增回调/报告路由）补齐 ≥ ±5 分钟窗口去重前，**仅允许对已有 24h 幂等保护的 `/a2a/direct` 开放中继投递**。

### 4.2 冒名与密钥替换（Impersonation & Key Substitution）

| 攻击面 | 风险描述 | C-min 防御机制 |
|---|---|---|
| **TOFU 首次接触劫持** | 攻击者在首次通信或中间人阶段注入伪造公钥并被接收方自动落盘 | **严禁 TOFU**：`paired-peers.json` 只能经浏览器属主在 `/__dsh_a2a/pair` 核对 64 位指纹后显式写入；入站验签路径严格只读，永不写入或修改 `paired-peers.json` |
| **在线名片换钥绕过钉选（双轨放宽）** | 攻击者劫持 DNS/HTTP 返回伪造名片，期望本地钉选失败后退回在线取卡放行 | **严禁双轨放宽**：命中 `active` 记录后若钉选验签失败或与 `cardCache` 冲突，直接硬拒绝 `paired-bad-sig` / `paired-key-conflict`，绝不回落在线名片 |
| **同 `team` 名碰撞（如多个节点默认 `team: 'dsh'`）** | 攻击者或错误节点冒用相同 `team` 名诱使接收方遍历试签或错认身份 | 绑定 `(team, verifiedCallerUrls)` + 可选 `X-A2A-Caller-KeyFp`；若仍命中 >1 条 `active` 记录，硬拒绝 `paired-ambiguous`，绝不遍历试签 |
| **删除/破坏 `paired-peers.json` 抹除吊销墓碑** | 文件被截断、写坏或版本损坏时若被当成空表，已吊销节点将回落在线取卡重新进入 | `PairedPeers` 损坏时返回 `unreadable`；C-min 遇到 `unreadable` 直接全局拒绝 `paired-store-unreadable`，绝不视为空表 |
| **自报伪造 `callerUrl` 别名** | 已配对对端或被控进程自报非配对地址（如内网/回环或他人域名） | `X-A2A-Caller-URL` 须精确命中该记录 `verifiedCallerUrls` 根 origin 白名单，否则拒 `paired-url-not-allowed` |
| **Sig2 换体攻击** | 截获已配对对端的 `Sig2` 头，在 5 分钟窗内替换为恶意 POST 请求体 | C-min 对所有带 body 请求强制要求 `Sig3` + 原始字节 `X-A2A-Body-Sha256`，拒绝降级到 `Sig2` |

### 4.3 越权中继（Unauthorized Relay）

本节明确 C-min 与 Slice 3b 中继（D）之间的安全合同（Slice 3b 实现必须逐条满足，否则评审阻断）：

1. **中继绝不是信任根**：Host R 只搬运字节，绝不代取、代签、缓存转述 Host A 的名片，也不得向 Host B 声明「我已替你验证过 Host A」。Host B 永远用本地 `paired-peers.json` 钉选的 Host A 公钥独立验证端到端 `Sig3`。
2. **受众锁定（防混淆代理与受众改写）**：Host A 的 `X-A2A-Caller-Aud` 必须写 Host B 的受众 origin；Host R 改写 `Aud`/路径/请求体任一字节都会直接导致 Host B 验签失败（`bad-sig` / `body-mismatch` / `wrong-audience`）。同时禁止把 Host R 的 origin 列入 Host B 的 `originClaimAudiences`，避免针对 R 的合法请求被重放给 B。
3. **中继授权最小粒度（「中继主机 × 端点对」逐条审批）**：
   - 中继转发默认关闭；
   - 由 Host R 的属主以独立蓝图逐条批准允许的端点对 `(sourceKeyFp ↔ targetKeyFp)`；
   - 未批准的端点对、或未授权调用方发往中继面的请求一律先按来源限速、再返回不透明 `404`（不泄露中继上登记了哪些端点对）。
4. **单跳约束（防环路与放大）**：强制 `maxHops = 1`（Host A → Host R → Host B），中继拒绝任何已携带中继标记的二次转发请求，彻底消除多跳环路与放大风险。
5. **明文边界与宿主所有权约束**：因为中继可见端到端明文载荷（C-min 保障完整性与身份真实性，不提供端到端加密），协议明确限定**中继主机仅限属主自有主机**；不得将不受信任的第三方节点配置为中继。端到端加密（E2EE）留作后续独立议题。

---

## 5. 密钥撤销、轮换与紧急回退方案

### 5.1 撤销（Revoke）与轮换（Rotation）

- **即时撤销**：本机浏览器属主调用 `POST /__dsh_a2a/pair { action: 'revoke', id }` 写入 `revokedAt` 墓碑并失效本地 `cardCache` 对应条目；C-min 立即对该记录返回 `paired-revoked`，零缓存宽限期。
- **显式轮换**：对端重装或主动轮换 Ed25519 密钥后，接收方不会自动接受新钥；需由本机浏览器属主先 `revoke`（或 `unpair`）旧记录，再走一次性邀请码 + 完整 64 位指纹核对完成重新配对（若原记录已 `revoke`，需显式传 `replaceRevoked: true`）。

### 5.2 紧急回退（Kill Switch & Rollback）

1. **一键回退**：在接收方将 `originClaimPinnedKeys` 设为 `false`（支持经 `writeHomeA2a` 热加载生效，无需重启；见拍板选项 O5）：
   - 秒级关闭 C-min 路径，所有入站请求立即退回现行 `verifyOriginClaim`（在线回取名片 + `#64` 既有规则）；
   - `paired-peers.json` 原位保留（含全部 `revokedAt` 墓碑与 `appliedNetwork` 回滚记录），零数据丢失、不影响 Slice 2 既有配对管理与面板；
2. **回退后的预期影响（fail-closed）**：
   - 直连互达的已配对宿主继续无中断走在线取卡验签；
   - 依赖 C-min 的不可直达 / 中继链路立即停止放行（不会偷偷降级为弱验签或免验签）。
3. **单对节点回退**：不关闭全局开关时，属主也可仅对某一对异常主机执行 `unpair`（若仅退回直连 `config.peers`）或 `revoke`（彻底拉黑该公钥，并可按 Slice 2d 选配 `rollbackNetwork: true` 一并回滚配对写入的网络配置）。

---

## 6. 待属主拍板选项（附推荐）

以下 6 项（`O1–O5` 属本 C-min 协议补充稿，`O6` 并入 `#838` 剩余两项策略尾项，便于一次合并报批）须在非作者安全评审 PASS 后提交属主逐项拍板：

| 编号 | 决策问题 | 可选方案 | 推荐与理由 |
|---|---|---|---|
| **O1** | C-min 对带 body 请求的信封版本门槛 | **A**：带 body 强制 `Sig3`（`X-A2A-Body-Sha256` + `X-A2A-Caller-Sig3`），无 body GET 要求 `Sig2`，一律拒收 v1，零降级。<br>**B**：允许带 body 兼容回落 `Sig2`。 | **推荐 A**。中继或链路上存在篡改风险时，`Sig2` 不覆盖请求体；`v0.8.x` 已原生发 `Sig3`，强制 `Sig3` 无额外协议成本且杜绝换体攻击。 |
| **O2** | 同 `team` 多宿主在 `paired-peers.json` 中的消歧规则 | **A**：引入可选定位头 `X-A2A-Caller-KeyFp`（仅用于精确查找，不替代验签）；若未带且 `(team, callerUrl)` 命中多条 `active` 记录则 fail-closed 返回 `paired-ambiguous`，**绝不遍历试签**。<br>**B**：禁止 `paired-peers.json` 出现同 `team` 多条 `active` 记录。 | **推荐 A**。默认 `team: 'dsh'` 在多台属主机器上很常见，方案 B 容易误挡合法配对；方案 A 兼顾多机与零试签风险。 |
| **O3** | `verifiedCallerUrls` 地址白名单粒度与维护方式 | **A**：严格限定为规范根 origin（`isRootOriginUrl`，上限 8 条），仅由配对确认写入，**严禁运行时自动追加（禁 TOFU）**；更换地址须属主显式确认更新。<br>**B**：中继模式下豁免 `callerUrl` 白名单、仅验 `publicKey`。 | **推荐 A**。保留 `callerUrl` 白名单可防止已配对对端伪造他人域名或内网地址污染展示与准入审计，同时支持配对时登记多个已确认地址。 |
| **O4** | C-min 开启时命中本地 `cardCache` 公钥冲突的处置 | **A**：硬拒绝 `paired-key-conflict` 并在 `net-doctor` 报高危告警，**绝不自动切钥、绝不放行**。<br>**B**：忽略 `cardCache`，仅看 `paired-peers.json`。 | **推荐 A**。忽略冲突会掩盖对端被重装或被劫持的关键异常；硬拒绝 + 告警符合 fail-closed 与非 TOFU 原则。 |
| **O5** | `originClaimPinnedKeys` 热开关与 Slice 3b 中继授权粒度 | **A**：`originClaimPinnedKeys` 默认 `false` 且支持 `writeHomeA2a` 热开关（秒级回退）；Slice 3b 中继维持「按中继主机 × 端点对逐条蓝图批准、默认关闭、仅限属主自有主机、`maxHops = 1`」。<br>**B**：`originClaimPinnedKeys` 仅重启生效，或中继按宿主全局放开。 | **推荐 A**。热开关确保生产异常时零重启秒级回退；端点对最小授权 + 单跳约束将中继横向移动与环路风险压到最低。 |
| **O6** | 并入审批的 `#838` 既有两项策略尾项（对应 `#838` 总表第 3 项） | **O6-a（`announce` 热切换）**：**A** 维持重启生效（当前 diff/账本已按键如实标明） / **B** 补实现 `announce` 热启停。<br>**O6-b（`network.set.originClaimAudiences` 整表移除版本）**：**A** `v0.8.x` 保留弃用提示、`v0.9.0` 移除 / **B** 立刻移除。 | **推荐 O6-a 选 A、O6-b 选 A**。`announce` 变更频率极低、现状文案已诚实无误导；`v0.9.0` 移除整表覆盖给存量脚本留足平滑迁移窗。 |

---

## 7. Slice 3a → 实现与 Slice 3b 的准入门禁

本补充稿**获非作者安全评审 PASS 且属主拍板 O1–O6 后**，后续代码实现（先 C-min 本地钉选验签，再 Slice 3b 中继）须满足以下必测安全矩阵：

1. **正向必测**：
   - `originClaimPinnedKeys: true` 时，已配对不可直达宿主（关闭其名片监听或阻断回拨）发来合法 `Sig3` POST 与 `Sig2` GET，本地钉选验签通过且在线 `fetchCard` 次数为 `0`；
   - `pairedPinVerifiedInbound` 递增且 `#64` 的 `WindowMeasure`（`legacy`/`unbound`/`boundMiss`）零增长；
   - 将 `originClaimPinnedKeys` 热翻回 `false` 后，不可直达链路立即停止放行，直连互达宿主无中断恢复在线取卡验签。
2. **负向 / 安全必测**：
   - 未配对宿主、损坏的 `paired-peers.json`（`unreadable`）、已 `revoke` 宿主（即便仍在 `config.peers`）、`callerUrl` 不在 `verifiedCallerUrls`、仅带 v1、带 body 缺 `Sig3`、篡改 body 字节、错误受众、超时 `ts`、同 `team` 歧义无 `KeyFp`、本地 `cardCache` 公钥冲突：上述情形**全部 fail-closed 拒绝，零降级放行，零自动写入 `paired-peers.json`**；
   - Slice 3b 中继上线前：对所有开放中继的副作用路由补齐 ≥ ±5 分钟幂等去重测试、未授权端点对不透明 `404` 测试、中继篡改 `Aud`/body 被拒测试、以及 `maxHops = 1` 防环路测试。
