# #1477 Slice 3a-2：协议裁定记录与实现准入门

- 状态：**已裁定**。O1–O6 由统筹于 2026-12-18（UTC）按属主授权裁定（[出处](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/1477#issuecomment-7856696953)），L1–L8 由 a2a 开发会话于 2026-12-19 选定，依据是属主当日把本仓的开发、评审、合入与发版整体移交给它（[出处](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/1477#issuecomment-7872545050)），均选推荐的 A；「裁定」列已回填。
- 基线 `next/0.8@c7c845e0a7553c5cc538b4be4e0fbd629d7bcac1`。
- 依据：[C-min 补充稿](../protocol/delivery-origin-auth-c-min.md) §6 的 O1–O6，以及 [#1478 协议评审稿](1477-pairing-relay-protocol.md)（已合入；node-a 安全复评 PASS，判词见 [PR #1478 评论](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1478#issuecomment-7854305928)）。
- 归属：O1–O5 与本稿新列的协议裁定项记录于 #1477；O6-a、O6-b 的结论沿 #838 原归属记录，本文只登记其出处。

## 1. 裁定的决策

### 1.1 C-min 补充稿 O1–O6

「决策问题」「可选方案」「推荐与理由」三列逐字引自补充稿 §6（含字段名与 fail-closed、绝不、严禁等限定语），未作压缩或改写；本表只新增「裁定」与「裁定后解锁」两列。原文见 [补充稿 §6](../protocol/delivery-origin-auth-c-min.md#6-待属主拍板选项附推荐)。O6 保留原文父行的归属说明，a、b 两项同行列出，与原文同构。

| 编号 | 决策问题 | 可选方案 | 推荐与理由 | 裁定 | 裁定后解锁 |
|---|---|---|---|---|---|
| **O1** | C-min 对带 body 请求的信封版本门槛 | **A**：带 body 强制 `Sig3`（`X-A2A-Body-Sha256` + `X-A2A-Caller-Sig3`），无 body GET 要求 `Sig2`，一律拒收 v1，零降级。<br>**B**：允许带 body 兼容回落 `Sig2`。 | **推荐 A**。中继或链路上存在篡改风险时，`Sig2` 不覆盖请求体；`v0.8.x` 已原生发 `Sig3`，强制 `Sig3` 无额外协议成本且杜绝换体攻击。 | A（12-18，[出处](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/1477#issuecomment-7856696953)） | 3b-1b |
| **O2** | 同 `team` 多宿主在 `paired-peers.json` 中的消歧规则 | **A**：引入可选定位头 `X-A2A-Caller-KeyFp`（仅用于精确查找，不替代验签）；若未带且 `(team, callerUrl)` 命中多条 `active` 记录则 fail-closed 返回 `paired-ambiguous`，**绝不遍历试签**。<br>**B**：禁止 `paired-peers.json` 出现同 `team` 多条 `active` 记录。 | **推荐 A**。默认 `team: 'dsh'` 在多台属主机器上很常见，方案 B 容易误挡合法配对；方案 A 兼顾多机与零试签风险。 | A（12-18，[出处](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/1477#issuecomment-7856696953)） | 3b-1a、3b-1b |
| **O3** | `verifiedCallerUrls` 地址白名单粒度与维护方式 | **A**：严格限定为规范根 origin（`isRootOriginUrl`，上限 8 条），仅由配对确认写入，**严禁运行时自动追加（禁 TOFU）**；更换地址须属主显式确认更新。<br>**B**：中继模式下豁免 `callerUrl` 白名单、仅验 `publicKey`。 | **推荐 A**。保留 `callerUrl` 白名单可防止已配对对端伪造他人域名或内网地址污染展示与准入审计，同时支持配对时登记多个已确认地址。 | A（12-18，[出处](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/1477#issuecomment-7856696953)） | 3b-1a |
| **O4** | C-min 开启时命中本地 `cardCache` 公钥冲突的处置 | **A**：硬拒绝 `paired-key-conflict` 并在 `net-doctor` 报高危告警，**绝不自动切钥、绝不放行**。<br>**B**：忽略 `cardCache`，仅看 `paired-peers.json`。 | **推荐 A**。忽略冲突会掩盖对端被重装或被劫持的关键异常；硬拒绝 + 告警符合 fail-closed 与非 TOFU 原则。 | A（12-18，[出处](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/1477#issuecomment-7856696953)） | 3b-1b |
| **O5** | `originClaimPinnedKeys` 热开关与 Slice 3b 中继授权粒度 | **A**：`originClaimPinnedKeys` 默认 `false` 且支持 `writeHomeA2a` 热开关（秒级回退）；Slice 3b 中继维持「按中继主机 × 端点对逐条蓝图批准、默认关闭、仅限属主自有主机、`maxHops = 1`」。<br>**B**：`originClaimPinnedKeys` 仅重启生效，或中继按宿主全局放开。 | **推荐 A**。热开关确保生产异常时零重启秒级回退；端点对最小授权 + 单跳约束将中继横向移动与环路风险压到最低。 | A（12-18，[出处](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/1477#issuecomment-7856696953)） | 3b-1b、3b-2 |
| **O6** | 并入审批的 `#838` 既有两项策略尾项（对应 `#838` 总表第 3 项） | **O6-a（`announce` 热切换）**：**A** 维持重启生效（当前 diff/账本已按键如实标明） / **B** 补实现 `announce` 热启停。<br>**O6-b（`network.set.originClaimAudiences` 整表移除版本）**：**A** `v0.8.x` 保留弃用提示、`v0.9.0` 移除 / **B** 立刻移除。 | **推荐 O6-a 选 A、O6-b 选 A**。`announce` 变更频率极低、现状文案已诚实无误导；`v0.9.0` 移除整表覆盖给存量脚本留足平滑迁移窗。 | O6-a A、O6-b A（12-18，[出处](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/1477#issuecomment-7856696953)） | 无代码阻塞；结论记回 #838 |

### 1.2 #1478 评审稿列出的线上细节

评审稿 §3、§4、§5 指明以下细节须在本轮形成结论后才能冻结为正式线上规范。它们不改变评审稿已定的安全性质，只决定其编码与承载方式。

| 编号 | 决策问题 | 评审稿已定的约束 | 须裁定的内容 | 裁定 | 解锁 |
|---|---|---|---|---|---|
| L1 | 中继证明的签名域与序列化 | 至少绑定最终受众 B、原始请求摘要、授权代次 | 域分隔标签、各字段编码与顺序、摘要算法标识 | A（12-19，[出处](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/1477#issuecomment-7872545050)） | 3b-3b |
| L2 | 授权代次的编码、期限与撤销传播 | 撤销和替换立即影响后续判定 | 代次单调性、有效期编码、撤销后接收方生效方式 | A（12-19，[出处](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/1477#issuecomment-7872545050)） | 3b-2、3b-3b |
| L3 | 跳数预算与单跳限制的组合 | 中继拒绝任何已带中继标记的二次转发 | 现有跳数字段与 `maxHops = 1` 的合成规则 | A（12-19，[出处](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/1477#issuecomment-7872545050)） | 3b-3b |
| L4 | 兼容旧宿主时的能力协商 | 缺版本能力的请求拒绝，业务执行未开始 | 协商字段位置与缺失时的拒绝码 | A（12-19，[出处](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/1477#issuecomment-7872545050)） | 3b-3b |
| L5 | 最终结果的承载入口 | 须为 B 本机钥签名工件，A 按钉选公钥独立验签；经 R 的同步应答只算本跳观察 | 采用独立签名回调还是回执信封扩展；签名规则、原任务与状态绑定 | A（12-19，[出处](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/1477#issuecomment-7872545050)） | 3b-3a |
| L6 | 重复与失效工件的处置 | 重放或幂等冲突按原请求关联对账 | 工件有效期、重复到达时的返回、失效后的状态 | A（12-19，[出处](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/1477#issuecomment-7872545050)） | 3b-3a |
| L7 | 旧版配对记录地址的适用性 | 以原确认事实证明适用，信息不足时显式复核，不用缓存或自报补造 | 旧记录进入 C-min 前的复核入口与可接受的确认依据 | A（12-19，[出处](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/1477#issuecomment-7872545050)） | 3b-1a |
| I1 | R 上 `GET /a2a/relay/offers`（#1477 3b-5 第 2 片）的去重 | 补充稿 §4.1 对只读 GET 路由的要求：无状态变更，要 `Sig2` 与受众绑定 | 去重键与存储 | 不设去重：只读、不改任何状态，是发给 R 本身的请求，重复的请求各得一份当时签的要约。调用方在钉选路径上验签，受众是 R 本身；按来源限速与中继转发面共用。依据 [3b-5 设计](1477-relay-first-contact.md)第 11 节（#1606） | 3b-5 第 2 片 |
| L8 | 回退瞬间的在途请求 | 回退后经中继请求一律拒绝，不降级为在线取卡；依赖 C-min 的链路立即停止放行（均已由复评确认） | 开关翻转前已通过钉选验签、尚未处理完的直连在途请求如何处置 | A（12-19，[出处](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/1477#issuecomment-7872545050)） | 3b-1b |

## 2. 评审稿留待澄清的两点

评审稿 §4 列了两点需要独立安全评审澄清。下表按 node-a 复评判词（7854305928）的原文区分「已确认的约束」与「复评未单独裁定、仍待属主结论」的部分，供实现直接引用。

| 事项 | 评审稿推荐 | 复评结论 | 实现约束 |
|---|---|---|---|
| 记录不可读或已吊销时旧模式兼容回退是否产生新的业务授权 | 回退后直连行为符合既有明确授权；经中继请求一律拒绝 | 已确认（复评第 3 条）：回退时经中继的请求一律拒绝，不降级为在线取卡验签。回退瞬间在途直连请求的处置复评未涉及 | 3b-1b 的回退测试须覆盖中继拒绝与直连延续；在途处置见 L8 |
| 旧版配对记录地址能否作为 C-min 已确认地址 | 以原确认事实证明适用性，不足时显式复核 | 复评判词未对这一点单独给出结论，转入 L7 | 3b-1a 须在 L7 裁定后再确定旧记录路径 |

## 3. 未配对流量的两种语境

补充稿 §3.2 与 #1477 终点第 3 项对「未配对」的表述不同，实现前须按语境区分，不能合并成一个判断。

| 语境 | 出处 | 要求 | 落实切片 |
|---|---|---|---|
| 普通直连准入：未配对来源的直连请求 | 补充稿 §3.2 第一行、#1478 §4 | 沿用现行在线取卡与 #64 窗口，零放松 | 既有行为，3b-1b 只做回归 |
| 要求 C-min 的路径：开关开启后命中无效或缺失记录 | #1477 终点第 3 项、补充稿 §7 第 2 点 | 一律 fail-closed，零降级、零自动写入 | 3b-1b 的拒绝矩阵 |

两者的边界是：未配对流量走直连时保持现行路径；一旦请求被要求以钉选模式验证（已配对命中、或经中继进入），记录缺失、不可读、吊销、歧义、冲突均拒绝。本边界的正反例由 3b-1b 分别成测试，不以其中一类通过代替另一类。

## 4. 各代码切片的准入门

下表把裁定项映射到切片。一个切片只有在其全部前置裁定有属主明文结论后才能开始运行代码；测试与接口骨架可以先行，但不得合入主干。

| 切片 | 前置裁定 | 开始运行代码前还须具备 |
|---|---|---|
| 3b-1a 本地配对信任记录 | O2、O3、L7 | 旧记录兼容矩阵、确认写入来源清单 |
| 3b-1b 本地验签与热开关 | O1、O2、O4、O5、L8、3b-1a 合入 | 正向、负向与回退测试矩阵，独立计数定义 |
| 3b-2 中继授权管理 | O5、L2、3b-1b 合入 | 授权记录结构、本机批准与撤销入口 |
| 3b-3a 返回与结算契约 | L5、L6、3b-1b 合入 | 签名工件规范、冻结向量、与回执状态机的关联规则 |
| 3b-3b 受限单跳传输 | L1、L3、L4、3b-2 与 3b-3a 合入 | 本跳证明规范、冻结向量、单跳与篡改测试 |
| 3b-4 路由幂等补齐 | 3b-1b 合入；另需每个待开放路由各自的幂等去重裁定（尚未编号，见下） | 每个开放面独立的时间窗、并发、容量与恢复证据 |
| 3b-5 首接、home 与双侧体检 | 3b-3b 合入、所需 3b-4 门禁 | 首接控制报文审查结论、独立指纹核对留痕格式 |
| 3b-6 现场验收 | 前序切片合入 | 现场单独授权、获准的自有三宿主 |

3b-4 所需的路由级裁定目前没有对应的 O 或 L 编号：补充稿 §4.1 只规定了各路由须达到的去重窗口下限，具体键与存储方式由 3b-4 在开放每个路由前单独提出并登记。该登记落在本文 §1.2 的新增行，不在本片预先编号。`/a2a/direct` 已有 24 小时幂等保护，不在此列。

## 5. 签署方式

属主按编号逐项回复选项字母（例如「O1 A、O2 A……」）；L1–L8 若需补充约束，在选项外写明即可。收到后由本切片的后续提交把「裁定」列改为具体选项、填上裁定出处的评论链接，并把状态改为「已裁定」。未列明选项的 L 项在签署前不得由实现者代为选定；2026-12-19 起本仓开发整体移交 a2a 开发会话，L1–L8 由它依此选定（见状态行）。

O6-a、O6-b 的结论按评审稿 §8 的归属记回 #838，本文只补出处链接，不复制结论正文。

**当前状态说明**：O1–O6 的裁定（统筹，[#1477 裁定评论](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/1477#issuecomment-7856696953)）与 L1–L8 的选定（a2a 开发会话，[#1477 选定评论](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/1477#issuecomment-7872545050)）已回填到 §1.1、§1.2 的「裁定」列，均为 A；各片按 §4 的准入门推进。
