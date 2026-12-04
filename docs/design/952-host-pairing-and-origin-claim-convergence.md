# 设计：跨节点收敛为「配对一次 + 出站审批卡」——剩余切片设计（#952）

> **状态：设计草案（只文档，不含运行代码）。**
> 承接 [#952](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/952)，基于 `origin/next/0.8@d83def14` 核对已合能力后，**只补剩余未合部分**：
> 1. 宿主对宿主配对与**取代逐台 `peers` 配置的分阶段迁移步骤**；
> 2. **已配对宿主免 OriginClaim（免每请求在线取卡往返）的精确条件与安全边界**；
> 3. **与 [#64](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/64)（`originClaimWindow` 与 `originClaimUnboundWindow` 关窗）的关系**；
> 4. 出站审批卡默认审批人澄清与分片验收门禁。
>
> 本文不修改任何运行代码、默认开关或架构锚点；设计评审通过不等于实现通过，后续实现仍按分片单独送非作者评审与完整门禁。

---

## 1. 现状核查（基 `origin/next/0.8@d83def14`）：已合 vs 剩余

| 能力 | 当前主干现状（`origin/next/0.8@d83def14`） | 处置 |
|---|---|---|
| 终端设备码配对（`#933`） | 已合：`POST /__dsh_a2a/owner-delegates/pair`（`src/faces/superagent.ts:665`）+ `pair-approve` / `pair-deny`（`src/faces/superagent.ts:648-655`），用于属主向终端签发委托凭据 | **复用同一手势**，本文仅设计向「宿主对宿主互钉公钥」的扩展 |
| 出站审批卡附带文件（`#952` P3） | 已合：PR #992（`3781b13a`，`src/superagent/host/outbound.ts:33`），附件随卡暂存、批准后授权目标宿主并按 sha256 核验 | **不再重复设计** |
| 出站窄恢复链 | 已合：`outbound-narrow-prepare` / `outbound-narrow-reconcile` / `outbound-narrow-send`（`src/faces/superagent.ts:164-173`、`src/superagent/host/outbound.ts:285`） | **保持不变** |
| 网络配置热生效（`#808` / `#838`） | 已合：`NETWORK_KEYS`（`peers` / `originClaimUrl` / `originClaimAudiences` / `originClaimByPeer`，`src/owner-settings.ts:27`）经 `onHomeA2aWritten` 热重载并调用 `forgetPeerEntries` 清缓存（`src/index.ts:3401-3416`、`src/live-net-config.ts`） | 仍依赖逐台写 `peers` + bilateral 互列；本文给出**由配对记录取代的迁移步骤**（§2） |
| OriginClaim 过渡窗（`#64`） | `originClaimWindow` 默认已翻转为 `false`（PR #725，`src/config.ts:409`）；`WindowMeasure` 已持久化按 UTC 天 `legacy`/`unbound`/`boundMiss`（PR #727，`src/index.ts:3356`、`src/faces/admin.ts:546`）；`originClaimUnboundWindow` 仍默认 `true`（`src/config.ts:415`） | 本文厘清**已配对免在线取卡**与 `#64` 两扇窗口的正交关系（§3–§4） |
| **宿主对宿主配对（`#952` P1）** | **未实现**：尚无 `paired-peers.json` 持久化、宿主对宿主配对确认与撤销/解除分离语义 | **本文设计（§2）** |
| **已配对免 OriginClaim 取卡（`#952` P4）** | **未实现**：`verifyOriginClaim` 仍对每次入站以 `freshCard: true` 联网取回 `/.well-known/agent-card.json`（`src/index.ts:3418-3455`、`src/origin-claim.ts:202-330`，取卡与派生在 `src/origin-claim.ts:286-327`） | **本文设计（§3–§4）** |
| **出站卡默认审批人口径（`#952` P2 补齐）** | **需收口口径**：浏览器属主始终可批出站卡；当团队未配 `approvers` 时，试图调用 `a2a_decision_decide` 批出站卡的本队观察者或成员会话会被拒并返回 `not-approver`（`src/superagent/host/index.ts:2494-2506`） | **本文明确边界（§5），不默认向观察者扩权** |

---

## 2. 宿主对宿主配对（P1）与取代逐台 `peers` 配置的迁移步骤

### 2.1 配对记录模型与「撤销即断开」

在 `<dsh-home>/a2a/` 下新增独立状态文件 `paired-peers.json`（mode `0600`，单写者，原子临时文件 + `rename` 落盘，与 `owner-delegates.json` 同级安全模型）：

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
      "fingerprint": "<8hex-canvas-owner-fingerprint>",
      "audiences": ["https://peer.example.invalid"],
      "pairedAt": "2026-12-04T00:00:00.000Z",
      "revokedAt": null
    }
  ]
}
```

- **配对手势（扩展 `#933`）**：
  1. 属主在宿主 A 发起宿主配对（指向宿主 B 的 URL），A 拉取 B 的已签名名片，提取 `{ team, publicKey, fingerprint }` 并向 B 发起带短码与一次性挑战的配对请求；
  2. 属主在 A 与 B 两端**核对同一短码与双方公钥指纹**后确认（浏览器属主确认，沿用 `#933` 委托不自签高权原则）；
  3. 确认成功后，A 与 B 同时原子写入对方记录到各自 `paired-peers.json`，无需任何一方手改 `cordis.patch.yml`。
- **与 `PeerStore` / 画布 / 解除与吊销的语义分离**：
  - **有效种子并集**：`PeerStore` 启动与变更时，有效种子 = `活跃配对记录（revokedAt === null）的 baseUrl` ∪ `兼容期手写 config.peers`（吊销墓碑条目排除在外）；已配对条目天然等价于双向 bilateral seed，且名片发现与画布添加远端成员直接以配对中钉住的 `publicKey` / `fingerprint` 作为来源依据，不再逐个成员重复做二次来源往返。
  - **明确区分「解除配对（`unpair`）」与「吊销配对（`revoke`）」两种动作**：
    1. **解除配对（`unpair` / 删除配对记录）**：用于迁移回滚或取消配对托管。从 `paired-peers.json` 中**删除该条目**并调用 `forgetPeerEntries` 清缓存；此后该对端回到「未配对」状态——若 `config.peers` 中仍保留该对端，则平滑回落到既有 `config.peers` + 在线 OriginClaim 流程；若 `config.peers` 已移除，则不再互通。
    2. **吊销配对（`revoke` / 写入 `revokedAt = now` 墓碑）**：用于密钥疑似泄露或属主主动断链的安全阻断动作。保留墓碑条目并清缓存，**立即 fail-closed 拒绝（`paired-revoked`），即便 `config.peers` 中仍列有该对端也绝不回落放行**；只有属主重新执行一次完整配对确认（生成新条目/清除墓碑）后才能恢复。
  - **禁止静默覆盖公钥**：若对端后续更换了节点密钥（`publicKey` 变化），既有配对记录**不得**静默更新公钥，必须由属主显式吊销或解除后重新配对。

### 2.2 取代逐台 `peers` 配置的四阶段迁移步骤

目标是在**不中断现有跨节点通信、不要求全网同时停机**的前提下，把现网手工/蓝图写入 `cordis.patch.yml` 的 `peers` 与 bilateral 互列平滑收敛到 `paired-peers.json`。

> **切片前置依赖**：Stage 1 中「日志不再对该对端产生 OriginClaim 在线取卡」以 **P4（已配对本地直验免取卡）已合入** 为前提。若 P1 先于 P4 落地，Stage 1 仅先验收「两端处于 `paired (active)`、画布/名册/路由优先命中配对记录」，待 P4 落地后再验收「在线 `fetchCard` 归零」并进入 Stage 2。

| 阶段 | 动作 | 验收判据 | 回滚方式 |
|---|---|---|---|
| **Stage 0：盘点与兼容保底** | 保持既有 `config.peers` 与 `originClaimByPeer` 语义不变；经控制面 state / `user` 工具导出各主机当前生效的跨节点互联对清单 | 每条现网互联边均列出两端 `baseUrl`、`team` 与当前公钥指纹 | 只读盘点，无变更 |
| **Stage 1：逐对配对（双轨并存）** | 对每对互联主机执行一次宿主对宿主配对，两端各自落盘 `paired-peers.json`；此时旧 `config.peers` 暂不删除 | 两端状态面均显示该对端处于 `paired (active)`，且画布/名册/路由均优先命中配对记录；**在 P4 落地后**，日志不再对该对端产生 `OriginClaim` 在线取卡 | **执行 `unpair`（删除配对记录，非 `revoke` 墓碑）**，立即平滑回落到既有 `config.peers` |
| **Stage 2：逐台清理冗余 `peers`** | 对已通过 Stage 1（含 P4 在线取卡归零）校验的对端，通过受管 `owner-settings` 热写接口（`src/owner-settings.ts`）从 `cordis.patch.yml` 的 `peers`（及仅为其服务的 `originClaimByPeer` 覆盖项）中移除该 URL，禁止手工编辑 profile 层 | 移除后跨节点消息、审批卡、附件与回执继续通过；`claimRejectsRecent` 零新增 `untrusted-origin` / `no-card` | 通过受管 `owner-settings` 重新加回该 URL（立即热生效）；若需临时切回在线取卡，再配合 `unpair` |
| **Stage 3：兼容期收口与退役判定** | 手写 `peers` 退化为「未配对只读发现 / 临时兼容」；记录明确退役前提（全网常驻互联对均已入 `paired-peers.json`、连续观测窗口内无依赖手写 `peers` 的跨节点业务流量） | 文档、预设与运维手册统一为「配对一次 + 出站审批卡」单一主路径；旧 `peers` 配置标注兼容期与退役条件 | 退役前仍可按 Stage 2 回退；退役后一律通过重新配对恢复 |

---

## 3. 已配对宿主免 OriginClaim 在线取卡的条件（P4）

### 3.1 边界澄清：退掉「每条消息的在线取卡往返」，绝不退「本地密码学验签」

在现行 `origin/next/0.8@d83def14` 中，`verifyOriginClaim`（`src/index.ts:3418-3455`、`src/origin-claim.ts:202-330`，取卡与派生在 `src/origin-claim.ts:286-327`）每收到入站请求都会以 `freshCard: true` 联网请求调用方的 `/.well-known/agent-card.json`（并在满足 `#312` 条件时追加 `?discovery=1` 二次请求，`src/index.ts:3443-3455`）。一旦回源超时、DNS 抖动或中间代理延迟，即便双方早已互信，直投也会返回 `untrusted-origin`。

`#952` 中「对已配对宿主退掉 OriginClaim」的精确契约是：
- **免除的是**：每条入站请求的**在线 HTTP 取卡往返**（`fetchCard` / `?discovery=1`）以及每对节点反复折腾的 bilateral 反向名片核验；
- **严格保留的是**：每条入站请求的**本地密码学验签（`x-a2a-caller-sig2` / `x-a2a-caller-sig3`）、±5 分钟时间窗防重放、受众绑定与精确正文哈希绑定**。

### 3.2 允许走「本地钉住公钥直验（零网络往返）」的七项充要条件

入站请求进入校验时，**必须同时满足以下全部 7 项条件**，才允许跳过在线 `fetchCard`、直接用本地钉住公钥完成验证；任一条件不满足即 fail-closed：

| # | 条件 | 不满足时的处置（fail-closed） |
|---|---|---|
| 1 | **活跃宿主配对命中**：入站声明的 `x-a2a-caller-url`（规范化后精确匹配 origin + mount path，同 `sameHostUrl`）命中本机 `paired-peers.json` 中 `revokedAt === null` 的条目 | 若命中吊销墓碑（`revokedAt !== null`）：直接拒绝并记 `paired-revoked`（**即使 `config.peers` 仍有该 URL 也不回落放行**）；若未命中（从未配对或已执行 `unpair` 删除记录）：走既有未配对 `verifyOriginClaim` 完整流程 |
| 2 | **携带完整绑定信封（v2 / v3）**：参照现行协议头定义（`src/origin-claim.ts:226-234`），无请求体路由必须完整携带 v2 绑定头集合 **`x-a2a-caller`、`x-a2a-caller-url`、`x-a2a-caller-ts`、`x-a2a-caller-aud`、`x-a2a-caller-sig2`**；带请求体路由必须额外携带 v3 正文绑定头 **`x-a2a-caller-sig3` 与 `x-a2a-body-sha256`**（且 `x-a2a-body-sha256` 须与实际 `rawBody` 的 SHA-256 精确一致） | **禁止**无信封或仅 v1（`x-a2a-caller-sig` 无受众绑定）走配对捷径；按缺失/畸形信封或 `body-mismatch`（`src/origin-claim.ts:50`）拒绝，不因已配对而放宽 |
| 3 | **时间窗合法**：`x-a2a-caller-ts` 位于本机当前时间 ±5 分钟内（复用 `ORIGIN_CLAIM_SKEW_MS`） | 立即拒绝（`bad-ts`），不发起网络请求 |
| 4 | **受众绑定匹配本机**：`x-a2a-caller-aud` 与信封签名所绑定的目标受众命中本机 `ownCardUrl` 或 `originClaimAudiences` | 立即拒绝并复用既有 `OriginClaimRefusal` 拒绝码 **`wrong-audience`**（`src/origin-claim.ts:50,244`），防止跨主机重放（confused deputy）且避免 `claimRejectsRecent` 出现同名异码 |
| 5 | **本地钉住公钥验签通过**：使用 `paired-peers.json` 中该条目钉住的 `publicKey` 本地验证 `x-a2a-caller-sig2`（及 `x-a2a-caller-sig3`）通过，且 `x-a2a-caller === paired.team` | 立即拒绝（`paired-bad-sig` / `paired-team-mismatch`），写入 `claimRejectsRecent`；**绝不**在线拉取新名片自动换钥 |
| 6 | **身份域隔离**：仅适用于宿主对宿主配对条目；远端 CLI 身份仍走 `cliDeposit` 公钥验签链 | 不混用两套信任表，CLI 身份不得冒充宿主配对条目 |
| 7 | **接收方准入不放松**：本地直验通过仅证明「发来此请求的是已配对宿主及其声明团队」 | 后续画布成员校验、`bots.a2a`、接单规则与回执账本归属仍逐条执行 |

### 3.3 密钥轮换、解除与吊销处理

- **密钥轮换**：若已配对对端重建了 `node-key.pem`，本端本地验签必然报 `paired-bad-sig` 并拒绝。恢复路径只有属主重新执行一次配对确认（显式更新钉住公钥），杜绝 TOFU 静默换钥风险。
- **单边吊销（`revoke`）**：A 吊销与 B 的配对（写 `revokedAt` 墓碑）后，A 对 B 的入站立刻返回 `paired-revoked`（且不回落到 `config.peers`），A 也不再向 B 发起已配对出站；B 随后对 A 的入站因被 A 拒而立即暴露失配，无隐蔽半开窗口。
- **单边解除（`unpair`）**：仅用于迁移期回退到 `config.peers`；删除记录并清缓存后，若 `config.peers` 仍有该 URL 则恢复走在线 OriginClaim 校验。

---

## 4. 与 `#64`（OriginClaim 过渡窗关窗）的关系

### 4.1 现状区分：`#64` 涉及两扇不同的过渡窗

依据 `origin/next/0.8@d83def14` 源码，`#64` 对应的两扇窗口处于不同状态：

| 配置键 | 默认值（`src/config.ts`） | 放行范围 | 当前状态 |
|---|---|---|---|
| `originClaimWindow` | `false`（`src/config.ts:409`） | 无 OriginClaim 信封的旧版入站（计入 `legacyInbound`） | **已默认关闭**（PR #725）；`WindowMeasure`（PR #727）持久记录日计数 |
| `originClaimUnboundWindow` | `true`（`src/config.ts:415`） | 仅有 v1 无受众绑定信封的入站（计入 `unboundInbound` / `boundMissInbound`） | **仍在开放过渡期**，以 `origin-claim-window.json` 作为关窗排水表（`src/faces/admin.ts:546-548`） |

### 4.2 `#952` 与 `#64` 的四条关系规则（正交、互补、互不放松）

1. **`#952` 不依赖也不重开 `#64` 的任何过渡窗**：
   - 按 §3.2 条件 2，已配对宿主走本地直验时**必须**携带完整的 v2/v3 受众绑定与正文绑定信封。
   - 无论 `originClaimWindow` 为 `false` 还是未来 `originClaimUnboundWindow` 也翻转为 `false`，已配对宿主的本地直验链路均保持全通、零退化。
2. **`#952` 加速 `#64` 剩余关窗（`originClaimUnboundWindow: true → false`）**：
   - 过去 `boundMiss`（对端按不在本机受众表里的地址拨号）常由多台手工 `peers` / `originClaimUrl` 写不一致导致。
   - 配对记录在双方精确固化 `baseUrl` 与 `audiences` 后，已配对对端发出的受众绑定信封命中率天然趋近 100%，加速全网 `unbound` / `boundMiss` 连续 7 天归零。
3. **独立计量，绝不污染 `#64` 的 7 天关窗判定**：
   - 本地配对直验通过的请求**不计入** `legacyInbound`、`unboundInbound` 或 `boundMissInbound`。
   - 状态面（`/__dsh_a2a/state`）新增独立观测计数：`pairedVerifiedInbound`（本地配对直验通过次数）与 `pairedCardFetchAvoided`（省去的在线 `fetchCard` 次数），使 `#64` 的 `WindowMeasure` 始终纯粹反映未配对/旧版来源的真实残留。
4. **两套门禁各自独立收口，互不阻断**：
   - `#64` 关掉 `originClaimUnboundWindow` 只需满足其自身的「舰队连续 7 天 `unbound` 增量为 0 + 外部示例带绑定信封」条件，无需等待 `#952` 全部退役手写 `peers`；
   - `#952` 落地 P1/P2/P4 后，未配对来源仍完整服从 `#64` 关窗后的严格受众绑定 OriginClaim 验签，绝不因引入配对而在未配对面上开后门。

---

## 5. 出站审批卡默认审批人（P2 补齐）与验收矩阵

### 5.1 默认审批人口径澄清（不向观察者默认扩权）

- **现状**：跨宿主出站审批卡（及 PR #992 已合的附件随卡能力）已就位，**浏览器属主始终可以批卡（不存在系统级死锁）**；当前报 `not-approver` 的精确调用方是：**团队未配置 `approvers` 时，试图调用 `a2a_decision_decide` 批出站卡的本队观察者或成员会话**（`src/superagent/host/index.ts:2494-2506`）。
- **目标口径**：
  - 当团队未显式配置 `approvers` 时，跨宿主出站审批卡的默认审批人明确为**浏览器属主及已授权的属主委托（`user scope`）**，卡片直接落入属主待决列表；**绝不默认向观察者或普通成员授予出站审批权**（观察者/成员调用仍需被显式列入 `approvers` 否则返回 `not-approver`）；
  - 团队已配置 `approvers` 时原有策略不变（被指名审批人可按现行边界批卡，属主始终保有审批权）；
  - 批准、拒绝、过期均按既有回执契约写回原票，接收方准入规则零放宽。

### 5.2 分片实现验收矩阵（供后续 P1 / P2 / P4 实现 PR 逐条对照）

| 切片 | 必测正向用例 | 必测反向 / 安全用例 |
|---|---|---|
| **P1 节点配对** | 两未配对节点经一次设备码手势互钉公钥后，不碰 `cordis.patch.yml` 即可互发消息、添加画布远端句柄、接通名册；支持 `user` 列表、`unpair` 与 `revoke` | 代理/委托试图自批宿主配对被拒；`revoke` 后立即清缓存并双边互拒（即便 `config.peers` 仍有该 URL 亦返回 `paired-revoked`）；对端换钥后绝不静默更新公钥 |
| **P2 默认审批人** | 未配 `approvers` 时出站卡（含附件）落属主及授权属主委托，属主一批即发，拒绝写回原票 | 未列入 `approvers` 的观察者、普通成员或超范围委托批出站卡仍被拒（`not-approver`）；接收方准入规则不变 |
| **P4 免取卡与 `#64` 协同** | 已配对宿主发带完整 v2/v3 绑定信封（`x-a2a-caller` / `-url` / `-ts` / `-aud` / `-sig2` + 带体 `-sig3` / `x-a2a-body-sha256`）请求，本地验签通过且在线 `fetchCard` 调用次数为 `0`；`pairedVerifiedInbound` 递增且 `WindowMeasure` 不受污染 | 已配对但无信封 / 仅 v1 无受众绑定 / `bad-ts` / `wrong-audience` / `body-mismatch` / `paired-bad-sig` / `paired-revoked` 均 fail-closed 拒绝；未配对来源（含 `unpair` 后）继续受 `#64` 完整 OriginClaim 与关窗约束 |
| **迁移验证** | 完成 P4 + Stage 1 配对后按 Stage 2 移除 `cordis.patch.yml` 中对应 `peers`，跨节点收发与附件无中断；Stage 1 执行 `unpair` 可回落 `config.peers` | 移除 `peers` 且 `revoke` 配对后请求被拒（证明无隐式缓存放行） |
