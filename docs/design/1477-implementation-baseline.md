# #1477 Slice 3a-1：现行能力基线与裁定材料

- 基线 `next/0.8@c7c845e0a7553c5cc538b4be4e0fbd629d7bcac1`（#1478 合并提交，含协议评审稿；经 GitHub API 与本地 `git rev-parse` 核对）。
- 实施切片及依赖见 [#1477 切片表](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/1477#issuecomment-7854742128)。
- 协议依据为 [C-min 补充稿](../protocol/delivery-origin-auth-c-min.md) 及已合入的 [#1478 评审稿](1477-pairing-relay-protocol.md)（合并提交 `c7c845e0`）。本片提供现行基线、待裁定项和后续切片的可复核验收入口。

## 1. 协议门禁状态

| 材料或决策 | 已有记录 | 当前状态 |
|---|---|---|
| #1392 C-min 补充稿 | 文档事实和一致性复核 PASS，合入 `ed0fd210` | 该判词明确保留 C-min 专项安全审查及属主裁定 |
| #1478 第三批协议评审稿 | node-a 对 `a17f1fbec3b398790931decd5c9c3c3e7cacdd55` 的安全复评 PASS；已合入 `c7c845e0`（2026-12-18T22:09:01Z） | 已合入 next/0.8，合入内容与复审 PASS 的 `a17f1fbe` 一致 |
| O1–O5 | 补充稿 §6 推荐方案 | 待属主逐项裁定 |
| O6-a、O6-b | #838 既有网络策略尾项 | 待属主裁定，结论沿 #838 原归属记录 |
| 线上中继承载与返回结果契约 | #1478 §3、§6、§8 | 待逐片裁定及冻结验收要求 |

判词出处：[#1392 文档判词](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1392#issuecomment-7715375043)、[#1478 安全复评](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1478#issuecomment-7854305928)、[#838 收口与归属](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/838#issuecomment-7849215368)。

## 2. 现行基线的复用和回归验收

下面按已审协议稿 §7 的衔接关系列出现行测试文件。各文件须在本片受检提交的完整项目门禁中运行，实际执行结果记入该提交的 PR。后续切片保留这些回归，不把现行能力的检查结果当作新协议通过证据。

| 能力 | 已有测试入口 | 后续切片须保持的性质 |
|---|---|---|
| 配对持久记录 | [paired-peers.spec.ts](../../tests/unit/paired-peers.spec.ts) | 旧记录读取、不可读记录的安全处置、明确确认与撤销、持久化失败处理 |
| 配对生命周期 | [pair-lifecycle.spec.ts](../../tests/unit/pair-lifecycle.spec.ts)、[pair-cross-host.spec.ts](../../tests/mesh/pair-cross-host.spec.ts) | 双侧已有授权、回滚保护独立配置、拒绝后状态不变、双向体检 |
| 现行请求签验 | [origin-claim.spec.ts](../../tests/unit/origin-claim.spec.ts)、[origin-claim-body-v3.spec.ts](../../tests/mesh/origin-claim-body-v3.spec.ts)、[origin-claim-audience.spec.ts](../../tests/mesh/origin-claim-audience.spec.ts) | 现有版本、受众及正文完整性契约 |
| #64 观测窗口 | [origin-claim-meter.spec.ts](../../tests/unit/origin-claim-meter.spec.ts)、[origin-claim-window.spec.ts](../../tests/mesh/origin-claim-window.spec.ts) | 原有窗口与计数含义、重启后的记录保持 |
| 热加载及体检 | [net-hot-reload-doctor.spec.ts](../../tests/mesh/net-hot-reload-doctor.spec.ts) | 热配置有效性、缓存失效、只读体检边界 |
| 直投及回执 | [gh57-direct-delivery-acceptance.spec.ts](../../tests/mesh/gh57-direct-delivery-acceptance.spec.ts)、[receipt-settlement-verdict.spec.ts](../../tests/mesh/receipt-settlement-verdict.spec.ts) | 原任务与结算关联、状态守恒、直连验收 |

## 3. 属主裁定材料

以下以补充稿 §6 为权威入口。各选项的现有推荐均保留，签字状态以属主实际裁定为准。

| 决策 | 原稿推荐 | 首先影响的实现片 | 裁定记录 |
|---|---|---|---|
| O1 签名版本门槛 | A | 3b-1b | 待裁定 |
| O2 同 team 消歧 | A | 3b-1a、3b-1b | 待裁定 |
| O3 已确认地址维护 | A | 3b-1a | 待裁定 |
| O4 本地记录与缓存冲突 | A | 3b-1b | 待裁定 |
| O5 热开关及中继授权 | A | 3b-1b、3b-2 | 待裁定 |
| O6-a announce 变更 | A | #838 策略尾项 | 待裁定 |
| O6-b 整表受众移除版本 | A | #838 策略尾项 | 待裁定 |

兼容语义需在 3a-2 明确。补充稿 §3.2 给未配对的正常直连保留现行验证路径，#1477 终点第 3 项则要求 C-min 负例中的未配对来源拒绝。推荐明确区分正常直连准入与要求 C-min 的路径，沿用已审安全边界，并将双方结论绑定相应的独立测试。

中继的最终结果、首接身份核对、授权与失效的可验收语义沿 #1478 安全评审结论。正式报文、状态机及版本兼容规则由相应切片在进入运行实现前完成裁定。新增路径的实施依赖已有的授权、回执和重复保护门禁。

## 4. 本片交付与后继验收

本片的独立工程验收为完整 `pnpm verify` 及引用检查，受检对象由 PR 中的 head、tree、基线和实际退出码标识。后续每个代码切片各自执行完整验证、独立复评及对应的专项验收。新增能力的运行结果与现场三宿主验证均待各片交付。

3a-2 的可执行下一步是统筹将 §3 中的待裁定项与独立安全评审记录提交属主，完成后登记对应的裁定出处，并据此启动 3b-1a。现场验收继续使用 #1477 明定的自有宿主和单独授权。
