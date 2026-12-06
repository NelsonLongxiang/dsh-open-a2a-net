# 设计补记：A2A 跨主机建联（`#838`）已覆盖盘点、剩余缺口与分片建议

- **关联议题**：`#838`（相关：`#57`、`#808`、`#856`、`#909`）
- **状态**：Draft 设计文档（**仅文档，不改源码、测试、配置或架构图**）
- **源码核对基线**：`origin/next/0.8@ade3e1b964019970b573d51aca7e51b17f09ee48`（2026-12-04；下文行号与文件引用均按此基线）
- **状态刷新**：`origin/next/0.8@24828bdf8d636a959e5b4a01364e1e6d0468fc8e`（2026-12-05）。仅更新第 1 节状态表：`#1053`、`#1054` 已合入。第 2 节缺口在该基线上用 grep 复核仍成立（蓝图 diff 与账本仍写“重启后生效”；`superagent_net_doctor` 仍未入 `TEAM_TOOLS`；无 `network.audience.add/remove`、无 `targetHost` / `wrong-host`、无成对蓝图）；行号未重锚，结论、分片与待属主确认项不变。
- **定位**：承接 `#838` 第三版非作者复评 PASS 与 2026-11-25 属主选定，先明确扣除已合入与在途 PR 已覆盖的部分，**只梳理剩余部分**在「热加载、体检、成对蓝图、接收方自动准入、中继」五条线上的现状、缺口与建议分片。

---

## 1. 已覆盖基线（不重复展开）

| 关联单 / PR | 状态 | 已覆盖范围 | 与本文剩余范围的边界 |
|---|---|---|---|
| `#995`（`ae3ffa1b`） | **MERGED**（已含于 `master` 与 `next/0.8`，自 `v0.8.5` 起发布：`v0.8.5`/`v0.8.6`/`v0.8.7`） | `#838` 第一批 **H + A**：`peers`、`originClaimUrl`、`originClaimAudiences`、`originClaimByPeer` 经 `writeHomeA2a` → `onHomeA2aWritten` 原子热加载生效（`src/live-net-config.ts`、`src/index.ts:292-295, 3400-3415`），删 peer 清 `cardCache`/`signedDiscoveryPeers`；`teamScope` 即时生效；控制面 `GET /__dsh_a2a/net-doctor`、双侧 `POST /a2a/link-check`（四门顺序不出站、统一 404）与组队顾问只读工具 `superagent_net_doctor`（`src/faces/net-doctor.ts`、`src/net-doctor.ts`、`src/superagent/host/builder-tools.ts:190`）。 | 自 `v0.8.5` 起发布（`master` `0.8.7` 已含）；`v0.8.5` 之前的旧版节点尚无热加载；`announce` 仍按重启生效；蓝图 diff/账本仍写“重启后生效”；`superagent_net_doctor` 未入 `TEAM_TOOLS`。 |
| `#1053`（Refs `#57`） | **MERGED**（纯文档，2026-12-04 合入 `next/0.8`，`5540fab0`） | `#57` 跨主机直投三方案比较（`docs/design/57-direct-delivery-options.md`）：确认沿用方案 A（本 home 宿主一跳转发，`src/direct-forward.ts`），C（zone 解析）复用为地址发现输入，B（多主机户口）非前置条件。 | `#57` 方案 A 仍前提收发宿主可达，**不是** `#838` 的 D 中继；`#57` 的 C（zone 解析）**不是** `#838` 的 C-min（配对钉公钥）。 |
| `#1054`（Closes `#856`） | **MERGED**（2026-12-04 合入 `next/0.8`，`10d1abf4`） | 组队顾问蓝图在 superagent 团队画布单条增删外部 CLI 请求方：`canvas.requester.add` / `canvas.requester.remove`（仅 superagent 团队画布、仅远端 `CLI_HANDLE_RE`、禁整表替换、复用 `linkCanvasRequester` home 钉选、owner-local `confirm`、diff 展示主机标识/跨画布登记/变更前后列表及「bot 名单与规则不变」；移除取消该画布登记，待不再存在其他有效画布链接后入站准入与结算重检即停止放行，以最终合入版本为准）。 | 覆盖的是**接收方单机手工/顾问单条登记**；跨主机配对自动带入已验签 `callerUrl` 作为 `home` 与普通画布成对落盘仍属 `#838` G / P4。 |

---

## 2. 剩余五条线的现状与缺口（基于 `ade3e1b9`）

### 2.1 热加载（H）

- **现状（`ade3e1b9`）**：
  - `peers`、`originClaimUrl`、`originClaimAudiences`、`originClaimByPeer` 通过 `createLiveNetConfig` 的 getter 属性与 `onHomeA2aWritten` 回调原子替换快照（`src/index.ts:292-295, 3400-3415`），删 peer 时同步调用 `forgetPeerEntries` 失效名片与签名发现缓存；`teamScope` 即时生效；`docs/guides/network-operations.md:117-121` 已写明该行为。
  - `announce` 控制发现通告启停，仍按「重启后生效」。
- **剩余缺口**：
  1. **蓝图 diff 与账本结果文案与实际热加载行为矛盾**：`src/superagent/host/builder-tools.ts:130-133` 对 `network.set`、`network.peer.add/remove`、`network.originClaimByPeer.set` 仍全部输出「重启后生效」，`src/superagent/host/builder-tools.ts:202` 工具描述仍写 `take effect on restart`，`src/superagent/host/staffing.ts:647` 仍对全部网络 op 统一返回 `takesEffect: 'after a restart'`。这会误导属主与组队顾问在已热加载的场景下重复重启宿主。
  2. **`announce` 热切换缺口**：若要完整达成 `#838 §3 H` 的 6 键热加载，需要让发现通告器响应 `onHomeA2aWritten` 启停；若属主接受 `announce` 保持重启生效，也必须在 diff 与账本中按键精确区分（`announce` 标“重启后生效”，其余 5 键标“热加载立即生效”）。
  3. **防解构捕获旧快照的静态回归检查缺失**：`liveNet.config` 依赖属性 getter；一旦后续代码写出 `const { peers } = config` 并在长生命周期闭包中复用，就会静默绕过热加载。需补一条单测/静态检查守住读点约束。
  4. **跨版本能力探测缺失**：`v0.8.5` 之前的旧版节点尚无热加载；后续成对蓝图向对端下发网络变更时，需依据**对端版本号或显式能力位**（而非 git 分支）判断是否提示“对端版本较旧，需重启生效”。

### 2.2 体检（A）

- **现状（`ade3e1b9`）**：
  - 本机有效配置/来源层/冲突检查、离线规则检查、未验证 `claimRejectsRecent` 提示、控制面 `GET /__dsh_a2a/net-doctor`、双侧 `POST /a2a/link-check` 与组队顾问工具 `superagent_net_doctor` 均已合入（`#995`）。
  - `tests/unit/net-doctor.spec.ts` 已具备前两类本机诊断单测：loopback 绑定且 `originClaimUrl` 为空（`claim-url-loopback`，`#814`）以及受众未命中归属本机（`boundMisses` → `audience-miss`、`about: 'this-host'`）。
- **剩余缺口**：
  1. **外层角色边界漏列 `superagent_net_doctor`**：`src/superagent/host/role-tools.ts:132` 已将其加入 `BUILDER_TOOLS`，但 `role-tools.ts:137` 的 `TEAM_TOOLS` 漏列该名，导致两处外层可见面一并放行：（1）`memberBoundary()` 对成员/观察者放行；（2）`RoleTools.sync` 对无角色的**非团队普通会话**走 `hideTeamTools`（`role-tools.ts:345`，仅隐藏 `TEAM_TOOLS`），因此普通会话同样可见它。两处实际调用均靠 `builder-tools.ts:196` 内层 `isBuilder` 拒绝（`not-builder`）。补入 `TEAM_TOOLS` 可同时收走这两处外层泄漏（与 `#909` / `#1058` 保持一致）。
  2. **结构化修复建议与剩余故障端到端回归未补齐**：当前 `net-doctor` 返回问题诊断，但未输出「本机可执行建议蓝图片段（只读建议，仍走属主确认）」；该建议片段**仅可由本机已验证的 findings（`about: 'this-host'`）派生**，必须严格保留 `src/net-doctor.ts:6-9` 既有约束——**绝不从未经验证的 `claimRejectsRecent` 为任一方起草配置变更**。回归测试方面，`tests/unit/net-doctor.spec.ts` 已有 `claim-url-loopback` 与本机 `boundMisses` 两条单测，真正剩余的是第三类（跨主机误用蓝图，依赖 Slice 1 的 `targetHost`）以及「体检 → 建议蓝图 → 修法」端到端断言。
  3. **无独立 CLI 只读入口**：运维排障目前只能经控制面 HTTP 或 builder 会话调用，缺少只读 `a2a-net doctor` 命令（可选增强，不放宽控制面鉴权）。

### 2.3 列表只增删与目标主机核对（E）及成对蓝图（G）

- **现状（`ade3e1b9`）**：
  - `peers` 已有 `network.peer.add/remove`，`originClaimByPeer` 已有单键 `network.originClaimByPeer.set`；`#1054` 在 `blueprintDiff` 中已为 `canvas.requester.add/remove` 展示主机标识。
  - 但 `network.set` 中的 `originClaimAudiences` 仍是整表替换（`src/superagent/host/staffing.ts:62, 249, 262`）；蓝图信封和 `StaffingExecutor` 没有全局 `targetHost` 校验；**跨主机成对蓝图 G 尚未实现**。
- **剩余缺口**：
  1. **缺切片 E（本机列表收紧与主机防错投）**：
     - 缺 `network.audience.add { url }` 与 `network.audience.remove { url }`（读当前有效受众 → 内存增删 → 整值回写 `writeHomeA2a` 并触发热加载，单条撤销）；同时需要明确 `network.set.originClaimAudiences` 的兼容退出计划（弃用提示 → 下版移除），消除整表覆盖冲掉本机已有受众的风险。
     - 缺蓝图级 `targetHost`（宿主公钥指纹或 `<zone>@<fp8>`）强制核对：diff 首行统一展示目标主机，`StaffingExecutor.check()` 与 `run()` 校验不符直接返回 `wrong-host`，从机制上防止把 Host B 的蓝图在 Host A 会话中误批执行。
  2. **缺切片 G（跨主机成对蓝图，仅限可互达主机，不依赖 C-min）**：
     - **数据结构与签名**：成对蓝图 `{ pairId, hosts: [A, B], ops: { A: [...], B: [...] }, expires }`，由发起宿主节点密钥签名；覆盖双端 `peers`、`originClaimByPeer`、受众增删及接收方画布链接与 `home`。
     - **首次接触协议**：同 fleet `apiKey` 且互达时直发签名配对请求；否则由 B 生成一次性邀请码（含 B 公钥指纹、候选地址、15 分钟过期、原子消费随机数，**不含任何密钥**），A 回取 B 名片须公钥精确匹配指纹，随机数并发消费只成功一次。
     - **接收端待处理卡保护**：全局待处理配对卡 ≤20、单来源地址 ≤3、满额拒新不挤旧、24h 自动丢弃、按来源限速；待处理阶段零配置写入。
     - **双端确认与写入分离**：两端各自按 `targetHost` 仅渲染本机半边 diff，并同时展示对端公钥指纹供属主核对；**默认两端属主各在本机会话亲自同意一次**（“一次同意覆盖两台”越过本机在场底线，不作默认）；网络键走 `writeHomeA2a` 热加载，画布链接/CLI home 走 `canvasStore`；支持单边拒绝/过期后对已执行侧按蓝图账本一键回滚（恢复原 home 须传 `{ replaceHome: true }`）；完成后双方互跑 `link-check` 验收。

### 2.4 接收方自动准入（P4）

- **现状（`ade3e1b9`）**：
  - 跨主机 superagent 团队已有 `superagent-intake`（基于已建联 peer 根卡 + M12 发送方审批卡）；root/child 团队已有 `linkRootRequester`；`#1054`（`#856`）补上了 superagent 团队画布外部 CLI 请求方的单条增删 `canvas.requester.add/remove`。
  - 但普通跨主机建联（含普通画布远端成员与外部 CLI 请求方）的 `home` 仍需人工或组队顾问推算并显式传入，尚无基于已验签配对观测的自动填充。
- **剩余缺口**：
  1. **随 G 的已验签观测自动记准入与 `home`（不改信任锚）**：接收方执行成对蓝图本机半边时，远程成员或外部请求方的 `home` 直接取自**本次配对已验签请求的 `callerUrl`**（接收方实际回取名片并验签通过的地址），不再由人推算；仅在属主同意后写入本次配对的单一会话/CLI，严禁采信调用方自报的其他别名。
  2. **已验签缺画布记录时的蓝图起草衔接**：当接收方本机观测到“已验签通过但缺少画布准入记录”（严禁使用未验证的 `claimRejectsRecent`）时，可向接收方组队顾问提供只读事实，由其起草 `canvas.requester.add`（团队画布）或 `canvas.member.add`（普通画布）蓝图，仍须属主确认后落盘。
  3. **经中继场景的接收方 `home` 与准入**：接收方无法直连调用方 `callerUrl` 回取名片，强依赖第三批 **C-min（配对钉公钥）**，不得在协议裁定前绕开回取验签。

### 2.5 中继（D）与前置配对钉公钥（C-min）

- **现状（`ade3e1b9`）**：
  - `#57` / `#1053` 的方案 A（`src/direct-forward.ts`）是“本 home 宿主一跳转发”，要求收发宿主之间在网络层可达（或依赖手工 portproxy / 反向代理）。
  - `originClaimByPeer` 仅解决可达 URL 别名映射，不提供第三台宿主参与转发的 A2A 层中继；`src/origin-claim.ts:33` 已固定签名时间窗 `ORIGIN_CLAIM_SKEW_MS = 5 * 60_000`，`/a2a/direct` 已有 24h `IdempotencyStore`（`-32003`）。
- **剩余缺口（全部归第三批，依赖属主协议裁定）**：
  1. **前置协议补充稿（C-min：配对时钉公钥）**：需先另出 `delivery-origin-auth` 补充稿送属主裁定——配对完成后接收方持久化 `{ peer zone → publicKey, verifiedCallerUrls[] }`；默认关闭；钥匙与名片冲突直接拒绝（**禁 TOFU**，**禁“任一通过即可”双轨放宽**）；`callerUrl` 须在已核对地址集内。
  2. **A2A 层中继（D）**：依赖 C-min（**不采用**“中继代取名片”，避免中继成为新的信任根）。中继授权为独立蓝图，由中继宿主属主按「中继主机 × 端点对」逐条批准，默认关闭，仅限属主自有主机；发送方签名中的受众必须写**最终接收方**，中继不得改写受众，也不得被加入任何受众表。
  3. **非 `/a2a/direct` 中继路径的幂等去重盘点**：`/a2a/direct` 已有 24h 幂等账本，不重复造轮子；开工前须逐条盘点经中继且当前无幂等保护的路径（回执、报告、回调等），补齐窗口不短于 `ORIGIN_CLAIM_SKEW_MS`（±5 分钟）的去重记录。
  4. **经中继首次接触、中继 `home` 与端到端加密**：经中继的首次配对与 P4 中继 `home` 随 D 同批交付；中继节点可见明文（因此严格限定属主自有主机），端到端加密列为后续独立议题。

---

## 3. 建议分片路线（按风险与依赖排序）

| 分片 | 范围 | 前置依赖 | 验收要点 |
|---|---|---|---|
| **Slice 1（推荐最小下一片）：E + H/A 尾项** | `network.audience.add/remove`、`network.set` 受众整表退出路径；蓝图 `targetHost` 强校验（`wrong-host`）与 diff 首行展示；按实际键区分热加载与重启文案（`builder-tools.ts`、`staffing.ts`）；`superagent_net_doctor` 补入 `TEAM_TOOLS`；防 `config` 解构直读检查；基于本机已验证 findings 的只读建议蓝图片段（严禁采信 `claimRejectsRecent`）与跨主机误用蓝图 / 体检→修法端到端回归。 | 无（纯本机收紧，不改协议与信任锚） | 目标主机不符直接拒；增删受众不冲掉其余项且回滚干净；热加载键不再误报“重启后生效”；非 builder 角色与非团队普通会话外层均不可见 `superagent_net_doctor`。 |
| **Slice 2：G 成对蓝图 + P4 观测自动准入** | 签名成对蓝图对象、15 分钟一次性邀请码（原子消费 + 公钥指纹校验）、B 侧待处理卡上限（20/3/24h）与限速、双端各自本机确认、接收方取已验签 `callerUrl` 自动写画布链接与 `home`、单边撤回（含 `replaceHome: true`）与收尾双向 `link-check`。 | Slice 1（依赖 `targetHost` 与增删 op） + `#1054`（已合入，可复用团队画布 requester 写口）；仅限可互达主机，**不依赖 C-min**。 | 互达两主机（Host A ↔ Host B）端到端建联零重启、零手工算 `home`；指纹不一致/邀请码重放/超上限均拒绝且零配置写入；单边拒绝可一键回滚。 |
| **Slice 3a：C-min 协议补充稿（纯设计/裁定）** | `delivery-origin-auth` 补充稿：配对钉公钥与地址白名单的数据模型、威胁分析、默认关与非 TOFU 规则、撤销与轮换策略。 | Slice 2（或并行起草，但必须先获属主裁定才可开工 3b） | 非作者安全评审 PASS + 属主明文拍板，未裁定前零代码改动。 |
| **Slice 3b：D 中继 + 经中继首次接触与中继 `home`** | 端点对中继授权蓝图、最终受众校验、非 `/a2a/direct` 路径幂等去重、经中继配对与中继 `home`。 | Slice 2 + Slice 3a 属主裁定通过 | 经属主自有中继宿主（Host R）打通不可直连的 Host A ↔ Host B，零操作系统 portproxy、零重启；未授权端点对与篡改受众一律拒绝。 |

---

## 4. 待属主确认项（不阻断 Slice 1）

1. **Slice 1 范围**：是否接受 `announce` 保持“重启后生效”（仅在 diff 与账本中按键如实标注），还是要求在 Slice 1 一并实现 `announce` 热启停？
2. **Slice 2 同意粒度**：继续坚持默认「每台主机属主各在本机会话同意一次」（推荐，守住本机在场底线）。
3. **Slice 3a 排期**：在 Slice 2 交付后还是并行启动 `C-min`（配对钉公钥）协议补充稿送审；中继授权粒度维持「按中继主机 × 端点对逐条授权」（推荐）。
