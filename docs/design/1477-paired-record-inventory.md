# #1477 Slice 3b-1a：旧记录兼容矩阵与确认写入来源清单

- 状态：**裁定输入，不是裁定结果**。本文只陈述现行代码事实及其对 L7 的含义；L7 的选法由属主明文裁定（见 [1477-decision-gates.md](1477-decision-gates.md) §5）。本文不代选。
- 基线 `next/0.8@39b02a5baab1b4d28a8867e1fb4bfbdc1e522cab`。
- 用途：[1477-decision-gates.md](1477-decision-gates.md) §4 规定 3b-1a「开始运行代码前还须具备：旧记录兼容矩阵、确认写入来源清单」。本文即这两份材料。
- 不含运行代码，不改 `PairedPeer`、不改任何路由或配置。
- 骨架 [PR #1485](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1485) 已把 L7 的五个待定问题命名为 L7-a 至 L7-e；本文 §4 逐项给出回答它们所需的事实。

## 1. 结论先行

1. **基线记录不保存任何确认依据。** `PairedPeer` 的字段是 `id`、`name`、`baseUrl`、`team`、`publicKey`、`fingerprint`、`audiences`、`pairedAt`、`revokedAt`，外加可选的 `appliedNetwork`。没有确认者、没有确认时刻（`pairedAt` 是写入时刻，不是属主核对的时刻）、没有依据来源。
2. **「旧记录」只有一种格式。** `PAIRED_PEERS_VERSION` 自首次提交起一直是 1，从未发生版本迁移。所谓旧记录就是「没有复核字段的 v1 记录」，不含更早的格式。
3. **记录内各字段的确认强度并不相同。** `publicKey` 由已验签的蓝图或邀请指纹约束；`baseUrl` 与 `audiences` 来自对端自报或属主转交的邀请，只有 URL 合法性校验。L7 问的是「地址」而非公钥，与这一差异一致。
4. **`add()` 只有一个调用点，且在属主门之内。** 因此「确认写入来源」在基线上是单一入口、三个 action，不存在旁路写入。
5. **两个硬约束（实测，见 §5）：**
   - 给记录加**必填**字段，会让现存 `paired-peers.json` 整本读成 `unreadable`，主机同时失去配对管理与撤销能力。新字段必须可选。
   - 现存记录的地址**不保证是规范根 origin**。O3 A 的「只记规范根 origin」不是现存数据的性质，旧记录即使复核通过，也不能原样当作符合 O3 的白名单。

## 2. 记录格式与字段来源

`src/paired-peers.ts` 的 `PairedPeer`（[基线源码](https://github.com/NelsonLongxiang/dsh-open-a2a-net/blob/39b02a5baab1b4d28a8867e1fb4bfbdc1e522cab/src/paired-peers.ts#L67-L82)）。文件位于 `<dsh-home>/a2a/paired-peers.json`，`{ version: 1, peers: [...] }`，mode 0600，临时文件加 rename 替换。

| 字段 | 必填 | 写入来源 | 确认强度 |
|---|---|---|---|
| `id` | 是 | `pairId`，发起方生成 | 无需确认，标识符 |
| `name` | 是 | 对端名片，经 `cleanText` | 展示用 |
| `team` | 是 | 对端名片，经 `cleanText` | 展示与分组用 |
| `publicKey` | 是 | 见 §3 | **强**：来自已验签蓝图，或经邀请指纹核对的名片 |
| `fingerprint` | 是 | 由 `publicKey` 派生的 **8 位十六进制**展示值，读取时重新核对 | 派生值，不独立携带信息；不是完整指纹 |
| `baseUrl` | 是 | 见 §3 | **弱**：只有 URL 合法性校验 |
| `audiences` | 是，0–8 条 | 见 §3 | **弱**：同上 |
| `pairedAt` | 是 | 写入时刻 | 不是确认时刻 |
| `revokedAt` | 是，可为 `null` | 撤销时刻 | — |
| `appliedNetwork` | 否 | 本次配对造成的网络配置增量 | 由 #838 S2d 引入，仅用于回滚 |

## 3. 确认写入来源清单

写入路径唯一：`PairedPeers.add()` 在 `src/` 下只有一个调用点，位于 `commitHalfAndPair`（[`src/faces/pair.ts` L522](https://github.com/NelsonLongxiang/dsh-open-a2a-net/blob/39b02a5baab1b4d28a8867e1fb4bfbdc1e522cab/src/faces/pair.ts#L522)）。到达它的入口是 `POST /__dsh_a2a/pair`，该路由整体由 `requireBrowserOwnerOnly` 把关（[L463–L476](https://github.com/NelsonLongxiang/dsh-open-a2a-net/blob/39b02a5baab1b4d28a8867e1fb4bfbdc1e522cab/src/faces/pair.ts#L463-L476)）：要求已登录的浏览器属主，明确拒绝 owner-delegate 令牌、API 凭据与未登录请求。

| 编号 | 入口 action | 谁确认 | 确认了什么 | `baseUrl` 来源 | `audiences` 来源 | `publicKey` 来源 |
|---|---|---|---|---|---|---|
| W1 | `invite` | 本机属主 | 生成一次性邀请，列出本机已确认地址 | 不写记录 | 不写记录 | 不写记录 |
| W2 | `propose` | **发起方**本机属主 | 把对端的邀请粘入并选定 `targetUrl` | `targetUrl`，须为邀请所列地址之一（属主转交的**对端自报**） | `[targetUrl]` | 在线名片，须与邀请指纹一致，否则 `key-mismatch` |
| W3 | `accept` | **接收方**本机属主 | 接受一个待处理的 `pairId` | `proposal.fromUrl`（**对端自报**） | `proposal.peerAudiences`（**对端自报**） | 已验签蓝图中的对端公钥 |

对清单的说明：

- **W1 不写配对记录**，列出的是本机自己的地址（`ownCardUrl` 与配置的 `originClaimUrl`），刻意不含全局 `originClaimAudiences`。
- **W2 与 W3 是同一配对在两端的两次独立写入**，各自由该端的属主确认。一端确认不代替另一端。
- **后端没有记录属主在确认时看到了什么。** W3 中属主提交的是 `pairId`；是否向属主展示过完整指纹供其核对，取决于前端，后端不可知、也不留痕。L7 方案 A 要求的「核对完整 SHA-256 指纹」在基线上没有可核对的记录。
- **`PendingPairs` 是内存对象**（[`src/faces/pair.ts` L448](https://github.com/NelsonLongxiang/dsh-open-a2a-net/blob/39b02a5baab1b4d28a8867e1fb4bfbdc1e522cab/src/faces/pair.ts#L448)），进程重启即失。未接受的提案不会变成旧记录，旧记录只有已落盘的行。
- **`revoke` 与 `unpair` 不新增确认**，只改变或移除已有行；`unpair` 对墓碑拒绝。

## 4. 旧记录兼容矩阵

### 4.0 两个容易混淆的「指纹」

基线里有两个都叫指纹的量，L7 方案 A 所说的「完整 SHA-256 指纹」指第二个：

| 量 | 定义 | 长度 | 出现在哪里 |
|---|---|---|---|
| `canvasOwnerFingerprint` | SHA-256(公钥 base64 字符串) 的前缀 | 8 个十六进制字符（32 位） | 存在记录行的 `fingerprint` 字段，源码注释写明「for display」 |
| `hostKeyFingerprint` | SHA-256(公钥 DER 字节) | 64 个十六进制字符（256 位） | 邀请 `PairInvite.fingerprint`；`inviteMatchesKey` 用它核对名片 |

由此有两个事实与 L7-c（可接受的确认依据）直接相关：

1. **邀请里携带的本来就是完整指纹。** `invite` action 生成邀请时写入 `hostKeyFingerprint(publicKey)`；`propose` 时属主出示的也是完整指纹，不符即 `key-mismatch`。也就是说 W2 路径上，属主手中**已经**持有一份可用于线下核对的完整指纹。
2. **完整指纹没有存进配对记录。** 记录里只有 8 位展示值，而 32 位不足以抵抗蓄意碰撞，不能当作已核对的凭据。旧记录因此无法事后判断「属主当时核对过的是不是这一把钥匙」。

### 4.1 现存记录的形态

由于格式从未迁移，现存认证记录按字段取值划分只有下表几种。每一行在钉选路径上如何处置是 L7 的裁定内容，本表只列出「它是什么」与「它能否自证」。

| 形态 | 定义 | 能否自证地址经属主核对 | 说明 |
|---|---|---|---|
| R1 | 活记录，`baseUrl` 与 `audiences` 均为规范根 origin | **不能** | 地址形态合规，但记录里没有确认者与依据 |
| R2 | 活记录，`baseUrl` 或 `audiences` 含路径 | **不能** | 今日写入路径接受这种地址，故可能存在；即使复核，也不满足 O3 A 的根 origin 要求 |
| R3 | 活记录，`audiences` 为空数组 | **不能** | `validInput` 允许空数组 |
| R4 | 活记录，同一 `team` 下有多条 | **不能** | O2 A 的 `paired-ambiguous` 情形；与 L7 正交 |
| R5 | 活记录，带 `appliedNetwork` | **不能** | S2d 之后写入；该字段只服务回滚，不含确认信息 |
| R6 | 墓碑（`revokedAt` 非 `null`） | 不适用 | 已撤销。`lookup` 对同地址优先返回墓碑，钉选路径必须拒绝 |
| R7 | 被 `unpair` 移除的记录 | 不适用 | 不再存在于文件中，视同从未配对 |
| R8 | 整本不可读（解析失败、版本不符、任一行不合规） | 不适用 | `list()` 返回 `undefined`，一切读取失败即拒 |

### 4.2 各形态与 L7 待定问题的对应

骨架 #1485 把 L7 拆成五个待定问题。下表给出回答每个问题时可用的事实，不给答案。

| 待定问题（#1485 命名） | 相关形态 | 已核实的事实 |
|---|---|---|
| L7-a 旧记录能否服务钉选路径 | R1–R5 | 全部缺确认者与依据来源。公钥有强来源，地址没有。 |
| L7-b 复核入口与调用者 | — | 现有属主门 `requireBrowserOwnerOnly` 已拒绝 delegate 与 API 凭据，可直接复用。 |
| L7-c 可接受的独立确认来源 | — | 基线没有「独立渠道」的任何记录或校验，这是全新概念，需裁定。可供参考的是 §4.0：W2 路径的邀请已含完整指纹，但记录只存 8 位展示值。 |
| L7-d 复核留痕内容 | — | 基线无先例。约束是：新字段必须可选，否则触发 §5 的 F2 后果。 |
| L7-e 未复核记录的配对管理 | R1–R5 | 复核与否不应改变 `list`/`revoke`/`unpair` 的行为；这些路径目前不读任何复核字段。 |

### 4.3 与 O2、O3 的交点

- **O3 A（只记规范根 origin，最多 8 条，只在配对确认时写入）**：`PAIRED_AUDIENCES_MAX` 已是 8，上限一致。但 `validInput` 只要求 `blueprintHttpUrl`，不要求 `isRootOriginUrl`；`isRootOriginUrl` 在基线中只用于请求验签路径，从未用于配对记录的写入校验。R2 因此真实存在。
- **O2 A（`X-A2A-Caller-KeyFp` 定位，命中多条报 `paired-ambiguous`）**：`lookup()` 目前只按 `baseUrl` 同源匹配并返回第一条活记录，没有按指纹定位的能力。R4 需要新的查找方式，与 L7 的复核状态相互独立：一条记录可以既已复核又歧义。

## 5. 实测依据

以下事实用真实模块验证，不靠阅读推断。探针在任务临时目录内运行，不在本仓库树中；它直接导入基线的 `src/paired-peers.ts`，未修改该文件。

| 编号 | 事实 | 结果 |
|---|---|---|
| F1 | 今日写入器的输出可被今日读取器读回 | 通过 |
| F2b | 今日读取器容忍行上的**额外**字段 | 通过 |
| F2c | 任一行缺失读取器要求的字段，整本读成 `unreadable` | 通过 |
| F2d | 后果：不可读的账不再把墓碑报为 `revoked` | 通过 |
| F3 | 可选复核字段（部分行有、部分行无）保持账本可读 | 通过 |
| F3b | 之后的真实写入会**保留**它不认识的可选字段 | 通过 |
| F4 | 带路径的地址今日即可写入 `baseUrl` 与 `audiences` | 通过 |
| F5 | `lookup` 只报状态；行的字段中没有确认、复核或依据类字段 | 通过 |
| F6 | 空 `audiences` 数组被 `add()` 接受并读回（形态 R3） | 通过 |
| F7 | 同一 `team` 下两条活记录被接受（形态 R4） | 通过 |
| F8 | `lookup` 按「同源且同挂载路径」匹配：换一个路径即视为不同地址（形态 R2 的后果） | 通过 |

11 项，11 通过。

F2c 与 F2d 合起来是本文最重要的一条：**「给记录加一个必填的复核字段」不是一次无害的格式升级，而是让所有现存主机同时失去配对管理与撤销能力的操作。** L7 方案 A 中「新增字段全部可选」的写法必须保留。

F3b 说明可选字段是安全的另一面：`save()` 重新序列化它读到的整行，未触及的行上的未知可选字段原样保留。因此「新配对写入复核字段、旧记录保持无字段」可以在同一本账里共存，无需迁移。

## 6. 本文未覆盖

- **前端在属主确认时展示了什么。** 只核实了后端不记录，未核实界面。
- **实际部署中各形态的分布。** 未读取任何主机的真实 `paired-peers.json`；R2、R3、R4 是否真实存在，只有「写入路径允许」这一事实为据。
- **复核流程的具体设计。** 复核入口的请求体、留痕格式、是否支持批量，均属 3b-1a 实现，待 L7 裁定后进行。
- **L7 的选法。** 本文不推荐 A 或 B。

## 7. 变更历史

| 提交 | 内容 |
|---|---|
| 本提交 | 初版：确认写入来源清单（W1–W3）、旧记录形态（R1–R8）、与 L7-a 至 L7-e 的对应、实测事实 F1–F5 |
