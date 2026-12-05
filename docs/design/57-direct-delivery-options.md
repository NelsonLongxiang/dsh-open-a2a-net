# 设计比较：跨主机直投三方案（#57）

状态：**比较记录**。属主 2026-11-03 已在 [#57](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/57#issuecomment-6599312267) 选定方案 A（宿主转发），A 的代码已合入；本文不是再开一次三选一，而是把 A / B / C 的比较和证据落进仓库，说明为什么沿 A、B 与 C 各自缺什么、还有哪些验收没有收齐。协议本身见 [cross-host-forward.md](cross-host-forward.md)（v2 及 §7 更新），本文不改它。

**证据分级**：[源码] 读自 `next/0.8@7ae3e75a`（链接固定到该提交）；[记录] 公开 issue/PR 原文；[推断] 本文的判断，不是已验证的事实。本次只读源码与公开记录，没有运行 CLI、mesh、验证器或任何真实投递，不对现网签 PASS。

## 1. 问题

**立题时的历史（#57 开题时点）**：`/a2a/direct` 当时只投本机的队。2026-10-25 实测，从 .156 发给 .157 上 `dsh/c1e25ac2` 得到 `No live DSH session node accepts team`（[记录] #57 正文）。#41 / #43 解决了画布侧的跨主机准入，直接投递这条通路没有。完成标准：落户在 .156 的 CLI 身份 `route <.157 上的队> --sync` 拿到回复、回执进信箱；mesh 有跨主机直投用例；团队验证器 C1（跨宿主任务）连续 24 小时 ≥ 1。

## 2. 三个方案

- **A 宿主转发**：目标队不在本机时，由 CLI 的 home 宿主按目录解析出目标所在主机，**保留原 CLI 句柄作为调用方**，由 home 宿主用自己的 OriginClaim **为目标主机另签**（绑定受众为目标）后转投一跳；CLI 原来的信封留在 home，不往下传（[协议 §2.2](cross-host-forward.md#22-怎么投h--h2)）。回执按原任务回程。
- **B 多主机户口**：CLI 在多台主机上分别 publish，由调用方自己选主机。
- **C 按 zone 解析、客户端直连**：`zone/id8` 自带主机信息，只解析不转发，客户端直连目标主机。

## 3. 比较

| 维度 | A 宿主转发 | B 多主机户口 | C 解析后直连 |
|---|---|---|---|
| 谁承担路由 | home 宿主（运营者已配置的节点） | 调用方：每次自己选主机 | 调用方客户端：自己解析、自己连 |
| 对网络的要求 | home 能到目标宿主；CLI 只连自己的 home | CLI 能到它登记过的每台主机 | **客户端**能到每台目标宿主（NAT、防火墙后不可行，[记录] #57 开发席 2026-10-27 意见以一台只有 .156 端口代理可达的 VM 为例） |
| 身份与准入 | 目标侧判**原调用方（CLI 句柄）**，签名方是 home 宿主：运营者链接过该句柄、签名方等于链接时钉住的 home、句柄在 home 上在线（[协议 §2.3](cross-host-forward.md#23-h2-的准入判原始调用方约束-a)），转发不扩散信任 | 每个户口是独立身份，链接、续期、信箱归属各做一遍；同一句柄被零台或两台以上已链接主机列出时，缺唯一证据，**不自动钉 home**；没有有效 pin、或签名方不是所钉 home 的转发被拒，运营者可在本机控制路由显式选择其中一台作 pin（[协议 §2.3](cross-host-forward.md#23-h2-的准入判原始调用方约束-a)；[源码] cli-home.ts）。这是现行单 pin 下的处置，不是多 home 户口或信箱协议 | 解析只给地址；受众签名、登记、接收授权都没有，需另立契约（[推断]） |
| 回执 | 原 task 台账 + CLI 信箱；转发行出生时冻结对端 key 与接收成员；按原任务及已记录归属核对，同步等待结束不等于完成（[协议 §2.4](cross-host-forward.md#24-回执与台账)） | 回执回到哪个户口的信箱要另定规则（[推断]，现行代码没有多 home 归属协议） | 回程同样要客户端可达或另有中转，未设计 |
| 主要失败模式 | 目标不在目录里、home 不可达目标、CLI 户口过期（4 小时）、入站已有 Guard | 句柄多 home 歧义、某个户口过期而另一个没过期 | 解析失败、深度/环、公钥不符（均失败关闭），之后仍要连得上 |
| 现状 | **已交付**（见 §5） | 单次选 home 的入口与单 home 登记原语已有；没有多 home 归属协议 | 解析器已有，且**已被 A 用作发现组件** |

### 3.1 A：现状的几个硬门槛

[源码] [`direct-forward.ts#L143-L160`](https://github.com/NelsonLongxiang/dsh-open-a2a-net/blob/7ae3e75a109f592be7279326fb0b4ef38c587b72/src/direct-forward.ts#L143-L160)：转发只在 `forwardDirect` 开、主机非 `isolated`、入站没有 Guard、调用方是本 home 上绑定了签名的 CLI、CLI 户口在线、**普通新投递**的目标在 home 的发送作用域内时才会发生（原任务已准入的有界回执另走既有回执规则，见[协议 §2.4](cross-host-forward.md#24-回执与台账)，不是通用的发送授权）；任一不满足都返回 `not forwarded: …` 并写明原因。[`direct-forward.ts#L165`](https://github.com/NelsonLongxiang/dsh-open-a2a-net/blob/7ae3e75a109f592be7279326fb0b4ef38c587b72/src/direct-forward.ts#L165) 转发时把 Guard 的跳数预算减一，[`recursion-guard.ts#L17`](https://github.com/NelsonLongxiang/dsh-open-a2a-net/blob/7ae3e75a109f592be7279326fb0b4ef38c587b72/src/recursion-guard.ts#L17) 的默认预算是 4；入站带 Guard 不再转发（L145），所以是**一跳**，不会 H→H2→H3。`forwardDirect` 默认 `true`（[`config.ts#L306`](https://github.com/NelsonLongxiang/dsh-open-a2a-net/blob/7ae3e75a109f592be7279326fb0b4ef38c587b72/src/config.ts#L306)，属主 2026-11-04 裁定，显式 `false` 回滚）。

候选主机来自 `directoryPeerCandidates`（[`index.ts#L5307`](https://github.com/NelsonLongxiang/dsh-open-a2a-net/blob/7ae3e75a109f592be7279326fb0b4ef38c587b72/src/index.ts#L5307)），它内部调用 `resolveZone`（[L5339](https://github.com/NelsonLongxiang/dsh-open-a2a-net/blob/7ae3e75a109f592be7279326fb0b4ef38c587b72/src/index.ts#L5339)）：A 没有放弃 C 的解析，而是复用它找目标。目标侧准入是独立规则 `remote-ref-cli`（[`task-auth.ts#L282-L305`](https://github.com/NelsonLongxiang/dsh-open-a2a-net/blob/7ae3e75a109f592be7279326fb0b4ef38c587b72/src/task-auth.ts#L282-L305)）。

### 3.2 B：为什么不作主线

[源码] CLI 一次调用只有一个 home：`--home` > `$A2A_HOME` > 保存的 home > 默认（[`a2a.mjs#L68`](https://github.com/NelsonLongxiang/dsh-open-a2a-net/blob/7ae3e75a109f592be7279326fb0b4ef38c587b72/cli/a2a.mjs#L68)、[L203](https://github.com/NelsonLongxiang/dsh-open-a2a-net/blob/7ae3e75a109f592be7279326fb0b4ef38c587b72/cli/a2a.mjs#L203)）。[源码] 户口默认在线窗口是 4 小时（[`cli-deposit.ts#L27`](https://github.com/NelsonLongxiang/dsh-open-a2a-net/blob/7ae3e75a109f592be7279326fb0b4ef38c587b72/src/cli-deposit.ts#L27)），登记 N 台就要续 N 份。最硬的一条：[`cli-home.ts#L28-L38`](https://github.com/NelsonLongxiang/dsh-open-a2a-net/blob/7ae3e75a109f592be7279326fb0b4ef38c587b72/src/cli-home.ts#L28-L38) 的 `decideCliHome` 只在**恰好一个**已链接 home 列出该句柄时自动钉住；多个 home 列出同一句柄时没有唯一证据，**不自动钉 home**；此时目标侧要有运营者显式选定的有效 pin、且签名方就是所钉 home，转发才放行，否则拒收（[协议 §2.3](cross-host-forward.md#23-h2-的准入判原始调用方约束-a)）。这是现行**单 pin** 的处置：它让 B 的“同一句柄多处登记”落到一个 pin 上，并不等于多 home 户口、续期或信箱归属协议已经实现，所以 B 仍要先设计多 home 归属，才谈得上可用。

### 3.3 C：为什么只作发现组件

[源码] `resolveZone`（[`zone.ts#L37`](https://github.com/NelsonLongxiang/dsh-open-a2a-net/blob/7ae3e75a109f592be7279326fb0b4ef38c587b72/src/zone.ts#L37)）沿签名的 delegate 记录递归解析，深度上限 5（[L14](https://github.com/NelsonLongxiang/dsh-open-a2a-net/blob/7ae3e75a109f592be7279326fb0b4ef38c587b72/src/zone.ts#L14)），遇到环、公钥不符、不可达都失败关闭（[L17](https://github.com/NelsonLongxiang/dsh-open-a2a-net/blob/7ae3e75a109f592be7279326fb0b4ef38c587b72/src/zone.ts#L17)、[L61-L76](https://github.com/NelsonLongxiang/dsh-open-a2a-net/blob/7ae3e75a109f592be7279326fb0b4ef38c587b72/src/zone.ts#L61-L76)）。它回答“目标在哪个地址”，不回答“客户端连得上吗”“目标是否接受这个调用方”。目标侧现行准入要求签名方就是链接时钉住的 home（design §2.3 条件 2）；客户端直连需要另立受众和准入契约，这部分没有设计（[推断]）。

## 4. 结论

沿用 A。已选且已交付；B、C 不作为 #57 的主线。C 的解析能力已经在 A 内部使用，不再单独交付一套直连。若以后确有 B/C 的新增需求，按条件化后续设计另立，各自走原安全评审与兼容门，**不是 #57 的前置，也不改变现有授权**：

- B1 先定同句柄多 home 的归属、冲突和回程规则；B2 再在现有选 home 入口上补多 home 的生命周期、撤销与信箱归属。
- C1 复用现有 resolver 的结果与失败语义；C2 再定显式直连的受众、准入与回程契约。

## 5. 已交付与未收齐的验收

[记录] 已合入：#76（A 的初稿设计）、#218（跨主机回执带上干活会话句柄）、#220（宿主转发 v2 设计）、#228（F1：目标侧 `remote-ref-cli` 准入与钉住 home）、#231（F2：home 一跳转发）、#237（F3：回执进 CLI 信箱与文档）、#274（#272 的结算修复与默认开启）。

**还没有的是现场验收材料**，这三项按属主 2026-11-03 原裁定“完成标准不变”，状态为 **UNKNOWN（本次未取得，不据缺失断言从未执行）**：

- E1：落户 CLI 对指定跨机场景的 `route --sync` 同步结果与信箱原件，及两端准确加载的版本。
- E2：对应版本的 mesh 覆盖或正式运行材料，含不转发边界、无权来源拒收和回执（已有测试文件不等于本轮跑过）。
- E3：团队验证器 C1 连续 24 小时 ≥ 1 的正式 run 与采样窗口。单次异步成功、补发一个 pong、一次探测或隔离短测都不能代替。

#271（目录与诊断）和 #125（旧债迁移）各自收口，不由本文代清。

## 6. 文档口径核对（本次读到的现状）

在 `7ae3e75a` 上核对：`src/skill/references/setup.md` 第 3 节已写“画布目标只需链接属主主机，不必逐个直链潜在接收成员”，cross-host-forward.md §2.4 把 F3 的“所有接收成员直链”标为已被 §7 取代的历史实测，§6 与 §7 一致。**没有发现需要同步的过期句**。`simplify-2026-11.md` §1 仍按其写作时点（master c04297a）描述“N+2 条链接”，是带日期的历史快照，本文不改它。
