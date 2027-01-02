# Open A2A Net · DSH 会话之间的协作网络

[English](README.md) | 中文

[![release](https://img.shields.io/github/v/release/NelsonLongxiang/dsh-open-a2a-net?label=release)](https://github.com/NelsonLongxiang/dsh-open-a2a-net/releases/latest)

**让一台或几台主机上的 DSH 会话互相找到、互相交活，结果按任务号回到发起的会话。要组队，在工作台上勾几个会话、起个队名就行；流程已经稳定、需要固定分工和工单时，再加上可选的 Superagent 团队。**

> **正式版说明：** 正式版以 [GitHub Release](https://github.com/NelsonLongxiang/dsh-open-a2a-net/releases/latest) 发布并附包的 tgz；npm 上的可能旧一些。宿主是 DSH 0.4.0 的，要装 0.8.47 或更新的版本，更早的在上面启动不了。0.8.9 及更早的 CLI 会被 0.8.10 及以后的宿主拒绝信箱读取与撤销。具体能力以所装版本随包文档为准。

面向 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的开源插件。没有中心服务器：每台主机签自己的名片，自己判断放行谁。

## 三步组一个普通团队

1. [装好插件](#安装)，重启宿主，打开工作台 `/__dsh_a2a_nexus/`。
2. 点画板工具栏的「建队」，勾上要进队的会话（没载入的也列在里面），起个名字；还没入网的会一起入网。队伍的地址就是 `dsh/canvas/<队名>`。
3. 对队里任何一个会话直接说要交给谁：

   > 把这份清单交给 dsh/canvas/核对组 核对，做完告诉我。

   它用 `a2a_route` 送过去；对方做完，回执自己回来。

| 你想知道 | 普通团队怎么做 |
| --- | --- |
| 发给一队，谁来做？ | 先找本机的成员，从上到下：在睡的先叫醒，叫不来才换下一个；都不行，再给别的主机上的成员。要指定某一个，就发给它自己的地址。 |
| 结果怎么回来？ | 每件活有任务号，结果按任务号回到发起的会话；谁还欠着，用 `a2a_tasks` 看。**已投递不等于已完成。** |
| 开着很多会话，占内存吗？ | 入网的会话闲够 15 分钟就睡下，有消息找它再叫醒；宿主重启后一个也不载入。 |
| 同伴在别的主机上？ | 能互通的两台主机在工作台「主机」页配对；互相连不上的，经一台和两边都配过对、它的属主也批准了的主机中转。配好后把对方的会话加进同一个队。两种接法的步骤见 [setup.md](src/skill/references/setup.md) 第 2、3 节。 |
| 不在 DSH 里的脚本和终端？ | 用随包的 `a2a-net` 命令，它有自己的身份和信箱。 |

## 安装

从[最新的 GitHub Release](https://github.com/NelsonLongxiang/dsh-open-a2a-net/releases/latest) 下载 `nelsonlongxiang-dsh-open-a2a-net-<版本>.tgz` 安装：

```sh
dsh plugin --profile web add ./nelsonlongxiang-dsh-open-a2a-net-<版本>.tgz
```

标签会变化，排障时记录实际插件及 DSH 版本。上面针对常规 `dsh web` 的 `web` profile；自定义 profile 请替换名称，Desktop 用应用自己的插件管理入口。安装后按所选版本文档重启并进入工作台。

**信任边界：**跨主机不是零配置；`announce` 默认关闭；开放监听器到 loopback 之外前配置鉴权。收录不等于安全审计，也不保证任意第三方 A2A 互通。

（支持包名、本地路径或 Git URL，参数原样交给 pnpm。包的 `prepare` 脚本是 `pnpm build`，但只有 Git URL 安装会在安装时触发它，而且 pnpm 11 会拦住 Git 包的构建脚本：`dsh plugin` 会报错并打印确切的键，须把它加到 profile 的 `pnpm-workspace.yaml` 的 `allowBuilds` 下再重跑。registry 安装的包与 GitHub Release 的 tgz 都已带构建产物，不再构建；本地源码目录安装不会构建，须先在该目录执行 `pnpm build`。构建需要 pnpm ≥11.24 且 <12（见 `package.json` 的 `engines`）。脱离 DSH profile 的独立 Git 安装现在可以构建（`@deepseek-ai/*` peers 取自 npm；0.7.0 实测通过），不再需要限定 registry 或 profile 安装。）插件组合在标准 webserver 行旁边：在共享监听器上注册状态与控制路由（`/__dsh_a2a/*`，`sessionNodes` 开启时，默认开启），在共享工具运行时上注册模型工具；卡片路由 `/.well-known/agent-card.json` 只在 `announce: true` 时注册（默认关闭）。

## 可选：Superagent 团队

普通团队把话送到、把结果带回来，怎么组织由你和会话自己定。流程已经跑熟、每次都按同样的分工走时，可以再绑一个 Superagent 团队：总工受理需求、开工单，固定成员执行，需要你拍板的事以决策卡呈现。没有绑定团队时，这部分保持空闲。

### 与普通团队有什么不同？

| 普通 A2A 协作 | Superagent 团队 |
| --- | --- |
| 回答“网络里有哪些会话、消息发给谁、回执到了吗” | 在网络之上回答“需求是否受理、工单给谁、推进到哪、什么需要人决定” |
| 发现可路由团队，调用方自行组织工作 | 总工受理和分派，既定成员执行，报告与后续输入挂在工单上 |

### 一条可见的协作流程

```text
你提交需求（范围、交付物、完成条件）
                 ↓
总工判断受理 → 建立有授权范围的工单 → 指定成员执行
                 ↑                         ↓
       你的补充与决策 ← 进展 / 等待 / 问题 / 待审交付
```

这是功能流程示意，不是已经执行成功的案例，也不承诺任何需求都会被受理。

| 你关心什么 | Superagent 如何支持 |
| --- | --- |
| 提一次需求，而不是手动逐个传话 | 从工作台或右栏「提需求」提交；总工按来源、接单规则和权限判断受理，形成带范围的工单。 |
| 谁在做、在排队还是等你 | 工单展示成员、阶段和最近报告；成员可回报进展、等待、受阻、失败或待审结果。既定成员忙时排队，不随意创建新会话。 |
| 追问和评审不要丢在其他对话里 | 同一工单线程的补充继续给成员；关联 PR 后，评审评论回到工单，合并或关闭状态继续被跟踪。 |
| 需要我决定时，给我可选的方案 | 决策卡包含问题、2–6 个选项和推荐项；在「待决策」处理，决定回到对应工单，而不是把开放问题反复抛回来。 |
| 既定成员可以分布在不同主机 | 支持已链接主机的成员，需团队端与成员端各自配置、同意并固定对方身份；不是对任意会话的远程接管。 |

1. 用测试会话创建并绑定团队：指定总工、成员、允许来源和规则；跨主机先完成链接与双方同意。
2. 提交一个范围清楚的需求，例如“调查这个测试失败并给出修复 PR；不要部署；用测试结果说明修复是否成立”。
3. 查看工单的成员、阶段和报告；需要你裁决时处理决策卡；交付后按项目流程复验，不将自报 `ready` 当成正式 done。

### 人掌握规则、来源与关键决策

- **先组队，再接活。** 操作者指定总工、既定成员、角色/规则和接单来源，绑定团队；引擎在未绑定团队时保持空闲。每个成员同一时刻执行一个工单，其他工单排队。
- **默认观察，不默认自主接新活。** `off / observe / auto` 控制从 Agent 消息推断的工作；默认 `observe` 只记录“本来会接受”，不实际承接。显式的人类请求同样要通过来源准入。
- **待审不是验收通过。** `ready` 表示结果可查看或评审；关联 PR 后仍待合并/关闭。正式测试、独立复验和发布授权按项目自己的流程执行。
- **外部入口需主动开启。** A2A 团队接单按 bot 列表与接单模式控制；GitHub Issue 作为需求来源需属主启用并配置仓库、允许用户，默认关闭。没有启用就不承诺自动监听所有 Issue。
- **团队不自行扩大权限。** 规则变更要人确认；成员不能擅自增加工单范围、创建会话或直接跨团队派活。跨团队请求需按团队配置审批。

完整机制见 [随包发布的 Superagent 指南](src/skill/references/superagent.md)。跨团队与根团队协调需按版本完成显式链接、准入与相应配置。

### 手绘示意

以下均为**原创手绘风格功能示意，采用模拟案例，不是实际产品界面、布局承诺或已完成工作的证据**。插画说明 Superagent 工作流，不使用内部会话或主机信息。

![Superagent 需求协作流程原创示意图；模拟案例，非实际界面](images/market/01-superagent-flow.png)

![工单进展原创示意图；模拟案例，非实际界面](images/market/02-ticket-progress.png)

![属主决策原创示意图；模拟案例，非实际界面](images/market/03-owner-decisions.png)

## 通用 A2A 协作预设

安装补丁另定义 `a2a-net-ptc`（**A2A 协作（PTC）**）与 `a2a-net-standard`（**A2A 协作（标准）**），独立于四个 Superagent 岗位。`a2a-net-ptc` 通过宿主 PTC runtime 调用工具，`a2a-net-standard` 直接调用宿主原生工具；两者都不派生本地子代理或 workflow 委派，也不会自动入网、修改默认预设或扩大权限。使用前需安装包含此预设的版本及兼容的 DSH；详见[预设与迁移指南](docs/guides/a2a-ptc.md)。

## 你能得到什么

- **模型工具**（见下表）—— `a2a_teams` 列出本节点可见的团队（本机行，加上已加入团队作用域内的 peer 团队）；`a2a_route` 向一个团队发送消息，用 `context_id` 继续远端会话，peer 不可达时在候选间故障切换。`a2a_tasks` 按三层对账回执契约：每个让任务欠回复的路由（异步投递、到 180s 期限被释放的同步等待；调用方自行中止的同步等待不入账，没有可路由回调地址的投递只登记为「无回执债」的可见行）都以 pending 留在欠账本里，直到其 `[A2A receipt] task <task_id>` 消息关联上——超过 stale TTL 的逾期行自动转死信（复活的目标仍可用迟到回执结清），每次结清都落入有界归档而不是被静默淘汰，每行保留续聊用的 `context_id`，跨重启持久化。`a2a_probe` 测量受跟踪舰队的可达性与往返延迟（每个 peer 一次验签取卡，可收窄到单个 url），供派单前健康检查，并标明每次失败的阶段——`unreachable`（传输/HTTP）或 `rejected`（卡片不可信）。
- **侧栏面板** —— Web 侧栏底部的网络入口，已瘦身为本宿主的最近网络动态（`docs/design/panel-activity-feed.md`）：在途路由、欠回执（只列可结算的欠账，对话式已送达的陈旧尾巴只计数）与路由活动环并列，跨轮等待无需询问模型即可看见；同机会话的活动行点击可在 GUI 内跳转到该会话；入站未读徽标，标题带包版本徽标，并提供工作台入口。会话的入网/退网、画布队与成员编排不再在侧栏里做，已迁入下面的工作台规划板。会话团队名为 `<team>/<id8>`；Web 会话取 id 前 8 位（先去掉 `session-` 前缀），导入会话（`import-<uuid>`）保留 `import-` 前缀加 uuid 前 8 位十六进制，避免导入 id 塌缩成少数几个团队。
- **用地址打开会话** —— `http://<节点>/#a2a-session=<会话编号>` 在宿主自己的页面里打开这个会话，给别处的会话名单做链接用。会话已归档、或者不在这台宿主上时，页面写明原因，什么也不打开。先在那台宿主上登录：DSH 的登录页会把 `#` 后面这一段当成它自己的二维码，写「此二维码无效」，然后丢掉。
- **归档即离网** —— 归档会话（workspace 注册表状态）会离开节点网络：卸载其节点、从列表与卡片中隐藏，并永不被唤醒——发生在唤醒前的启动结算、每次状态读取（会话中归档在一个状态轮询周期内消失）、以及路由时守卫三处。**加入意图保留**在 `joined.json`（曾因瞬时读到归档态而抹掉入网姿态，导致冷会话再也唤不醒），剪除事件记入状态面 `registry.teamAudit` 的 `archive-prune`。
- **名册损坏时暂停画布成员清理**（#1408）—— `joined.json` 先写临时文件、落盘后改名覆盖。若仍读到损坏（无法解析或结构不对），全部入网意图按空处理，原字节留存为 `joined.json.corrupt-<hash>`，状态面 `joinedStore.corrupt` 为 `true`，本进程内暂停画布成员清理，画布队伍保留本机成员。让席位重新入网（或用留存副本恢复文件）后重启宿主，清理从可读的名册恢复。
- **诚实的等待** —— 目标始终不应答的同步路由：本机会话目标在 180s 回复等待期限后以已投递形态（`TASK_STATE_DELIVERED`）与回执契约释放调用方（目标按自己的节奏作答）；经直连的远端 peer 受 15s 传输预算约束，超时先经任务查询补偿（对端已完成则升级为真实结果），否则以 `-32005`「已投递未结清」失败返回，须按任务查询对账、不要盲目重发。`async: true` 完全跳过等待。网络面板对超过 120s 的在途行降亮度标记为过期等待而非暗示活跃进度。
- **A2A 工作台** —— `/__dsh_a2a_nexus/` 全页 DOM 工作台（0.6.0 取代 Three.js 3D 观测；0.6.2 合并：规划板即主舞台，目录/主机/台账/活动/规划乘可折叠侧栏，宿主运行 superagent 团队时多一个「团队」页；响应式——宽屏 ≥1440px 加宽侧栏，≤1023px 侧栏变抽屉、详情变底部浮层，≤680px 页头折行；canvas 面掉线时面板自动回落主区）：目录（本机会话现场/冷启动、画布队、远端节点、本机日志）、主机（tracked peers 的健康与 linked 徽章）、台账（待回执/死信+就地清账）、活动环、规划（衍生行动清单+催办/派单起草，均生成可复制文本）、空间规划板（canvas 队组建/成员编排/网络加入退出，布局持久化；`?mode=plan` 仅为旧链接兼容，canvas 面在线时本就默认进入规划板）。
- **通告** —— `announce: true`（默认 `false`，需要组合了 web server）发布本节点签名卡片，peers 无需任何目录即可发现它。引荐 `peers` 只给经签名验证、且已配种子或已链接的调用方；已加入会话团队 `sessionTeams` 与画布组织只给已链接的调用方；其余调用方只得到最小发现卡（名称、团队、能力、记录与签名）。未入网的会话节点不在卡片里公布。

## 模型工具一览

`teamScope` 开启时（默认），`a2a_teams`、`a2a_status`、`a2a_probe` 只在本宿主的已加入团队作用域内作答：`[this host]` 本机行，加上服务于本宿主节点所声明团队的 peers。`a2a_tasks`（本宿主自己的派单账本）不受作用域限制。

| 工具 | 回答什么 | 说明 |
| --- | --- | --- |
| `a2a_whoami` | 我在网络里是谁？ | 调用会话的节点 id、加入/在线状态、可路由句柄、canvas 成员关系、`teamScope` 开关，以及最近被拒的加入/退出尝试。 |
| `a2a_teams` | 我能路由到哪些团队？ | `[this host]` 本机行（会话和命令行客户端）加上作用域内的 peer 团队，带活动摘录和各自的 harness。 |
| `a2a_route` | 向一个团队发消息。 | `context_id` 续聊；`async: true` 投递不等待；在候选间故障切换。 |
| `a2a_task_read` | 那条任务的正文到底写了什么？ | 按任务号返回投递给**本会话**的 A2A 任务原文。适用于 `a2a_tasks` 里只看得到标题（`delivered-unconsumed`）、送达时本会话正忙、正文没进对话的任务。只有当初接收的会话能读，别的会话一律按“不存在”答复；原文保留 72 小时，单条按 UTF-8 计 64 KiB，超出部分截断。读取即算已消费，结果算对端内容。对宿主从未登记过的插话投递（原文整个丢了的那种），会话空闲时还会以原任务的身份走排队补送一次；领取、撤回、状态未知都按普通排队任务对账，绝不盲目重发。 |
| `a2a_tasks` | 哪些异步任务还欠回执？ | 三层：欠账行保留续聊 `context_id`；过 TTL 的行自动转死信（仍可结清），再过一周归档；结局落入有界归档；跨重启持久化。 |
| `a2a_probe` | 舰队健康吗？ | 每个作用域内 peer 一次验签取卡（或指定一个 url）；`N reachable, M down`；失败分为 `unreachable` 与 `rejected`。 |
| `a2a_exposure` | 本会话有多可见？ | 设置会话自己的暴露档：`linked`（默认下限）或 `fleet`（自愿上调），可随时升降；需会话已加入网络。**目前档位只持久化（`a2a/exposure.json`）并在状态面会话行的 `exposure` 字段展示，尚不改变卡片或目录的可见性**；「组的可见性取最严成员」是已成文的规则，v1 既无组级接口也无执行点。 |
| `a2a_report` | 不在网时向本宿主监督面报告。 | 唯一能在未入网时向本宿主写入的入口（只读的 `a2a_whoami` 同样不受加入门约束）：单向，落入状态面的 reports 环（保留最近 64 条），不授予在场或路由权。每会话 30s 一次、≤4000 字；同会话同文在 10 分钟内已上报 3 次后，第 4 次起按循环熔断拒绝。 |
| `a2a_status` | 本节点此刻在做什么？ | 作用域内受跟踪 peers 及质量分、在途路由、近期路由活动，以及幂等窗口汇总（占用 + claim/replay/conflict 计数）。 |
| `a2a_host_quiet` | 本宿主此刻是否满足“三空”前置（停机/切换/装版前核空）？ | 面向团队成员（含非 observer 成员）与已入网会话开放的只读检查，严格只返回 `{at, sessions, running, queued, inFlight}`（ISO 时间、未归档在线会话数、运行中会话的短 id 前缀列表、排队总数、在途路由数），不含令牌、配置、消息正文或其它团队的会话内容，不改任何写路径。 |
| `a2a_goal_rest` | 这个目标眼下没事可做，要等外面有变化？ | 让本会话正在转的目标歇一会儿：模型在一轮的最后调用，`minutes` 写 5 到 60。目标仍算开着，到点开始下一轮；中间来了消息，或后台的活做完了，处理完那一轮就提前接着转。不这样，宿主一轮完了马上开下一轮，模型只能一遍遍再去看。属主的清单里它还是 `active`，`pickup` 写 `{ why: 'rest', next }`。没调它但连续两轮只登记 `waiting`、没写文件也没发消息或收新输入时，宿主也会替它歇（30 分钟起，再是这样 60 分钟）。`goalPickup: false` 时没有这个工具。 |
| `a2a_file_send` | 把文件交给一个团队，又不把文件塞进消息。 | 每个文件（每次 ≤16 个，单个 ≤64 MiB）暂存在本宿主、授权给该团队 24 小时，然后只路由**一条**带 `[A2A file]` 引用行的消息；字节从不随消息走（#91）。需本宿主已发布卡片地址（`announce`），否则拒绝发送。 |
| `a2a_file_grants` | 查看自己的文件授权和暂存区占用。 | 列出本会话发出、仍有效的文件通道授权：sha256、大小、文件名、目标、授权与到期时间、所属任务、对方是否已取件；另给暂存区占用和上限（256 个文件、1 GiB）。 |
| `a2a_file_revoke` | 撤回一条文件授权。 | 按 `sha256` 和 `to` 撤销本会话自己发出的一条授权；文件不再被任何授权引用时立即删除、腾出空间。别人的授权按“不存在”答复。CLI 对应 `a2a-net file grants` / `a2a-net file revoke <sha256> <to>`。 |
| `a2a_file_fetch` | 拉取别人引用的文件。 | 带本会话身份（`caller_session`）并盖上本宿主节点的 OriginClaim 信封，从暂存它的宿主拉取一条 `[A2A file]` 引用（引用指向本宿主时直接读本机暂存）；先核对大小和 sha256，再存到 `<cwd>/a2a-inbox/`。授权只对一个会话（或整台宿主、或某画布队的成员）；拉取总会把本会话标为读过对端内容。 |

## a2a-net CLI（会话之外的调用方）

本包还附带一个命令 `a2a-net`（`bin` → `cli/a2a.mjs`，0.6.27+），供脚本、终端和其他 agent 工具链这类非 DSH 会话的调用方使用。它生成自己的 Ed25519 身份（`<name>/<16 位十六进制>`），把签名卡片寄存到一台 home 宿主上，最长 4 小时（`publish`；过期的寄存以离线行保留，重新 publish 即恢复），并在该宿主上用信箱收件（保留 64 条），而不是被唤醒：

```sh
npm i -g ./nelsonlongxiang-dsh-open-a2a-net-<版本>.tgz   # 从 GitHub Release 的 tgz 安装 CLI
a2a-net init review-seat --harness codex --home http://127.0.0.1:3080   # 身份、所在的 harness、home 宿主
A2A_KEY=... a2a-net publish                              # 寄存（有密钥的宿主）
a2a-net route dsh/1a2b3c4d "status?"                     # 默认异步；--sync 等待回复
a2a-net inbox --new                                      # 未读来信；--wait 阻塞等待，--hook 供 Claude Code hook 使用
```

每个身份都标明自己跑在哪家的 harness 里（Claude Code、Codex、Antigravity、Pi……）。`init` 从所在的 shell 认出来，也可以用 `--harness <标识>` 写明（不在任何 harness 里写 `script`）；它签在名片里，工作台、`a2a-net teams` 和 `a2a_teams` 都会显示。

从 0.6.38 起 `forwardDirect` 默认 `true`；本机目标未找到时，home 可替已验签且在线的 CLI 向已链接的对端目标转发一跳。两边运营者必须各自链接：A 链接 B 的接收成员，B 链接 CLI 句柄并将 home 钉为 A。画布目标只需 A 链接画布属主主机（#282 S3，同队即授权；属主主机须为 0.6.37 及以上）：接收成员在转发行出生时从属主签名名片冻结，回执只有来自这些成员、且由该属主公钥签名时才放行进 CLI 信箱并结算。作用域及结算 enforce 开启时，B 成员宿主的自动回执结清 A 的转发行并进入 CLI 信箱；`--sync` 返回 B 的回复，但转发路径上同步等待只有约 15 秒的传输窗口，超时返回 `-32005`（已投递未结清）：对端做完后仍会自动回执，请按 task id / `inbox` 对账，不要盲目重发；长任务用默认的异步 `route`，再 `inbox --wait --renew`。命令、参数、环境变量与退出码见 [`src/skill/references/cli.md`](src/skill/references/cli.md)。


| 命令组 | 可用入口 |
|---|---|
| 代理凭证 | `user issue`、`import`、`list`、`revoke`、`nodes` |
| 团队控制 | `user teams`、`state`、`decisions`、`decide`、`request`、`answer`、`api` |
| 节点运维 | `user node status`、`install`、`rollback`、`restart` |
| 组队顾问 | `user builder inventory`、`list`、`plan`、`request`、`thread`、`answer`、`show`、`review`、`withdraw` |
| OriginClaim 关窗取证（#64） | `user window [--all] [--expect <宿主清单>]`：只读取证包，逐台 `ZERO` / `DRAINING` / `UNKNOWN`，整舰队只有对着属主给出的清单才可能 `READY` |

终端配对用 `user pair`（0.8.3 起），属主在工作台的「团队」页放行；没有这一页的宿主（`superagent: false`）在「主机」页放行（0.8.26 起）。0.8.32 起命令会打印一个地址，点开就停在那一行；浏览器还没登录那台节点的，先去登录，登录完自己回来。参数见 [CLI 参考](src/skill/references/cli.md)，版本见 [发布记录](docs/archive/release-to-0.8.10.md)。

### Windows 共享盘

默认关闭。管理员可给本机画布队开一个 WinFsp 盘。成员分别发布自己的 CLI 身份，用 `a2a-net disk look --data '{"team":"dsh/canvas/trial"}'` 看已存版本，也可把 `a2a-net disk mcp` 接到客户端。五个动作是 `look`、`write`、`open`、`save`、`close`。同队可互看，写入只改本人那一支，旧版不能覆盖新版。消息里发 `a2a://` 地址。保存和关闭前先停下编辑。

试用请单独建私有 NTFS 目录，用合成数据。同一 Windows 用户下的进程能直接访问彼此的盘符。详见[启用、签名和复验](docs/design/shared-disk-members.md)和 [CLI 说明](src/skill/references/cli.md#shared-disk)。

[双宿主试验](docs/design/shared-disk-link.md)中，主机统一给版本号，另一端在本地工作，只交改动。收到 `pending` 时保留草稿和请求编号。接回后用原请求查收。本机连接用例在同一台 Windows 上隔离两个宿主进程。[终端交接](docs/design/shared-disk-handoff.md)还提供双机验收。

主人可单独开通[只读看盘](docs/design/shared-disk-owner.md)。每台宿主每队默认[软限额](docs/design/shared-disk-capacity.md) 256 MiB，已挂盘的编辑器仍可能越线。

### Pi 席位（让 Pi 作为 superagent 团队成员）

Pi coding agent 可以作为 superagent 团队的成员干活。席位就是一个寄存在团队宿主上的 `a2a-net` 身份，它自己签名的名片里声明了
`piSeat`（[docs/design/superagent-pi-platform.md](docs/design/superagent-pi-platform.md)）：

```sh
a2a-net init fleet-pi --harness pi --home <团队宿主地址>   # 席位身份，home 必须是团队宿主
a2a-net publish --pi-seat                     # 带 capabilities.piSeat 寄存；续期会保留它（publish --renew）
a2a-net pi install                            # 把 a2a-seat 扩展复制到 ~/.pi/agent/extensions/（--dir、--force）
```

安装不等于入队：要由团队主人在团队画布上把这个 handle 加进来，加入时固定席位的密钥。续期（`publish --renew`、`inbox --wait --renew`）沿用上次显式 publish 的声明，`piSeat` 不会丢；不带 `--pi-seat` 的显式 `publish` 才会撤销它。扩展每小时续期一次，游标按席位分开保存（同一席位同时只由一个 Pi 进程消费），"本轮结束"在宿主收下之前会一直保留重发。扩展会轮询席位邮箱，把派来的活交给 Pi 会话，
并回报"已读"和"本轮结束"；模型用 `a2a-net ticket report|ack|handback|idle|read|error` 回报（对团队宿主的签名且绑定内容的请求）。
席位不能改团队规则、不能代主人说话；home 在其他主机上的席位本版不支持。提问就是一张决策卡：
`ticket report --question Q --options A|B --recommended A`。席位的"本轮结束"不带文字，有变化要用 `ticket report` 主动回报。

### 独立网络节点（不依赖 DSH 实例）

部署手册（安装、常驻服务、与 DSH 宿主互联、公网安全）：[docs/guides/standalone-node.md](docs/guides/standalone-node.md)。

`a2a-net serve --config node.json` 在一个独立的 Node 进程里运行网络层：名片与签名、对端目录、CLI 户口与信箱、一跳转发、canvas 归属、台账、状态面和工作台。它不承载 AI 会话，CLI 发往会话的消息按上述一跳转发规则交给已链接的 DSH 主机。「不依赖 DSH 实例」指不需要运行中的 DSH 主机；运行时仍需 `@deepseek-ai/*` 的 npm 包（缺失时 `serve` 会打印要安装的固定版本集合）。把它部署在一台稳定的机器上作为 CLI 的 home，DSH 重启就不会让 CLI 户口、信箱和 canvas 目录掉线（节点自身重启后也保留）。安装与配置见 [`src/skill/references/cli.md`](src/skill/references/cli.md) 的 `a2a-net serve` 一节。

### 共享 Bash 终端（默认关闭）

一个在线的 DSH 画布成员可以托管终端。主人在本机配置 `a2a/shared-terminals.json` 后，宿主启动时才会提供 `POST /a2a/terminal`。调用者各自在自己的节点发布 CLI 身份，再加入托管端的团队。单有控制密钥或属主委托不能操作终端。

使用 Windows 共享盘时，先调用 `disk open`，再把返回的 `work` 交给 `terminal start --team ZONE/canvas/NAME --folder . --work ID`。[交接保存试验](docs/design/shared-disk-handoff.md)中，最后一位获准接手的成员停净终端后，可直接把交接稿另存到自己的分支。原持有人保留原稿，回来还能另存和关闭。本地合验版由终端宿主直接回调盘。停机答复丢失时，原签名人可用 `terminal read ADDRESS --check STOP_REQUEST_ID` 补查。详见[宿主配置和复验](docs/design/shared-disk-terminal.md)。

使用普通目录时用 `a2a-net terminal start --team ZONE/canvas/NAME --folder .` 打开。拿到地址后可用 `read`、`type`、`take`、`stop` 和 `ledger`。`a2a-net terminal mcp` 通过标准输入输出提供同名的六个工具，其中 `read` 和 `ledger` 只读。宿主直接调用 DSH 工具，其他成员的操作不进入托管成员的对话。终端以宿主系统用户身份运行，没有沙箱。主人逐个指定可信写入者，请勿输入凭据。

持键人在这个终端上满 10 分钟没有签名操作，获准写入的队员就能接手。宿主设置 `handIdleMs` 默认 `600000` 毫秒。持键人查看输出也算活跃。接手前先看最后一屏，正在跑的程序会继续运行。

接手已配对机器上的终端时，保持自己的 `A2A_HOME`，在上述五个带地址的动作上加 `--host ORIGIN`。托管端独立核验两份签名、本队名单和持键权限。断线后用 `read ADDRESS --after CURSOR` 续读。丢失回执时先用 `read ADDRESS --check REQUEST_ID` 查原操作。

[配置、配对与限制](docs/design/shared-terminal.md)给出了单机和跨机示例。团队目录仍在托管端，Windows 用 Git Bash，Linux 和 macOS 用 Bash。

## 画布队伍（任意组队，v0.5.25）

主机/成员的 linked 徽章按主机事实显示：双向 URL 种子，或该主机卡唯一列出的精确非本机画布成员句柄。同名 zone（例如全为 `dsh`）不再推断已链接；最小卡缺少会话列表时，除非双向种子能证明该主机，否则保守显示 stranger。该显示规则不改变调用方准入或 CLI home 校验。

画布队伍是用户自建的有名多成员路由组：**一个原子会话节点可同时属于多个队伍**，路由到 `<team>/canvas/<name>` 解析**第一个活成员**（成员顺序即路由优先级；睡着的成员位置不变，轮到它就叫醒它），无活成员则唤醒**第一个冷 joined 成员**（wake-on-route），加载不了的跳过；本机成员都不可用时，再依次落到远端成员（经目录解析其句柄，远端节点不会在这里被唤醒）。发起路由的会话自己不会占用本机两档（自路由规则，#41）。`canvas/` 路径段与节点别名（`<team>/<id8>`）结构性无冲突，两个命名空间互不干扰。

- 存储：`<dsh-home>/a2a/canvas.json`（有序队伍条目；上限：64 队 × 32 成员；文件另带版本号、成员属主锚、暂停记录与 CLI home 钉）
- 控制 API：`POST /__dsh_a2a/canvas`，`action: create | remove | add-member | remove-member`；`add-member` 对不存在的队伍会先建队。另有属主设置队伍显示名的 `set-label`（#953，只用于显示，队名即地址不变；显示名 ≤64 字、无控制字符、不是地址形状，`a2a-net user canvas label <名> <显示名…>` / `--clear`），以及属主的成员来源与暂停治理操作 `confirm-member`、`restore-suspended`、`delete-suspended`（#334/#335），以及仅查询已有 CLI 成员候选的 `cli-home-options`。队名 ≤40 字，不含 `/`，不是纯数字，不以 `@<8 位小写十六进制>` 结尾，且不能以保留前缀 `roster:` 开头；含暂停成员的队不能 `remove`。
- CLI 成员标「home 未确定」时，打开其画布队详情并点「指定 home」。宿主现读名片，只列已链接且列出该句柄的主机，并显示不可读名片数；不会自动选中。确认后复用本机 `add-member` 的显式 `home`，提交时再次现读校验，不放宽自动钉或准入。本机持有在线户口或离线墓碑时显示「本机持有，无需指定」，候选返回 `held:true` 且为空，显式 home 写入提示先撤销本机户口；回执优先投在线本机信箱；本机 publish 成功会清除冲突旧钉并在面板提示，户口离线不复活旧钉；本地投递中途到期即报错，不回落对端目录。
- 成员必须是 joined 会话（活节点或已记意图）——未加入会话没有路由后门；退出网络（leave/archive）自动把它移出全部画布队（旧式裸句柄槽位改记为 suspended：不再路由、不计入有效成员，由属主 `restore-suspended` 或 `delete-suspended`，见 `docs/design/canvas-member-provenance.md`）
- 成员也可以是操作者手工加入的**远端**带 zone 团队句柄（`zone/a1b2c3d4`）——这就是让该远端调用方在本机获准入、并有权拿完整卡片的链接。写入时宿主现读已链接的种子/委托主机的验签名片，把句柄钉成带属主指纹的 `zone/a1b2c3d4@<8 位指纹>`；找不到唯一可验证的属主就拒写（#334）。不带指纹的旧式裸句柄只作兼容保留（`canvasLegacyBareMembers` 默认 `true` 时仍按旧读法计入、授权和路由），需属主 `confirm-member` 确认
- `a2a_teams` 列出本地和作用域内远端画布队，带属主 URL 和成员数；CLI `teams` 包含本地 canvas 和 peerOrg，同名不同属主各列一行。`a2a_whoami.teams.canvasDetails` 和 CLI `whoami --json` 列本身份本地/远端归属，旧 `teams.canvas` 本地名字数组兼容保留。URL 只作发现事实，不要求改 `--home`。失败提示区分可见目录无此队、已知属主但缺前提、同名多属主（列候选不猜）；信息作用域、路由选择与准入不变；`/__dsh_a2a/state` 对本地成员提供 `joined`/`live` 标记，对远端成员提供 `{ id, team, remote: true }`

## 配置

行配置叠加在 profile 的 patch 层；每个键都有 schema 默认值。

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `announce` | `false` | 发布本节点 agent 卡片供 peer 发现。 |
| `isolated` | `false` | 不向任何对端发请求：取卡、目录扫描、路由、远端日志读取、canvas 变更推送、舰队 canvas-op 中继一律拒绝（gh#193）。`a2a/peers.json` 不动，被拒的请求也不给对端扣分；入站面照常应答；state 面显示 `isolated: true`。供测试与验收主机使用。 |
| `forwardDirect` | `true` | 从 0.6.38 起默认开启，本机目标未找到时，允许替已验签且在线的本地CLI转发一跳；仍检查发送作用域和跳数预算。A 链接 B 接收成员，B 链接 CLI 并钉住 A；对端不会再转发；显式设 `forwardDirect: false` 恢复 CLI 仅投本机。 |
| `forwardDirectScopeHint` | `false` | 作用域拒绝 CLI 转发时，提示 home 运维核对原 CLI 与目标是否处于同一有效画布范围。 |
| `receiptBypassProgressMax` | `20` | 每个欠单任务最多有多少条进度回执可作为「已准入任务的回执」免发送方 team-scope（其余边界固定：确认一次、每个 attention 问题一次且不超过 `receiptBypassAttentionMax` 个、只认回执本身、只发往记录的回执目标、只在欠单期间）；超出的按 team-scope 判并记告警。`0` 有效，表示进度回执一条都不免检；只有非有限或负值才按默认。极大的有限值等于不限。 |
| `receiptBypassProgressIntervalMs` | `60000` | 同一任务两条这类进度回执的最小间隔；更近的按 team-scope 判并记告警。`0` 有效，表示不限间隔（仍受条数约束）；只有非有限或负值才按默认。极大的有限值等于首条之后不再放行进度。 |
| `receiptBypassAttentionMax` | `20` | 每个欠单任务最多有多少个不同的 attention 问题可作为「已准入任务的回执」免发送方 team-scope；已放行的问题重发是同一条回执。超出的按 team-scope 判并记告警。`0` 有效，表示 attention 回执一条都不免检；只有非有限或负值才按默认。极大的有限值等于不限。 |
| `superagent` | `true` | superagent（设计 v4，团队模型 v5）：在本主机运行 superagent 自己的领域引擎（原样引入的上游 `src/core`）。绑定团队前保持空闲；`false` 关闭。团队就是一支画布团队：属主在画布上组队（总工与成员，本机或其他主机），再在 `/__dsh_a2a/superagent` 绑定画布、指定总工和允许的发送者；团队的 A2A 地址就是画布地址 `<zone>/canvas/<名字>`。总工与成员分别使用插件自带的 `superagent-router` / `superagent-member` 智能体预设；见 [`superagent.md`](src/skill/references/superagent.md)。 |
| `superagentTeamRoleInPrompt` | `false` | 可选开关（#961 S1）：开启后通过常驻系统提示词段 `a2a:team-role`（order 8900，`{{a2a_team_role}}`）提供团队角色与规则定义，并在工单消息中省略已常驻的重复角色/规则正文。仅当宿主此刻能为该会话渲染常驻段时才省略（#961 S2）；渲染失败或该会话在此无团队角色时，该条消息保留原有定义行，并按会话记一条日志。这只说明宿主能渲染该段，不证明某一步模型请求收到了它；预设人设保持静态，默认关闭。 |
| `superagentStateKeepDays` | `2` | 状态文件上限（#1308）：已结单的票、决策、触发、outbox 行在团队 superagent `state.json` 里保留的天数，超过后移到 `<team>/archive/state-<日>.jsonl`（一行一个 JSON 对象，可读回）。启动时跑一次、之后每小时一次；未结单、未送达、运行中、待发送的行无论多旧都保留；分单的子单在父单还在状态文件里时一样保留（父单归档后的下一轮再归档），拆分失败、清理尚未完成时，只要父单还在状态文件里，子单也一样保留（#1505）；父单、子单和原请求都离开时，归档掉其中最后一个的那一轮把这次失败拆分的残留收掉：还在等待的子单请求记为忽略，清理记录随之删除（#1510）。先写归档再删，归档写失败则一条都不删。只接受整天：设 `0` 关闭修剪、全部保留（文件照旧只增不减），0 到 1 之间的值在配置时即被拒，不会拖到运行时每小时失败一次。 |
| `superagentTicketDirRetire` | `report` | 工单工作目录退役（#1420 片 2b，[设计](docs/design/superagent-ticket-dirs.md)）：宿主启动 10 分钟后跑第一轮，之后每小时一轮，看工单目录视图列出的全部目录。`report` 只列出会做什么、不改动任何目录；`act` 照做；`off` 不跑。只退役本机团队结单满 24 小时的工单，并且只动没人占着的：DSH 调度的定义和系统定时任务里没写这个工单号，没有在线席位在里面干活，里面 24 小时内没有改动，也没有进程写到这个工单号（读 Linux 的 `/proc`；别的系统不移除、不挪）。提交都在远端的干净工作树连同它在仓里的登记一起移除，分支保留；空目录删除；`a2a-tickets` 之外有内容的目录挪进 `a2a-tickets/<月>/<工单号>/`；工单目录在 `ticket.json` 里补上结单时间和结局。所有改动都经宿主持有的目录进行；Windows 上宿主无法持有目录，`act` 也只报告。上一轮的结果在 admin state（`ticketDirs`）和工单目录视图里。 |
| `superagentTicketDirPurge` | `report` | 工单工作目录清理（#1420 片 2c，[设计](docs/design/superagent-ticket-dirs.md)）：在退役那一轮里一起做，`superagentTicketDirRetire` 为 `off` 时也就不跑。在这一轮留在原处的目录里，结单满 24 小时的工单删掉可重建的中间件（`node_modules`、`.venv`、`venv`、`__pycache__`、`.pytest_cache`、`.mypy_cache`、`.cache`、`.pnpm-store`、`.turbo`、`.parcel-cache`、`.next`、`.nuxt`）和自己 `tmp/` 里的临时文件。`tmp/` 里保留文档、数据、图片、压缩包和数据库文件（清单见设计），名字像证据、报告、交付的目录，别的工单的目录，任何仓库，以及 24 小时内改过的任何一项。`ticket.json` 写的是别的工单或读不了的目录，不管哪种布局都不动。git 跟踪的一律保留，名字像证据或报告的目录里面也一律保留。条件和退役那一轮的移除相同：读 Linux 的 `/proc`、调度读得到、24 小时内没有改动、没有席位或进程在里面。每删 256 项让宿主的其他工作先跑，每删 1000 项稍停一下，一轮删满 20 万项后不再开始新的目标，剩下的留到下一轮。没有可删的目录一天后再查。`report` 列出要删的目标；`act` 经宿主持有的目录删除；Windows 上 `act` 也只报告。上一轮的结果在 admin state（`ticketDirs.purge`）和工单目录视图里。 |
| `superagentStructuredConsent` | `true` | 绑定内容哈希的属主结构化确认闸门（#967 G2/G3），覆盖 `superagent_blueprint_apply`、`superagent_issue_file`、`superagent_rules_apply`、`a2a_member_rules_apply` 四个入口：普通对话回复（如「不要做」）永不放行，必须经浏览器属主在 `/__dsh_a2a/superagent/consent` 显式确认。自 #967 S1 起默认开。没有浏览器属主入口的宿主须显式设为 `false`，沿用旧的时间戳闸门（属主之后的留言）一个版本。 |
| `superagentProgressiveDisclosure` | `false` | #909 S4w。为 `true` 时，在旧工具之外注册单一入口 `a2a`（先 `action: help`，再 `domain`/`action`/`params`），并把它所替代的旧工具（`ticket`、`self`、`network`、`blueprint` 的动作）说明缩成一行别名；旧名仍可调用。某个角色看得到的这类动作不足两个时不给它 `a2a`。每次 `a2a` 调用都由角色守卫按它解析到的旧工具判定，结果也按该旧工具的方式标记对端内容。关闭时不注册、不改任何说明。 |
| `pairReceiverAutoAdmit` | `false` | #838 S2b。可选开关：为 `true` 时，允许接收方浏览器属主在 `POST /__dsh_a2a/pair { action: 'accept', pairId, admit: { canvas, member } }` 确认配对时，将**仅限于成对蓝图已验签 `half.other` 所属**的限定远端成员（`<peerTeam>/<8hex>@<peerFp8>`）自动准入指定既有本机画布，并强制钉选 `ownerKey = half.other.publicKey`、锚定首次接触验签来源 `observedHome`。默认关闭（传 `admit` 返 `403 auto-admit-disabled`；入站待确认阶段永不写画布）。 |
| `superagentMemberSessionResetEnabled` | `false` | #990 第一片。可选开关：控制长跑本机 superagent `member` 成员会话的定期原地重置策略（依赖 `@local/dsh-session-inplace-reset >= 0.13.8`，探测不到或版本过低时 fail-closed 跳过）。默认关闭；未开 `superagentMemberSessionResetExecute` 时仅在 `GET /__dsh_a2a/state` 暴露只读候选判定（`memberSessionReset`）。 |
| `superagentMemberSessionResetExecute` | `false` | #990 第二片。可选开关：开启后（须同时开启 `superagentMemberSessionResetEnabled` 且具备 `@local/dsh-session-inplace-reset >= 0.13.8`）对符合条件的 `member` 候选执行原地重置——重置前在内存保存活跃目标快照、调用 `sessionReset` 前同步复核空闲与队列、重置后冷读物化并用 `goals/create` 重建目标且读回校验，并持久化单会话冷却时间与降级锁存以跨重启生效（`a2a/member-session-reset.json`）；任一步失败即停在原状并记降级、不重试（若重置后目标重建失败，按记录里的 `forkId` 备份手工找回目标）。默认关闭。 |
| `superagentMemberSessionResetLogMiB` | `0` | #990 第一片。按物理会话日志大小触发的阈值（单位 MiB；`0` 关闭，开启最小为 `5`），用于只读候选判定。 |
| `superagentMemberSessionResetMaxAgeHours` | `0` | #990 第一片。按会话运行时长触发的阈值（单位小时；`0` 关闭，开启最小为 `1`），用于只读候选判定。 |
| `superagentIdleUnload` | `true` | #990。为 `true`（默认）时，入网的会话空闲满 `superagentIdleUnloadMinutes` 就睡眠，也就是卸载运行时；团队的总工、观察者、成员和不在任何团队里的会话都一样。离开内存的会话占过的估计够在用内存的一半时，就把那部分腾出来。历史、工单、目标、名字、团队和画布都还在，宿主会话列表里的那一行也在。**以下情形不睡**：正在干活；有回合或属主的定时投递在等它，或它的后台任务、子代理还在跑（子代理被打断、还有没读的输入，也算在跑）；它是本机团队的成员，手上有没结的工单或决策；它欠着回执，或正在托管共享终端（包括打开和关闭的过程）；宿主正自动推进它的目标（目标暂停了、卡住了或因重启停下的，睡着等也一样）；本机有网页正显示它（浏览器冻结了标签页，或电脑睡了超过三分钟，就不算了）。托管会话睡着时，共享终端的 `start` 返回 `unavailable`，不会唤醒它。刚加载也算一次活动。唤醒守卫不论腾出多少内存都不肯再加载的会话永远不睡：列在 `wakeExcludeSessions` 里的；单是日志的 20 倍就达到唤醒预算的（#1525）。**有事找它就叫醒它**，内容在醒来的运行时上只送达一次：别的会话发来的消息或回执、团队交给它的活、属主或队友对它说的话、观察者投的卡（用 `queue` 投的等它的下一个回合）、属主向团队搭建会话提的需求（打开需求线程也算）、属主对它提案的决定、它的节点在等的 PR 有了结果、它等的回执多次提醒仍没来。观察者读它最近的对话不会叫醒它。只是告诉它的事，例如成员向睡着的总工报进展、上面说的决定和 PR 结果，会写到磁盘上（DSH 主目录的 `a2a/kept-words.json`，每个会话留最近 100 条），等它加载好再说，中途重启宿主也不会丢。宿主重启后，入网的会话都睡着，有事才叫醒，挂着属主定时投递的会为它加载（谁从什么时候起睡着，记在 DSH 主目录的 `a2a/asleep.json`）；观察者要等会话再加载过，才又读得到它最近的对话，睡着时才进团队的会话也一样。属主或队友对它说的话最多等 30 秒，回执最多等 10 秒，别的会话发来的消息等到唤醒有结果为止；唤醒失败或更久时，得到的答复与会话没在运行时一样，团队会再次派出它的活。新活先给已加载的成员。唤醒失败时团队健康报 `member-wake-refused`，带原因（#1502）。设为 `false`，或进程环境 `DSH_SUPERAGENT_IDLE_UNLOAD=0`，则已加载的会话都不睡。**两者都要重启宿主才生效。** |
| `superagentIdleUnloadMinutes` | `15` | #990。空闲满多少分钟才睡，范围 1 到 10080（一周）。宿主每五分钟查一次，到点的会话一次全部卸载，所以最多再晚五分钟睡。填范围以外的数时配置校验不通过，宿主不加载本插件。它取代 `superagentIdleUnloadHours`（到 0.8.20 为止默认 `4`），旧键不再读取。 |
| `goalPickup` | `true` | 目标正自己往下转时，被模型一时的故障打断了，本插件替它接回去，用的是宿主自己的「恢复目标」，不往模型里说一句话。断开 2 分钟后试第一次，之后隔 5、15、30 分钟各试一次，再往后每小时一次；试满 10 次就停，前后差不多 7 小时。接回去以后，模型过了 2 分钟还答得出来，那次故障就算过去了，再断从头数。每试一次算目标的一轮。只管会过去的故障（`SERVER`、`TIMEOUT`、`TRANSPORT`、`STREAM_CLOSED`、`EMPTY_RESPONSE`、`RATE_LIMIT`、`PI_AI_ERROR`）；额度用完、被人停下，目标被暂停、换掉、做完了或轮数用完了，都不接。停着的时候属主自己说了话，就交给他：要接着转，发 `/goal resume`。委托、代发（`speaker.via`）、别的会话、定时说的话和后台任务的回话不算，它们那一轮好好做完，马上就接。同一台上的两个会话至少错开 30 秒。连着三轮都停在同一句工具报错上（里面的数字不算），就是缺了什么、再转一轮也没用：目标先歇 15 分钟，再转还是停在那一句就歇 30 分钟，以后每次 60 分钟；中间来了消息，处理完就接着转。连着两轮只登记 `waiting`、没有写文件、发消息或收新输入时，也替它先歇 30 分钟、再是这样 60 分钟，清单写 `why: 'rest'`，一有人说话或来信处理完马上醒且从头数。等着接回的会话不睡，目标歇着的也不睡。属主的清单里写着接到哪一步（`goal.pickup`），每次都在 `a2a/owner-delegates-audit.jsonl` 留一行（`goal-resume`）。设为 `false` 关闭，`a2a_goal_rest` 也就没有了。另外，目标还会自己接着转时，只要有人对它说话，宿主都会在那句话后面补一行提示（`source.kind: 'goal-open'`），告诉模型要停目标就调 `update_goal` 的 `pause`；`goalPickup: false` 时也补。 |
| `goalPickupOnRestart` | `false` | 设为 `true`、`goalPickup` 也开着时，宿主停下那一刻正在转的目标，重启后接着转，没入网的会话也一样：一个一个来，隔 30 秒，内存够才加载。停了超过 6 小时的不接，半小时里第三次重启的也不接（`goal.pickup` 里写 `restart-old`、`restart-twice`）。哪些正在转记在 `a2a/goal-pickup.json`。 |
| `ownerDeputyNeedsOwner` | `[]` | 持 `session.owner-deputy` 的委托带 `speaker.via` 替属主发话时，哪些事仍要属主本人另外点头。非空时拼在宿主写的前置说明后半句；留空时不写后半句。 |
| `desks` | `[]` | 接待台列表（`[{ name, title, folder, provider?, model?, effort? }]`），不写或为空时不开启接待台接口。只看同事发来的当前页与 `folder` 顶层普通 `.md`/`.txt` 使用说明（最多 65,536 字），零工具、无运行时上下文，`desk-` 会话不入网也不进清单（`docs/guides/desk.md`）。 |
| `peers` | `[]` | 本机认识的宿主，写 base URL，两边互相列上。只有列在这里的（直接配对会写上）或 `delegates` 里的、经中继和本机配对的、按钉下的公钥认的（`originClaimPinnedKeys`）、有会话被属主在画布上确认过的、或带着本机所要密钥（`apiKey`）的宿主，才能往这里发话、读会话记录、取留给它的文件；从这里派出去的活，回执按派活时记下的钥匙认，不必列；本机设了 `apiKey` 时仍要带上它（或链路 key），`teamScope` 开着时仍要过画布那一关。被引荐的 peers 从其卡片学习，不算在内。 |
| `delegates` | `[]` | 区域委托：`{ name, url, publicKey }` 发布在卡片上。 |
| `team` | `'dsh'` | 本节点暴露给直连路由的团队名。 |
| `session` | `''` | 调用方标签；`''` 为每个 home 派生稳定的 `dsh-host-<8hex>`。 |
| `agentName` | `'DeepSeek Harness A2A node'` | 卡片上的人类可读名称。 |
| `apiKey` | `''` | 发往 peer 的请求携带的 `X-API-Key`（配了 `linkKeys` 的对端改带链路 key）；非空时同时门禁控制路由和本机对端面（`/a2a/direct`、`/a2a/log`、`/a2a/blob`，链路 key 的接受条件见 `linkKeys`）。为空时对端面只看调用方的签名，并且只答本机认识的宿主（`peers`）。 |
| `rejectProxiedLoopbackControl` | `false` | 启用后，经代理转发的请求不能仅凭回环套接字访问控制面。逐节点启用前，先配置 `apiKey` 并向 CLI 调用方配发 `A2A_KEY`。 |
| `sessionNodes` | `true` | 把主会话暴露为可加入的网络节点。 |
| `wakeExcludeSessions` | `[]` | #990 / #1410 逐席唤醒排除名单（完整会话 ID，或插件显示的短 ID：`session-` 之后的前 8 个字符，没有 `session-` 的 ID（如裸 UUID）取开头 8 个，8 个都是十六进制时才能这样写；导入的会话写 `import-<8 位十六进制>`，或只写这 8 位）。短 ID 不区分大小写；短 ID 不是 8 位十六进制的会话（如 `session-schedule-…`、`webhook-…`）只能写完整 ID。名单中的席位有事也不叫醒，且不会触发 Superagent `router-not-loaded` / `member-not-loaded` 健康提醒卡；为空时默认行为不变。 |
| `sessionLogWarnMiB` | `50` | #990 只读单会话压缩日志体积告警阈值（MiB，`0` 表示关闭）。未归档且活跃/已加载的团队总工/成员会话达到该阈值时在 Superagent 健康体检、提醒卡与横幅上报 `session-log-oversized`，同时在 `NodeOps.status()`、`a2a-net user node status` 与 `/__dsh_a2a/state` 的 `sessionLogs` 中展示（仅 `statSync` 元数据，不读日志正文；已归档或超过 7 天未写入的冷会话不误报）。 |
| `sessionLogTotalWarnMiB` | `100` | #990 只读已加载会话压缩日志总量告警阈值（MiB，`0` 表示关闭）。当宿主上全部已加载会话的压缩日志合计达到该阈值时上报 `session-log-total-oversized`（兜住多个中型长活会话叠加推高堆内存、但单会话未达 `sessionLogWarnMiB` 的场景）。 |
| `wakeMaxConcurrent` | `1` | 同时叫醒几个会话，其余的排队等。设为 `0` 可取消不同会话间的并发限制。 |
| `wakeMemoryBudgetMiB` | `主机内存的 40% 与 V8 堆上限的 75%，取小` | 叫醒前检查的内存上限，以 MiB 向下取整，最少 1 MiB。宿主占的内存（RSS）到了它，或者已用的堆加上这份日志估计要占的到了它、到了 V8 堆上限的 85%（日志先按磁盘大小的 20 倍算；装不下时用数出来的实数：会话不在内存里以后，后台会把它的日志从头数一遍），就先腾出已经离开内存的会话还占着的那部分（估计够在用内存的十分之一时才腾）；仍不够才不叫醒，来找它的一方收到原因和恢复步骤。设为 `0` 关闭检查。`/__dsh_a2a/state` 的 `wakeGuard.recentBlocked` 显示原因。 |
| `parkedFollowupGraceMs` | `60000` | #1416。A2A 跟进在空闲会话的队列里停留超过这个时长后，`GET /__dsh_a2a/state` 会把它列进 `parkedFollowups`（会话、消息 id、有任务号时附任务号、本机首次看到的时间）。宿主只在跟进入队那一刻唤醒会话；宿主退出或 Agent 被释放时正在排队的条目会一直停在队里，没有回合处理，要等别的输入唤醒该会话。控制路由 `POST /__dsh_a2a/followups/resume`（请求体 `{"session":"<完整会话 id>"}`）唤醒该会话，冷会话先经唤醒准入载入，再按队列顺序处理。不会自动唤醒：搁置的条目可能已经过时，是否投递由运维决定。 |
| `seatNames` | `{}` | 按完整本机会话 id（`session-…` 形式，至多 1024 条）保存的人工席位展示名（≤64 字）；拒绝 Cc/Cf 控制/格式字符、行段分隔符、无可见内容的名字，以及形似路由地址的名字（如 `dsh/66abc2cf`、`zone/canvas/x`）。启动配置逐条丢弃非法项并警告，不拖垮插件；属主写入仍整次校验。工作台主人设置中选择会话、输入并显式保存；留空保存清除。即时用于卡面、whoami、CLI teams 和画布，不改标题、句柄或准入；A2A 模型工具携带命名字段会被拒。 |
| `teamScope` | `true` | 团队范围的一个开关（属主 2026-11-18；两个按半拆分的旧键 `teamScopeRouting` / `teamScopeInfo` 已随 #282 T1 移除，配置中若仍保留则启动时忽略并记录一条警告、宿主照常启动，唯一生效的是 `teamScope`）：路由检查调用方与目标是否同队（S3，未声明任何团队的会话没有网络），`a2a_teams` / `a2a_status` / `a2a_probe` 只在已加入团队范围内作答（S5）。`false` 两者一起放开。属主面板改后立即生效。 |
| `peerAllowlist` | `[]` | 非空时，引荐只有在主机匹配某条目时才被接纳（精确 `host[:port]`、裸域名后缀或完整 URL）。种子从不过滤。 |
| `referralLearning` | `true` | `false` 把跟踪集冻结为配置的种子：既不学习也不提供引荐。 |
| `exposureExcerpt` | `'full'` | 卡片发布会话活动摘录的程度：`full`、`masked`（仅形状前缀）或 `off`。标题与句柄始终保留。 |
| `originClaimWindow` | `false` | OriginClaim 过渡窗口，自 #64 第一步起默认关闭：不带信封的投递和会话记录读取按验签失败拒绝。设为 `true` 就对所有连得到本机的重新打开，这类请求重新走调用方门，并计入 `legacyInbound`。 |
| `originClaimUrl` | `''` | 信封 `callerUrl` 的覆盖值（pocket 隧道宿主用）；`''` 自动推导。 |
| `peerPort` | `0` | 给别的宿主和命令行客户端单开的 A2A 端口，DSH 前面的登录就不会把它们一起挡住（[见下](#dsh-前面有登录)）；`0` 不开。 |
| `peerHost` | `'0.0.0.0'` | `peerPort` 开在哪个网卡上。 |
| `originClaimByPeer` | `{}` | #787：把目标 peer（精确 origin 或精确挂载卡片 URL）映射为本机对该 peer 声明的 OriginClaim 卡片地址。空则所有对端仍用全局 `originClaimUrl` / 推导出的卡片地址。不改节点密钥、`linkKeys` 或接收侧 `originClaimAudiences`。非法、带用户信息、非 http(s)、带查询/片段以及冲突的条目会被忽略。文件通道的 `from` 仍写默认卡片 origin（本映射不覆盖）。 |
| `originClaimUnboundWindow` | `false` | OriginClaim 受众绑定过渡窗口，自 #64 第二步起默认关闭：只签发、只接受绑定受众的信封；仅带 v1 未绑定信封的请求按 `unbound-closed` 拒绝。回退或临时兼容可显式设为 `true`（重新同时签发并接受不带受众的旧信封，接受数计入 `unboundInbound`；其中绑定形式在本机未命中的另计 `boundMissInbound`）。 |
| `originClaimPinnedKeys` | `false` | #1477 C-min：已配对宿主的 OriginClaim 用属主确认配对时钉下的 Ed25519 公钥在本机验签，不回取名片，本机回拨不到的已配对宿主也能进来。所称 team 没有配对记录的调用方照旧在线验；已配对的在这里没过就拒，不转在线。热生效：经属主设置面写入（`network: { originClaimPinnedKeys: true }`），设回 `false` 立刻关。开着时，已复核的有效配对也算与本机连通（完整名片、画布管理），从 `peers` 删掉对方断不开，要断开就 unpair 或 revoke 这条配对。见 docs/protocol/delivery-origin-auth-c-min.md。 |
| `canvasLegacyBareMembers` | `true` | #335 迁移窗口：未暂停历史裸成员保持旧推断；暂停槽位永不路由/授权，迁移与观察完成后仅属主裁定关窗。 |
| `originClaimAudiences` | `[]` | 本宿主额外认作信封受众的 origin，用于端口映射或反向代理宿主（对端拨号的 URL 既不是卡片 URL 也不是到达地址）。 |
| `linkKeys` | `{}` | 链路 key（#317）：`{ "<对端 origin>": "<key>" }`。发往该对端的请求改带这把 key；本机对端面（`/a2a/direct`、`/a2a/log`、`/a2a/blob`）只在调用方 OriginClaim 验签通过、且签名者正是该 origin 时接受它（POST 须 Sig3 绑定请求体）；控制路由不接受。用于公网节点与舰队互联而不持有舰队 apiKey，两端配同一把链路 key。 |
| `gateAgentLessCalls` | `'audit'` | 宿主侧（无 agent）路由调用：审计，或 `refuse` 拒绝。 |
| `settlementAuth` | `'observe'` | 结算授权（#114）：`off`、`observe`（记下本会拒绝的，照旧结算）或 `enforce`。 |
| `asyncNudgeDelayMs` | `120000` | 经 `/a2a/direct` 入站、已投递但目标未消费的异步任务，在此延迟后用一行催办重新唤醒目标（目标忙时先让一轮，再升级为排队提示）；`0` 关闭。 |
| `targetQueueCap` | `3` | 本宿主上同一个目标最多排队这么多条目标尚未回应且等回执的任务；再来新投递就可见拒收（`-32009 target-queue-full`，不投递）。本宿主自己记过账的任务的回执、以及 CLI 信箱从不拦；一个画布队算一个目标，只数能接下一条消息的成员手里的；转交出去的任务算新持有人的。被拒的 task id 记为失败，重试要换新 id；转交的任务编号不变，过一会儿再转就行。目标消费本任务后的 final 或目标自己发回执会记 `answeredAt` 并释放名额，即使回执投递失败；行仍欠回执，死信、迟到回执和守恒不变，状态面/画布排队数采用同一口径。`0` 关闭（#224/#253）。 |
| `taskStaleTtlMs` | `86400000` | 欠账任务的 stale TTL（24h）：过期后 pending 行自动转死信（迟到回执仍可结清），再过一周归档。 |
| `dshHome` | `''` | 插件状态所用的 DSH home 目录覆盖（`<home>/a2a/…`）；`''` 解析默认 home。`a2a/plugin.log` 是插件自己的日志，一行一条，因为宿主不把插件的日志写到任何文件；满 5 MiB 改名为 `plugin.log.1`，只留上一份。其中的日志只允许本人读写：POSIX 上文件权限 0600；Windows 不认文件权限位，宿主每次启动给 `<home>/a2a` 设只授当前用户 SID 的 ACL（新文件继承），结果在 `/__dsh_a2a/state` 的 `filePrivacy` 字段（#731）。 |
| `cardTtlMs` / `flushTimeoutMs` / `routeTimeoutMs` | `172800000` / `300000` / `1800000` | 卡片生命周期（48h，每 1/4 周期重签一次）。须为 `100` 到 `8589934591` 之间的整数毫秒（上限即 4 × (2^31 − 1) + 3，约 99.4 天，使 1/4 周期的重签定时器不超出 Node 定时器上限）；不是整数、低于 `100` 或高于 `8589934591` 都会让插件拒绝启动，不会被截短或取整；会话在此窗口内没有最终回复时，回复等待者以占位应答释放（5 分钟）；`a2a_route` 工具的单次调用超时（30 分钟）。 |
| `directSyncBudgetMs` / `superagentA2aPollSeconds` | `15000` / `15` | 向对端的一次请求最多等多久（毫秒，50～120000），直连的同步派单也在内，超过就回 `-32005`；superagent 团队多久看一次自己的信箱（秒，0.05～3600）。 |
| `cardCacheTtlMs` / `cardCacheNegativeTtlMs` / `remoteRowsTtlMs` / `stateColdRowsTtlMs` | `60000` / `30000` / `15000` / `5000` | peer 卡片缓存（命中/未命中）、远端会话行刷新窗口、状态面冷行刷新窗口。 |

示例——一个带种子的通告节点：

```yaml
- id: a2a
  name: '@nelsonlongxiang/dsh-open-a2a-net'
  config:
    announce: true
    peers: ['http://127.0.0.1:41243']
```

### DSH 前面有登录

DSH 只听本机回环地址。前面加一层带密码的代理（开了局域网 PIN 的 dsh-pocket、门户），是给别的机器上的人用的，它把别的宿主也一起挡住：宿主带的是签名，不是密码。链接还在列表里，两个方向却都不通，因为它们读不到本机名片，也就核不了本机签的东西。「主机」页和 `a2a-net doctor`（`own-address-shut`）会说明，并说该怎么办。给 A2A 开一个自己的端口，登录照旧；写进已有的那个 a2a `config` 块：

```yaml
    announce: true
    peerPort: 13080                              # 别的宿主已经在用的那个号
    originClaimUrl: 'http://192.0.2.10:13080'    # 它们 peers 里写的地址
```

- **那里有什么**：本机名片、`/a2a/` 下的全部地址，和命令行客户端问自己家的那几个（`/__dsh_a2a/cli-deposit`、`/__dsh_a2a/cli-receipt-read`、`a2a-net user pair` 的配对）。它们照旧各自核对来的是谁。其余控制地址只接带着属主委托的请求；本机设了 `apiKey` 时，带着这个密钥的也接，不限范围的委托则要两样都带。对别的一律 404，从本机打来的也一样。浏览器里登没登录，在这个端口上都不算数，和委托、密钥一起带来也一样。页面在那里对谁都没有，仍在登录后面。
- **用哪个号**：最好让 A2A 接用别的宿主 `peers` 里已有的那个，登录换一个新号，别的宿主就一处都不用改。登录让出来之前，本机每 5 秒再试一次（`peer-port-shut`）。
- **别的机器上的命令行客户端**：把这个端口当 `A2A_HOME`（CLI v0.8.26 起）。`route`、`receipt`、`inbox`、`file` 和续期凭客户端自己的签名（本机设了 `apiKey` 时，`route`、`receipt`、`file` 还要带上它）；第一次 `publish`、`status`、`teams`、`tasks`、`doctor` 和 `user …` 凭属主委托（用 `a2a-net user pair` 申请，属主在本机的工作台上放行），或凭控制密钥。只看本机状态的程序申请 `a2a-net user pair --scope state.read` 就够：在那里读得到状态、网络检查和版本，什么都改不了。
- 和 DSH 一样是明文 HTTP；跨网络用时在它前面放 TLS，不要加密码。

## 退出语义（有界的陈旧期）

`leave` 是按会话、按宿主的动作（`POST /__dsh_a2a/leave`，控制路由）：在本地移除加入意图并卸载节点，同时把该会话移出全部画布队（旧式裸句柄槽位记为 suspended）；本机发布的卡片里 `sessionTeams` 立刻不再列出它。**没有全网撤销广播**——peers 会继续列出该团队，直到它们缓存的本节点卡片刷新（对端自己的 `cardCacheTtlMs`，默认 60s；`sessionTeams` 是未签名的现读字段，不受卡片自身 48h TTL 约束），这段时间内的入站投递会诚实失败（宿主已不再解析该团队）。这个上界只在本节点仍可达时成立：若 peer 此后读不到本节点的卡片，会在 `cardCacheNegativeTtlMs`（默认 30s）窗口内沿用旧卡并重试，最迟留到旧卡自身的到期（默认 48h，行标记为 unreachable）。正式的撤销广播协议记录在上游笔记 `2026-08-27-a2a-leave-no-revocation-broadcast.md`（提案）。

## 信任模型

卡片经 Ed25519 签名且会过期；签名核心只含 `name`、`session`、`team`、`capabilities`、`expiresAt` 与区域委托记录 `records`。卡片上的 `peers` 引荐、`sessionTeams` 列表、`canvasOrg`、`lanIp` 与 `version` 未签名、每次现读——后两项让运维无需逐台登录即可核对每个舰队节点实际运行的构建。若某引荐 URL 自身的取卡刚证明它提供的是本节点的卡片（或某个已跟踪 peer 的另一种地址写法），该 URL 会被记住 6 小时，窗口内再次被引荐时直接忽略，不会在 peer store 里反复闪现。

每个 `/__dsh_a2a/*` 控制路由（读也算）在配置了 `apiKey` 时都要求之（`X-API-Key` 头，非浏览器客户端也可用 `api_key` 查询参数；常数时间比较）。密钥为空时只信任 loopback socket；`Sec-Fetch-Site` 头只能否决、不能授权（跨站页面即使在 loopback 上也会被拒），带 `X-Forwarded-For`、`Forwarded` 或 `X-Real-IP` 的请求同样不享受 loopback 信任（经本机反向代理或隧道进来的远端调用方不能借此免密钥）。密钥为空时，DSH 宿主自己已登录的浏览器主人无论从哪个地址访问也受信任（#783）：由宿主 Connection 的 `admit` 对原始请求校验浏览器登录与 Host/Origin 栅栏（`--trusted-host`），且只认宿主的浏览器主人 Peer，因此工作台可放在 Tailscale Serve、Caddy、nginx 等反向代理之后使用。本插件自身不信任任何代理头，跨站否决照旧，宿主不提供该 Connection 服务时拒绝（fail-closed）。配置了 `apiKey` 时，同一宿主浏览器主人也无需密钥即可访问（#790）：面板自身的请求不带密钥，否则配了 key 的宿主上已登录的浏览器读不到面板。CLI、API 与对端仍必须带密钥，配了 key 时仅凭 loopback 不够。把监听器暴露到 loopback 之外前请先设置 `apiKey`。

| 控制路由 | 用途 |
| --- | --- |
| `GET /__dsh_a2a/state` | 面板与工作台轮询的状态面（会话、画布、peers、远端行、活动、账本）。因空闲被卸载的会话在这里保留 `name`、`preset`、`workspace`，`live` 为 `false`，并带 `asleepSince`（毫秒）。已加载的入网会话从第一次空闲检查起带 `awake`：最近一次检查（每五分钟一次）为什么没有卸载它（`open-tickets`、`open-in-page`、`goal-active` 等；空表示轮到它就卸载）。工作台显示这两项。 |
| `POST /__dsh_a2a/open-in-page` | 本机的网页打开一个会话时马上报、之后每 10 秒报一次它正显示的会话：请求体 `{ "sessions": ["session-…"] }`。三分钟内报过的已加载会话不会因空闲被卸载。 |
| `POST /__dsh_a2a/join` · `/leave` | 加入或退出一个会话节点；没载入的会话也能直接加入，`GET /__dsh_a2a/join` 列出它们。 |
| `/__dsh_a2a/canvas` · `/canvas-layout` | 画布队伍（create/remove/add-member/remove-member，另有 `set-label`（#953：队伍的显示名，属主委托或浏览器登录；队名仍是地址）与属主的 confirm-member / restore-suspended / delete-suspended / cli-home-options）与规划板布局。 |
| `POST /__dsh_a2a/dispatch` | 工作台快速派单到一个团队。 |
| `POST /__dsh_a2a/tasks/abandon` · `/tasks/cancel` | 从调用方一侧结清一个欠账任务（cancel 还会尽力向目标转达停止通知：本机目标直接 steer，远端目标经 wire 投递，卡片声明 `queuedTaskCancellation` 时另带 `cancel_task_id` 撤回队列中的原任务；回复里带 `steered`、`removed`）；该行落入 `archived[]`。 |
| `POST /__dsh_a2a/followups/resume` | #1416。唤醒下一回合队列里有搁置 A2A 跟进的会话（`GET /__dsh_a2a/state` 的 `parkedFollowups` 会列出）：请求体 `{"session":"<完整会话 id>"}`；冷会话先经唤醒准入载入。把队尾那一条按原 id 重新入队，驱动器就按顺序处理整个队列；回复里带 `woken` 和 `parked` 的 id。正在运行的会话（409 `followups-resume-running`）、已归档的、宿主载入不了的会话会被拒绝，并给出下一步。 |
| `POST /__dsh_a2a/request-recovery` | 仅登录的浏览器属主可为一份已核账的旧请求签发／撤销精确许可；绑定原尝试、原文、发送身份和接收会话，不建立长期成员关系。见[单请求恢复契约](docs/design/superagent-outbound-requests.md#one-request-continuation-for-reconciled-legacy-failures)。 |
| `POST /__dsh_a2a/receipt-capacity/void` | 仅属主可作废占着回执保护名额的孤儿任务投递：已登录的属主浏览器，或在已通过控制面鉴权的请求上带不带 scope 的属主代理令牌（带 scope 的拒绝）。请求体（`{task_ids, reason}`，taskId 取自状态面 `receiptCapacity.holders`）；只作废此刻仍是孤儿的投递，每条作废留审计。这一关（欠回执 + 保留投递，上限 TASK_CAP 64）不是 `deliveryCapacity`。见[路由记账](docs/protocol/route-bookkeeping-observation.md)。 |
| `GET`/`POST /__dsh_a2a/superagent` | 未配 `superagent: false` 时：引擎状态（线程、决定、回复、带阶段的工单、绑定的画布及绑定问题），以及属主操作 `settings`（绑定 `canvas` 与 `router`） · `sync-github-allowed`（把仓库有推送权限的协作者加入 `allowed.github`，需要界面登录；`settings` 里的 `sources.github` 与 `github: { repos, intake }` 让 GitHub Issue 成为需求来源，同样需要界面登录）· `request`（工作台 Source）· `serve`（按画布 id 为其他主机的团队服务）· `stop` · `retry`。 |
| `GET /__dsh_a2a/superagent/members` | 未配 `superagent: false` 时：轻量成员读口（可选 `?teamId=`），只返回本队成员 `{ teamId, canvas, router, members }`（每条含 `sessionId`、`name`、`role`、`loaded`，以及可选 `seatId`、`remote`、`repo`、`tip`），不带工单、报告、线程或活动，也不混入仅在 `serves.members` 中为其他宿主团队服务的本地会话；鉴权与 `GET /__dsh_a2a/superagent` 一致（控制授权及 `team.read` 属主委托）。 |
| `GET /__dsh_a2a/superagent/assistant-calls` | 未配 `superagent: false` 时：本团队助理的 `a2a_user` 调用，最新的在前（可选 `?teamId=` 与 `?limit=1..200`），返回 `{ ok, team, calls }`，每条是 `{ at, session, command, target, argsDigest }`。只列本团队的调用（节点的审计是各团队共用的一份），不含参数（参数本来就不保存）。鉴权与 `GET /__dsh_a2a/superagent/members` 相同：控制密钥或 `team.read` 委托。 |
| `GET /__dsh_a2a/superagent/assistant-scope` | 未配 `superagent: false` 时：本团队的助理权限（可选 `?teamId=`），返回 `{ ok, scope, active, commands }`，供属主的设置页使用。只认属主的浏览器登录：控制密钥或属主委托都被拒。保存走 `POST /__dsh_a2a/superagent` 的 `settings`，同样要这个登录。 |
| `GET /__dsh_a2a/superagent/diagnostics` | 仅浏览器属主可读。返回宿主活会话数、插件解析转录缓存保留文本的 UTF-8 字节估算和已提交团队历史文件大小之和。查询租约标为 `未采集`。字节估算不含宿主缓存或实际堆大小。 |
| `GET /__dsh_a2a/superagent/ticket-dirs` | 仅浏览器属主可读，只读（#1420）。在每个在线席位的 cwd 和每个派单时记下的工作区下，按名字列出以 32 位工单号命名的工作目录，只看一层：`<根>/<工单号>`、`<根>/.worktrees/<工单号>`、`<根>/<子目录>/.worktrees/<工单号>` 和 `<根>/a2a-tickets/<年-月>/<工单号>`。每行标为 `open`、`ended`（本机团队已结的工单，或状态保留归档里的工单）或 `unknown`。返回 `roots`、覆盖全部行的 `counts`，以及按路径排序的 `rows`；`rows` 最多 `limit` 行（1–5000，默认 500），超出时 `truncated` 为真。 |
| `GET`/`POST /__dsh_a2a/superagent/decisions` | 未配 `superagent: false` 时：本实例各团队等属主决定的决策卡；POST `{ id, how: 'approve' \| 'choose', option?, note?, files?, teamId? }` 作出决定；`files` 是为该卡团队暂存好的 `[A2A file] v1` 引用行。主机有登录时需要界面登录。 |
| `GET`/`POST /__dsh_a2a/superagent/deliverables` | 第1步候选：GET `?teamId=` 读本队最终交付台账及未决声明冲突，需控制授权；已呈现的属主代理凭证必须验证（显式 scope 为 `team.read`），无效凭证不回落浏览器授权。POST `{ teamId?, id, score, reason?, feedback? }` 以浏览器属主或有效属主代理证明写入整数 1–5 分（需要显式 scope `deliverable.score`；未限定 scope 的旧代理凭证不能评分，以免智能体给自己的团队打分），写前留审计意图；仅控制密钥不能评分。完整最终工单号是真实编号，也接受当前唯一的显示简称；未知队伍、编号或歧义简称拒绝。成功拆分出现交付声明冲突时，仅当前路由员可通过带 `purpose=result` 和 `deliverable` 的 `superagent_reply` 提交有限整合。单成员整合须等正式结果送达后才可读取与评分；多成员整合在 R5 归属合同裁定前仍待处理。本说明仅描述候选，不代表功能已部署。 |
| `GET /__dsh_a2a/superagent/models` | 未配 `superagent: false` 时：团队设置用的 DSH 模型目录（读不到时页面允许手填） |
| `GET /__dsh_a2a/superagent/decisions/file` | 未配 `superagent: false` 时：`?card=&sha256=&teamId=`：下载某张卡上的文件（发起方附的，或随决定附的），文件通道保留期内（24 小时）有效。主机有登录时需要界面登录。 |
| `POST /__dsh_a2a/superagent/peer-channels` | 仅限浏览器属主。列出队内交流授权、查看指定工单的通信审计，或撤销指定授权。POST { teamId?, op: list / audit / revoke, id?, reason? }。 |
| `GET`/`POST /__dsh_a2a/superagent/teams` | 未配 `superagent: false` 时：本实例的团队；POST `{ canvas, router }` 新增一个。列表也含已建链实例公布的团队，POST `{ action: 'send', address, session, text }` 以该会话的身份发需求（设计 M9）。`/__dsh_a2a/superagent` 的 POST 体 `teamId` 或 GET 的 `?teamId=` 按 id 选团队（设计 M3）。 |
| `GET`/`POST /__dsh_a2a/owner-delegates` | 控制 API 的 user 范畴：属主代理凭证。GET 列出（不含令牌）。POST `{ action: 'issue', name, days }` 签发一个并只返回一次令牌（仅浏览器属主）；`{ action: 'revoke', id }` 吊销（浏览器里登录的属主，工作台的委托清单里每条有效的都有「吊销」；或没有限定范围的委托；限定了范围的委托连自己也吊销不了，命令行：`a2a-net user revoke <id> --home <宿主>`）。有效代理凭证放在 `X-DSH-Owner-Delegate` 头里、与控制密钥同发，可在决策卡、规则等只归属主的操作上代替浏览器属主；每次使用追加到 `a2a/owner-delegates-audit.jsonl`。#933：GET 另列出待处理的终端配对（不含密钥与令牌），`owner` 写来问的是不是浏览器里登录的属主；POST `{ action: 'pair-approve' | 'pair-deny', id }` 允许或拒绝一个配对（仅浏览器属主，属主代理不可代行），允许只作标记，代理凭证在终端凭密钥领取时才签发，令牌只交一次；允许后未领取（过期或节点重启）不留任何凭证。 |
| `POST /__dsh_a2a/owner-delegates/pair` | #933 终端配对（`user pair`）：`{ action: 'start', name, days }` 返回短码、轮询密钥与 10 分钟有效期；`{ action: 'poll', id, secret }` 返回 waiting / approved（此时签发，只此一次带令牌）/ retry（签发失败，配对仍为已允许）/ denied / expired / not-found（未知 id 与错误密钥同答）。不经控制路由、不需凭证；限制为同时待处理至多 3 个、按来源地址限频、属主核对短码后在工作台允许。回复不缓存。 |
| `GET /__dsh_a2a/user/sessions` | #951 S1，user 范畴的会话列表：本节点在线与已加入的会话，含 joined、live、archived、角色、状态与排队条数 `queued`（没加载的会话有话等着时也写；`?team=` 只留一个画布团队），以及别的机器报来的会话。每行都写明 `harness`、`machine`、`state`（在干活的，知道从什么时候开始就带 `since`；本节点的会话另带 `activeAt`，是它最近一次有动静的时间：日志里多一行，或者答复又来了一小段），`said` 是这个会话最后说的话。停了的（`stopped`）写明 `why`：`dialog`（这一轮停在那里等人回答；Claude Code 的窗口里弹着「让不让做」的框时，会话自己两分钟没有动静才算，因为问的可能是它的帮手，它自己还在干活；框挂满十分钟的，不管算不算停，都带 `dialogSince`，毫秒，是框弹出来的时刻）、`error`（最后一轮断了，还没有开始新的一轮），报来的会话还有 `limit`（账号的用量暂时用完了；它的程序说过几时恢复的，带 `until`，毫秒）和 `exited`（窗口关了，或者程序已经结束：那台机器上由人在窗口里开过的 Claude Code、Antigravity 会话，最近两周里动过的都留在清单上，每个用户目录至多 30 个；那边的程序见过它开着、关掉以后又没再动过的，带 `closedAt`，毫秒，是关掉的时刻；脚本跑的和 Claude 桌面应用里的不报；程序被强行结束的 Claude Code 会话不论这几条都报，直到它留在 `~/.claude/sessions` 的那份文件被清掉）。`waiting` 是它等人答复的事：`what`、`since`，说过最晚哪天的带 `by`；在页上的哪里，报来的写 `seq`，本节点的写 `call`（问话的那次工具调用，DSH 说得出才有）；本节点可当场答的提问（`ask_user_question` 与 `plan-review`，批准工具用的不算）另带 `key`、`questions`（`id`、`question`、`header`、`detail`、`options`、`multiSelect`、`cut`），在 `run_code` 里问的还带 `until`（这次调用到时的时间戳）。别的机器上的 Claude Code、Antigravity、Codex 会话问的选择题，能在这里答的也带 `key` 和 `questions`：窗口里照样能答，谁先答算谁的（那台机器上要准备什么，见 `src/skill/references/cli.md`）；Codex 问了不等人，接着做，可能又问，它没给选项的题不带 `options`。本节点的会话直接用文字问完、就此结束一轮的，不在其中，所以 `waiting` 空着不等于它没有在等人。`failed` 只有本节点的会话有，写这一轮怎么断的：`code`（宿主给这个错误的代码，没有就写 `error`；这一轮里有一次答复说到模型的上限、被截断了，写 `max-tokens`；一轮做到一半宿主停了写 `interrupted`）、`at`，还有 `after`，是那一轮里最后一次对它说的话的 `seq`，离日志末尾太远的不写。`goal`（只有本节点的会话有，没设目标的不写；没加载、宿主的名单上又还没说的，写 `goalUnread: true`：可能有，先问清楚再设新的）写它的目标走到哪了：`state` 是 `active`（自己在往下转）或 `stopped`（停了），停了的带 `why`：`paused`（暂停了，要人来恢复）、`disarmed`（宿主重启过、会话睡过、上一轮出错或被人停过，之后没人说继续；说一声「继续」就接着转）、`blocked`（会话说它卡住了）、`round-limit`（轮数用完了）、`complete`（做完了）；另有 `rounds`、`maxRounds` 和 `id`。被模型一时的故障打断的还有 `pickup`（见 `goalPickup`）：`times` 是上次好好做完一轮之后接回过几次，`at` 是最近一次的时间，`next` 是下次几点再接，`over: true` 是不再接了；宿主重启而停的也有它，另带 `why`：`restart`（等着接），或 `restart-old`、`restart-twice`（不接，见 `goalPickupOnRestart`）。`state` 是 `active` 而 `pickup` 带着 `why` 的只是歇着，`next` 是几点再转下一轮：`rest` 是模型自己让它歇的（见 `a2a_goal_rest`），`same-error` 是连着几轮都停在同一句工具报错上（见 `goalPickup`）。和 `sessions` 并列的 `outside`（`{ total, goals: [{ id, name, state, goal }] }`，带 `?team=` 时不写）说的是本节点没入网、也没归档的会话：有几个，其中目标没做完的是哪几个。两处都不写目标的内容（会话自己最新的一页上有，`outside` 里的只在加载着时有），也不为此加载会话：没加载的照宿主自己的列表上次说的写，那份列表一分钟在后台读一次。`clicks`（带 `?team=` 时不写）是只有属主在本节点的页面上点一下才能定的事：`{ id, kind, name, since, until, link }`，`kind` 是 `terminal`（一个程序来要委托，另带 `code`、`days` 和 `scope`，`['*']` 是没有限定）或 `host`（另一台宿主来配对）；`link` 是本节点上的路径，打开就停在那一行，没登录的先去登录再回来。`name` 是对方自己报的，谁都能来要，要核对的是短码。代理凭证另有 `session.read` 才看得到 `said`、`waiting`、`unanswered`、`outside` 和 `clicks`。本节点日志很大的会话带 `wake`（第一次列出之后稍等一会儿才有）：`{ takes, limit }`，单位 MiB，是加载它要占多少内存、本节点一共让会话占多少：要占的到了这个数，它睡下之后就既加载不了、也没法原地清空（`user/session/reset`），所以要赶在那之前清空。`unanswered`（`{ what, at }`）只有本节点的会话有，说明它最近一次问了、没人答、它自己往下做了（属主自己点「停」弄断的不算）；下一次有人说话或它再问一次即消去。每行的 `can` 写明现在能对它做什么：`read` 读一页、`files` 看它文件夹里的文件（别的机器的会话，要那边的上报程序肯给）、`say` 说一句、`image` 说的时候带图、`goal` 由那台机器的上报程序替它立常设目标（限经 `codex queue` 的 Windows／macOS Codex 与 Mac 窗口代打的 Claude Code／Antigravity；行上带同形状的 `goal: { state, why?, rounds, maxRounds }`，正文不上清单、不进 `goals.json`）、`via` 替属主代发（只对范围里写明 `session.owner-deputy` 的委托、在本节点的会话行上写）、`stop` 停下这一轮、`model` 选模型；别的机器的会话另有 `steer`（说的话能插进手上这一轮）、`queue`（能排着，等这一轮完了再读）和 `lets`（属主能把它开给一个智能体说话，见 `user/session/lets`；现在开给了谁写在行上 `opened`：`[{ id, name, at, by }]`，要有 `session.read` 才看得到）。没有 `steer`、`stop`、`model` 或 `lets` 时，`cannot: { steer?, stop?, model?, lets? }` 写明原因：`mute` 的那几种、`no-entry`（那个程序没留这样的入口；选模型只有在窗口里开着的 Claude Code 有）、`no-server`（这个 Codex 窗口没接在它们共用的后台服务上）、`older`（那边的 a2a-net 是旧版）、`dialog`（那里弹着一道题）、`ambiguous` 或 `lost`。别的机器的会话，属主的话能打进它在那边的窗口时才有 `say`（见下面的 `prompt`）；不能时 `mute` 写明原因：`off`（那台机器上没开）、`window`（它不在认得的窗口里，认得的是 Mac 的「终端」、tmux 和 Windows 的控制台窗口）、`access`（那台 Mac 的「终端」不答这个程序：屏幕上有 macOS 的框在等人点，或者没让它控制；Windows 上可能是那个窗口归管理员）、`dialog`（窗口里弹着题或开着选单：`can` 暂不给 `say`、`image`、`steer`、`queue`、`stop`，可答的选择题照常走 `session/answer`，关掉后下一次上报恢复；Claude Code 弹着「让不让做」的框时不写 `mute`：属主说的话在那台机器上先留着，框没了再打进去，只是不给 `rename` 和 `stop`；Windows 上话打不进窗口的会话，算停了以后照旧写 `mute`）、`exited`（窗口关了：记录照样能看，文件照样能看，还排着的话照样能撤）。会话自己没在干活、排着的话却满三分钟还进不去的，行上带 `stuck`：`{ since, why }`，`since`（毫秒）是从几时起进不去的，`why` 同它最新一页上 `queued` 里写的。Claude Code 在窗口里的会话，开着的和刚关掉的都算，在那里已经不先问的带 `skipped: true`。从这里在那台机器上开的会话（`user/session/open`）不在窗口里：它有 `say`、`queue` 和 `stop`，行上另有 `asksFirst`（动手前先不先问；`asksSince` 是 `{ at, by }`，几时起这样、谁选的；能改的，`can` 里有 `asks`，见 `user/session/asks`）和 `queued`；有 `session.read` 的还看得到 `folder`，和 `asks`：它问能不能做的事（`key`、`at`、`kind`、`title`、`command`、`changes`、`options`，截短了的带 `cut`），用 `user/session/answer` 答。`say` 和 `mute` 都没有，就是那台机器现在问不到，或者那边的程序还是旧的。列表外层的 `machine` 是本节点所在的机器。本节点的会话和别处报来的各至多 200 个（超出时 `truncated`），新的在前；报来的超出时，先留在等属主的和停了的，窗口关了的最先让位。需要控制密钥加上属主（`X-DSH-Owner-Delegate` 里的代理凭证，或浏览器登录）：只有密钥为 401，代理凭证无效为 403。回答前先写一行审计；审计写不进去为 503。 |
| `POST /__dsh_a2a/user/sessions` | 不跑 DSH 的机器报它上面的会话在做什么（`a2a-net user report`）：`{ machine: { id, name }, home, sessions }`，整份替换那里上一次报的。`home` 是一个家目录的编号：一台机器可以有几个，比如 Windows 和它里面的 Linux。不合格的会话单独去掉，在答复的 `left: [{ at, field }]` 里写明。15 分钟没有再报，它的行就写 `lost`。能开会话的（`--open`）另报 `opens`（那里有哪几家可开）和 `folders`；肯给文件的（`--files`）在会话上写 `files: true`。会话上的 `ways: { steer?, queue?, stop?, recall?, model?, asks? }` 逐样写能（`true`）还是不能（一个词的原因）。`lets: [{ session, id, name, at, by }]` 是那里现在开给智能体说话的会话（旧版没有这一项）；答复里的 `close: [{ session, agent, at }]` 是要它先关上的。每台机器最近一次的报告存在 `a2a/machine-reports.json`，只有本节点自己的用户读得到：里面有它的会话最后说的话、在等什么，和它们问能不能做的命令与文件改动。和列表一样需要控制密钥加上属主（代理凭证的范围是 `session.report`）；只出现在属主的列表里，`opens` 和 `folders` 出现在 `GET /__dsh_a2a/user/session/open` 里。默认上报 Claude Code 与 Antigravity（`agy`）；加 `--sources claude-code,antigravity,codex,pi-web` 可一并上报 Codex 与 Pi Web（默认只读，仅出看得见的用户/助手正文）。在 Windows 上配合 `--interval` 加 `--send-to claude-code,codex,pi-web`，属主就能对这几种会话说话。Claude Code 的，和 Mac 上一样打进它的控制台窗口：在那边就是用户本人的话，可以带图，也停得了它手上的一轮。后面带一行「（本人从网页发来）」；每个浏览器要在那台机器的屏幕上为此点一次「允许」；放一个 `no-typing` 文件就停。另外两种走程序自己的入口（行上带 `delivery: 'native'`，仅文字、不收图；Codex 需用 `A2A_CODEX_BIN` 指定支持 `queue` 的可执行文件绝对路径）。打不进窗口的 Claude Code 会话（桌面版的、编辑器里的、窗口归管理员的）也走入口：话进它的收件箱，记成「另一个会话说的」，不当作用户亲口批准，要批准的事须到那个窗口里办，有的还要先在那里点收（`until: 'click'`）。macOS 上用同一个上报程序，加 `--interval 30 --sources codex --send-to codex`，用 `A2A_CODEX_BIN` 指定可信的 `codex` 可执行文件绝对路径。先在 Mac 登录 Codex，首次发送时核对网页和 Mac 弹窗里的四个字母。macOS 与 Windows 一样，连着 Codex 共用后台服务（0.180.0 起）的会话支持中途插话与停轮，未连上的退回排队（`cannot: no-server`）；未登录时只读。Pi Web 在 Windows 以外只读。Codex 通过命令行参数收取文字，本机其他进程可能短暂看到内容。若两台在线机器报出同一会话号，行上标 `ambiguous: true` 且不给 `read`/`files`/`say`/`image`，送话或传图返 409 `ambiguous-session`，读页、看文件返 404 `not-readable`。详见 [cli.md](src/skill/references/cli.md)。 |
| `GET`/`POST /__dsh_a2a/user/sessions/asked` | 上面这台机器自己不开端口，就在这里等人来问：GET `?machine=<id>&home=<编号>` 至多等 25 秒，有人打开它的某个会话就回 `{ ask: { id, session, before?, after?, limit, chars, skip?, said? } }`；它在本机读好那一页，POST `{ ask: <id>, page }` 送回来。带 `&for=say` 等的是属主要说给会话的话：`{ ask: { id, session, text, mode, request_id, browser: { mark, name }, images?: [{ image, type, bytes, sha256 }] } }`，结果用 POST `{ ask: <id>, said }` 告诉本节点；里面点了名的图，这一问还没答完时用 GET `&image=<号>&from=<已经有了多少字节>` 按顺序一段一段来取，一段至多 512 KiB；别的时候是 404 `image-gone`。带 `&for=does` 等的是属主要它做的事，多半是对从这里开的会话：`{ ask: { id, does, request?, browser? } }`，`does` 是 `{ do: 'open', harness, folder, asksFirst, name?, model?, effort? }`、`{ do: 'stop', session }`、`{ do: 'asks', session, asksFirst, speaker }`、`{ do: 'answer', session, key, option }`，或者答窗口里的会话问的事 `{ do: 'answer', session, key, answers }`，结果用 POST `{ ask: <id>, did }` 告诉本节点：`{ ok: true }` 带 `id`、`stopped`（连同 `why`、`command`、`resumed`，意思同 `user/session/stop` 的答复）或 `taken`，或者 `{ ok: false, code }`，有原因的带 `why`；那台屏幕上正在问要不要放行这个浏览器时另带 `confirm`。带 `&for=file` 等的是会话的文件：`{ ask: { id, session, file: { path, at?, beyond, look?: true, range?, had?, from?, to?, version? } } }`。带 `look` 的，说那个路径上有什么（`{ ask: <id>, shown, beyond }`）；不带的，给文件的情况和一段字节：`range` 要的那段的开头，或者从 `from` 到 `to` 之前，一段至多 256 KiB（`{ ask: <id>, file, beyond, from, data }`，`data` 是 base64）。问里的 `beyond` 说会话从别处交出来的文件能不能给，答里的说这一个就是；不给的回 `{ ask: <id>, refused: { code, error } }`。几样都只经过本节点的内存，不落盘。`a2a-net user report --interval` 会自己做这件事，送话要加 `--say` 或 `--open`，给文件要加 `--files`，答窗口里问的事、停下窗口里的一轮要加 `--say`（或 `--send-to`），最后这一样里别的几种要加 `--open`。凭证同上一行；这两行的请求体都可以压缩了送（`Content-Encoding: gzip`）。 |
| `GET /__dsh_a2a/user/teams` | 属主鉴权并审计，给浏览器属主或带 `session.list` 的委托：本宿主的普通画布队和队里有谁，`{ teams: [{ name, team, label?, members: [{ handle, name, session?, harness?, machine?: { id, name }, joined, live }] }] }`。根队和 superagent 的队不在里面。`team` 是整队的地址，`handle` 是一位成员的地址；成员照加进来的先后排。`session`、`machine` 就是这位成员在 `GET /user/sessions` 里的会话号和机器：本宿主的会话总有；家在这里的 Claude Code、Codex 命令行，要它的客户端报过自己在哪个会话里、那个会话又在清单上才有；别的宿主的成员两样都没有。`joined`：在网络里；`live`：在本宿主加载着，或者它的宿主说它够得着。 |
| `GET /__dsh_a2a/user/team` | 属主鉴权并审计，给浏览器属主或带 `session.read` 的委托：其中一队里说过的话和后来怎样，`?name=&after=&limit=`（至多 128，不写是 50）：`{ seq, messages: [{ seq, task, said?, at, from: { handle?, name, kind: 'agent'|'host'|'owner', unproved? }, to: { handle, name }, text, cut?, state, why?, taken_at?, done_at?, receipt?: { text, cut?, at } }] }`，最近变动的排在最后。里面是任何人发给整队的，和一位成员发给另一位的；两位成员都在别的宿主上时，他们之间的话不经过这里。名字没人证明得了的写 `unproved: true`：这样一句寄给整队的照列，不带 `handle`；寄给一位成员的不列。`state`：还没读是 `waiting`，读了是 `taken`，有了答复（当场答的，或者回执到了）是 `done`，不会再有下文是 `dead`，`why` 写明怎么停的（`cancelled`、`abandoned`、`evicted`、`failed`、`no-receipt`）。一条后来变了就换一个新的 `seq` 再给一次：把答复里的 `seq` 当 `after` 传回来，按 `task` 合并；刚刚变的那条可能给两次。带 `after` 而没有新东西的那次不写审计。`kind: 'host'` 是从宿主的工作台或脚本发来的。`text` 在原话还留着时给整句，至多 16,000 字，命令行客户端的信箱里至多 4,000 字（最久留 72 小时），之后只有第一行并带 `cut: true`；回执给前 200 字。能往回看多久，照任务台账和它的归档（各 64 条）。别的宿主上的成员读没读，要等它的答复才知道。 |
| `POST /__dsh_a2a/user/team/say` · `GET /__dsh_a2a/user/team/said` · `POST /__dsh_a2a/user/team/recall` | 属主鉴权并审计：属主的一句话送给队里点到名的几位。`say` 收 `{ team, to: [handle…], text, request_id, speaker, mode?: 'steer'|'queue', browser? }`（浏览器属主，或带 `session.owner-voice` 的委托；`speaker` 是属主本人，不带 `via`），答 `{ id, sent: [{ to, name, task, state? }], failed: [{ to, name, code, error, home?, confirm?, why?, next? }] }`。点到的每位各有自己的号 `task`，没点到的不叫醒：会话照 `user/session/prompt` 那样收（别的机器上的会话要带 `browser`），记录里的 `source.request_id` 就是这个 `task`；没有这种会话的命令行客户端进它的信箱，发件人写本宿主，至多 4,000 字（`too-long`）。家在别的宿主上的成员答 `other-host` 并带 `home`，去那台说。名字不在队里的，整句都不发，409 `not-in-team`，`unknown` 写是哪几个。`state: 'unsure'` 是可能已经到了，不再重送；`failed` 的一定没送到（`confirm`、`why`、`next` 和 `user/session/prompt` 的一样）；同一个 `request_id` 再来只补 `failed` 的，换了话或换了人是 409 `request-id-conflict`。本宿主写不下「告诉了谁」时谁也不告诉：503 `not-kept`。`said?id=`（`session.read`，同一个委托）答 `{ id, team, at, members: [{ to, name, task, state, why?, taken_at?, done_at?, receipt? }] }`：`waiting` 没读、`taken` 读了、`done` 读到它的那一轮做完了或信箱的回执到了、`dead` 收回了、`failed`、`unsure`（会话或信箱里找不到这句了、那台现在读不到，或者谁也说不准）；已经知道读了、做完了的，不会再退回去。`recall` 收 `{ id, to?, speaker, browser? }`，答 `{ id, members: [{ to, name, recalled, why? }] }`，`why` 是 `read`、`done`、`gone` 或 `unsure`。在 `user/team` 里这句话每位一条，带 `said: <id>` 和 `from.kind: 'owner'`，没送到的写 `dead`、`why: 'failed'`，写的是上一次问 `said` 时的样子。说过的话留 72 小时、至多 256 句，文件只有宿主的用户能读。 |
| `GET /__dsh_a2a/user/session` | #951 S1：读一页会话转录，`?id=&before=&limit=&chars=&lines=`（条目带序号；`before` 向前翻页，`stale` 表示日志在游标下变过；`chars` 至多 4000；带 `lines=keep` 时正文保留换行和缩进，这一页也写明 `lines: "keep"`，不带时每段正文压成一行；剪过的条目带 `cut: true`，`seq` 是它在日志里的位置）。带 `format=events` 时连中间的步骤一起给：`events` 从旧到新，有 `user/message`、`assistant/message`（文字、想法、工具调用）和 `tool/result`，形状同 DSH 日志，别家 harness 的会话也拆成这三种（在 Claude Code 窗口里打的命令和给 shell 的行，照打的样子算他说的话，带 `source.command: true`：`/model`、`!ls`；程序回的几行算 `host`）；`user/message` 的 `source.kind` 是从哪来的，说明过是谁的话时再带 `source.speaker`，旁边的 `source.request_id` 是送来时用的号（见下面的 `prompt`；别家 harness 的日志里，认得准是那一句的才带：几句并成一条的不带，同样的话同时有不止一句在路上的也不带）。DSH 会话另有 `turn/start` 和 `turn/end`（`reason.kind` 写这一轮怎么结束的：`completed`、`aborted`、`error` 等，被停下的在 `reason.reason.kind` 写是谁停的，出错的在 `reason.code` 写宿主给的代码，没有就写 `error`），用 `present` 交出文件时有 `deliverables/presented`（`data.files` 写每个文件的 `path`，写了说明的带 `description`），工具运行时又调了别的工具（比如运行代码），结果那条带 `calls`，每次写 `id`、`name`、`arguments`，出错的带 `isError`（一页满 1 MiB 以后，剩下的只写名字不写参数：把 `chars` 要小一些；调得太多、一页读不完的那次运行单独成页，带 `callsCut: true`，列的是最后那些）；宿主只给模型看的副本（剪短的结果、代替原话的摘要）不在页里；`seq` 是它在日志里的位置，只用来比先后和翻页；DSH 日志在压缩处裁短过、原件留在 `<DSH_HOME>/session-cut-backups/<会话号>/` 的，翻到裁断处接着读原件，和没裁过一样，`seq` 也还是裁之前的（原件读不到时，那里有宿主写的一行说明，`source.kind` 是 `host`）；没翻到日志开头就带 `next`，把它当 `before` 再读（一页读够了就停，空的一页也可能带着它）；`chars` 对每段文字、每个工具的参数和结果都生效，`calls` 里的也一样，剪过的那段带 `cut: true` 和全长 `total`；要把其中一条接着读完，带 `before=<它的 seq + 1>&limit=1&skip=<手上已有多少个字符>`，从 0 起，按 JavaScript 的 `length` 数，直到不再带 `cut`，各段依次接起来就是原文（会话在别的机器上、那边的程序太旧时是 404 `not-readable`）；`steps=none` 只给说出口的话，每句带 `steps`，是到下一句之前调了几次工具；`events` 旁边的 `steps` 是这一页第一句之前的次数，算在前一页最后一句上。手上已经有最新几条的，把 `before` 换成 `after=<最后那条的 seq>`，只回它之后的和 `now`，没有新的 `events` 就是空的（只要说出口的话时，最后那句会再来一次：它后面可能又多了几步）；带 `next` 是中间还有，照旧用 `before` 往前补；带 `anew: true` 是日志从头开始过、手上那条已经不在了，用这一页换掉先前所有的。最新的一页（不带 `before`）另有 `now`，写这个会话此刻怎么样：`state`、`why`、`since`、`activeAt` 同列表；`model` 是在用的模型，`effort` 是给它定的思考等级（没人定过，或者等级就写在模型名字里，就不写）；`context` 是这段对话占了多少 token（`used`）、模型装得下多少（`window`）；`todos` 每件带 `content` 和 `status`（`pending`、`in_progress`、`completed`）；设了目标的会话还有 `goal`，写它的目标是什么：`id` 和 `objective`（目标的原话，最多给前 8000 字，带 `cut: true` 的后面还有，别拿去给人接着改）。不知道的不写：加载着的会话由宿主说，都知道；别的看日志，只看到这一页读到的地方为止；本宿主已加入的会话，日志里没写模型时用宿主名单上记着的，目标也照那份名单。别的机器上的会话，目标由那边的上报程序说，不带它加在后面的那段说明；`id` 每立一次、改一次都换新的；说不准那个会话手上是哪个目标时（改目标的那句答 `unsent`、送到一半断了、撤回没得到准信）不写，再立或再改一次才有。别的机器上的 Claude Code 会话，和从这里开的会话，`now` 旁边还有 `queued`：人对它说了、它还没读到的话，早的在前，每句 `{ text, at, request_id?, why?, cut? }`，没有排着的就是空的（直接在 Antigravity 的窗口里打的、还排着的话，它不写下来，这里也没有；本宿主的会话问 `user/session/queue`）。由那台机器的上报程序先留着的，`why` 写它为什么还没进去：`busy`（会话自己在干活，或者账号的用量还没恢复）、`draft`（输入框里有收不到一边的字，或者有人正在那里打）、`dialog`（窗口里弹着框，或者看不到输入框）、`closed`（窗口关了；Pi Web 是它没开着，或者没答话）、`off`（那台机器停了替人打字）、`access`（这个浏览器没被放行，或者那个窗口读不到，比如「终端」不让程序看）；上报程序看过一次能不能送才写，后面几句等的是第一句，写的也是它的原因。智能体的话（见 `user/session/lets`）另排一行，写它那一行第一句的原因；属主的话排在它们前面，先送，不等它们（Codex 自己的队除外，那里谁先说谁先进）。每个说话的人在一个窗口前、每个智能体在一个从这里开的会话里，最多排 50 句，再说是 409 `queue-full`。列表里别的机器的会话只有这一种读法：那台机器现在读不了是 404 `not-readable`，10 秒没有答是 504 `machine-silent`。属主证明与审计同列表。 |
| `GET /__dsh_a2a/user/disks` | 本机已为主人[开通只读的 Windows 盘](docs/design/shared-disk-owner.md)、占用、增长和软限额。需要主人登录或明确获授 `disk.read` 的委托。 |
| `GET /__dsh_a2a/user/disk` | 同一权限。按完整队名查看 `files`、`versions`、`conflicts` 或 `drafts`。不传未存正文和私有工作区编号。 |
| `GET /__dsh_a2a/user/disk/file` | 同一权限。按 `team` 和带版本的 `at` 查看一个文件。返回脱敏文字、位图字节或二进制元数据，不接收本机路径。 |
| `GET /__dsh_a2a/user/session/files` | 本宿主一个会话此刻在哪个文件夹干活，那里面有什么，给属主看（会话可能已经换过文件夹，`folder` 写明是哪个；`?id=`，`path=` 照会话写的给：从它的文件夹起、完整路径、`~/…` 都行）。文件夹给 `entries`（`name`、`kind`、`bytes`、`mtimeMs`；文件夹在前，至多 500 个，再多写 `cut: true`），文件给 `bytes`、`mtimeMs`、`type`、`absolutePath`（完整路径）和 `version`（文件一改就变）。文件夹以外的不说，链接不跟过去（403 `outside`），只有一种例外：会话亲手交出来的那一个文件，放在哪儿、经过什么链接都给。`at=` 写它在哪一条里交的（那条回话或 `deliverables/presented` 的 `seq`），本宿主去记录里核对 `path` 真写在那里。这要范围里另外写明 `session.handed` 的委托；没有它的，包括浏览器登录，回的 `outside` 带 `needs: 'session.handed'`。文件不再按名字拦截（旧版上报程序仍可能标 `sealed: true` 并回 403 `sealed`）。不加载会话，睡着的、没加入网络的都一样。属主浏览器登录，或者范围里写明 `session.files` 的委托；没写范围的委托没有这一项。别的机器的会话，`can` 里有 `files` 的，由那边的上报程序（`a2a-net user report --files`）照同样的规矩给，只认委托：在本宿主上登录着，打不开别的机器上的文件（403 `owner-delegate-scope`）。它的文件夹是开会话的那一个，Antigravity 另加它给这次对话单独建的那个；开头没写文件夹的路径，先从会话写 `at` 那一条时所在的地方找起（Claude Code 会记下自己在哪儿，别家就是开会话的那个文件夹），再看它的文件夹，再看它先前在这个文件夹下面待过的地方；只有第一处能带到文件夹外面，后两处只认里面找到的。在家目录或更上面开的会话，在这里没有文件夹，只看得到它亲手交出来的。那台机器不给文件是 404 `not-readable`，没回话是 504 `machine-silent`；Mac 要先在屏幕上问能不能读那里时，是 500 `unreadable` 带 `why: 'asks'`。 |
| `GET /__dsh_a2a/user/session/file` | 其中一个文件的原字节：`id`、`path`、`at`、范围同上。认一段 `Range: bytes=…`（206，超出 416）；同时带 `If-Range: <它的 Last-Modified 或 ETag>`，文件后来改过就给整份新的。`ETag` 就是上面的 `version`。一次超过 64 MiB 就拒（413 `too-large`，写明 `bytes` 和 `most`）；别的机器上的文件一次至多 20 MiB，一段一段经过本节点的内存，有一段没到、或者文件中途改了，连接就断开。文件是会话写的，所以当附件给，带类型、`nosniff`、`no-store` 和 `Content-Security-Policy: sandbox`。409 `not-a-file`（只有旧版上报程序还会回 403 `sealed`）。两个地址都一样：看到了的（写明是哪个文件），和有权看、这一次没给的，在 `a2a/owner-delegates-audit.jsonl` 里各有一行；没有这份权限的在门口就被拒，记在 `a2a/owner-refusals-audit.jsonl`，一分钟至多 30 行。会话所在的机器每看一次也记一行（客户端文件夹里的 `files.jsonl`）。 |
| `GET /__dsh_a2a/user/session/templates` | 属主鉴权并审计：本宿主一个会话能用的提示词模板（`?id=`），照宿主上的插件 `dsh-prompt-templates` 存的给：`templates: [{ id, title, scope, category?, text }]`，`scope` 是 `global`（每个会话都能用）或 `session`（它自己的）。像密码、令牌、私钥的一段，出宿主之前就遮掉，那一行写 `redacted: true`；正文超过两万字的截断，写 `cut: true`（所有模板加起来超过五十万字时，整份名单也写）：这样的一行不完整，只看，不要拿去发。`{{date}}` 这类变量照原样给。不为它加载会话。501 `no-template-plugin`：宿主没装那个插件。属主浏览器登录，或者带 `session.read` 的委托。 |
| `GET /__dsh_a2a/user/session/state` | 属主鉴权并审计的单席状态读取（`?id=`）。只返回可取得的运行状态、排队计数和来源种类计数，缺省字段表示未知。 |
| `GET`/`POST /__dsh_a2a/user/session/model` | 属主鉴权并审计：会话用的模型。GET `?id=` 答 `{ current?: { provider, model, effort? }, models: [{ provider, id, name, note?, efforts: [{ id, name }], defaultEffort? }], unlisted? }`：`effort` 是选定的思考等级（没人选过就不写，模型照 `defaultEffort` 来，知道的话写在那一行）；不能调思考等级的模型，`efforts` 是空的；`unlisted` 列出这次没问到的提供方。没加载的会话不会为它加载。POST `{ id, provider, model, effort?, request_id? }` 给会话换上清单里的一个模型，从它的下一步起生效，一轮中间也行（正在重试的那次请求仍用原来的，要马上换就先停下这一轮），答 `{ was?, current }`；睡着的会话会先加载，正在重置的先等它做完。和在宿主自己的页面上选一样，宿主之后新开的会话、从没选过也没跑过的会话，也用这个模型。超级助理团队给角色指定了模型的，会话每次加载时换回团队那个。409 `model-unavailable`：宿主现在用不了它，或它没有这个思考等级，会话照旧用原来的。500 `model-failed`：宿主没换成，或者换的当中会话睡下了、被重置了：再选一次，用同一个 `request_id` 就行。501 `no-model-api`：宿主不让插件选。别的机器上，在窗口里开着的 Claude Code 会话（`can` 有 `model`）也在这里选：在那个窗口自己的选单里选，只换这一个会话，谁的默认设置都不动（`touches: []`）。GET 给那份选单的行（还没在那里打开过的，先给它一直都有的四个名字），`current` 是它的记录说的。POST 另要 `speaker`（`kind: 'owner'`，不收代办）、`request_id` 和 `browser`，看到那个会话确实换了才答 `{ was?, current, from?, request_id }`（它没说是哪个思考等级，`current` 就不写 `effort`）；它正在干活时带 `from: { model: 'next', effort: 'turn' }`：模型从它的下一步起，思考等级最晚从下一句话起。换成另一个模型，下一句话会让它把整段对话重新读一遍；Claude Code 为此问的那一问，属主这一选就算答过，别的框一概不碰。409 `window`（`why` 同送话）是没有选；409 `no-model`（`why`：`no-entry`、`older`）是那里没有这样的入口；409 `model-unavailable` 带着 `models`，是那份选单真有的（Mac「终端」里长选单只看得见一部分，给的是之前知道的）；503 `model-unconfirmed` 是选了，还没看到它换（同一个号不会再选一次）；409 `browser-asks`、504 `machine-silent` 同送话。有范围的代理凭证，两样都要 `session.model`，别的机器上的会话再加 `session.owner-voice`。 |
| `POST /__dsh_a2a/user/member/accept` | #1472：属主认证后用 `{ id, action: "on" 或 "off" }` 修改本机 superagent 成员的持久接单状态，默认开启。 |
| `POST /__dsh_a2a/user/session/image` | 图随话发出去之前，先在这里传一次：`?id=<会话>`，请求体就是图的原始字节，收 PNG、JPEG、WebP（按文件开头认），单张至多 5 MiB。答 `{ ok: true, image, bytes }`，`image` 是它的号，按内容算，同一张图总是同一个号。只留在本节点的内存里，10 分钟没用到就丢；合计至多 40 MiB，满了先丢最久没用的，正在路上的不丢。审计里写它的号、大小和 SHA-256。400 `images`（`why`：`type`、`size`），404 `unknown-session`，409 `archived`、`not-joined`，409 `no-images`：这个会话不收图，或者那台机器上的 `a2a-net` 还是旧的；带 `why: 'model'` 的，是本宿主这个会话所用的模型看不了图，换一个模型再传。要属主的浏览器登录，或范围里写明 `session.owner-voice` 的委托；别的一律 403，什么都不留。 |
| `POST /__dsh_a2a/user/session/prompt` | #951 S1：`{ id, mode: 'steer'|'queue'|'trigger', text, images?, speaker?, time_zone?, request_id? }` 把一行话放进已加入的席位，它睡着时先加载起来，首行按已验证的授权渠道标明来源（属主委托为 `[来源：属主授权的运维 CLI · <代理名> · mode]`，属主浏览器登录为 `[来源：属主浏览器登录 · browser-owner · mode]`），`source.kind` 为 `a2a-owner-proxy`。被拒的请求写一行 `refused` 审计：id/mode/text 400、未知 404、已归档 / 未加入 / 未在线 409、同一 request_id 换了内容 409。未在线就是本机没能把它加载起来：`why` 写 `memory`（内存现在不够它用）、`excluded`（本机设定了不自己加载它，`wakeExcludeSessions`）、`loading`（等了半分钟还没好，本机接着加载）、`reset`（上一次重置之后还不能对它说话，见下面重置那一行的 `shut`）或 `failed`（加载失败，原因在那台的 `a2a/plugin.log` 里；那台没有加载会话的办法时，`error` 里就写着），`error` 写得完整些，`next` 是接着能怎么办。受理的在投递前写审计（动作、目标、大小、SHA-256，从不写原文）；请求体上限 100 000 字节，文本 8000 字。`speaker` 说明是谁的话。不带，或 `{ kind: 'agent' }`（可以带 `id` 和 `name` 说明是哪一个，要带就两样都带），是智能体说的，照上面投。`{ kind: 'owner', id, name }` 给别的程序的页面用，属主在那里登录后亲手打的话：投进去和在 DSH 里打字一样，只有原话，`source.kind` 是 `user`，那边凡是认本人的地方都认，比如重启或睡过之后停着的目标，凭它就能恢复；宿主开了自动审批的（默认关），话里明说要做的事可能不再到页面上问就做。以 `/goal` 开头的一行由宿主自己执行，和在 DSH 页面里打一样，不看 `mode`；答复里是 `delivered: 'command'` 和宿主的 `result`（`{ kind: 'success'|'error', text? }`）。暂停的目标要靠它：宿主把 `/goal resume` 留给人，谁跟模型说了什么都不让模型来恢复。宿主的其他命令仍在 DSH 里用，在这里只是普通的话。是不是属主本人由那个程序负责，所以它要持范围里写明 `session.owner-voice` 的委托（`session.prompt` 和没有范围的委托都不含它），或者是属主的浏览器登录；只有 `session.prompt`、`session.owner-deputy` 或没有范围的委托来说，是 403 `owner-voice-required`，什么都不投。`{ kind: 'owner', id, name, via: { id, name } }` 给替属主代发的委托用（仅限本节点会话）：正文原字不动作为第二段文字，`source.kind` 仍是 `user`，正文之前另有一段宿主写的说明，写明由 `via.name` 替属主发出（以及 `ownerDeputyNeedsOwner` 配出的事项）。`/goal` 只能看、`pause`、`resume`；写目标、改目标、清掉目标是 422 `deputy-goal`，因为那样会话看不到是谁写的。只有范围里写明 `session.owner-deputy` 的委托能带 `via`；浏览器登录、没有范围的委托、只有 `session.owner-voice` 或 `session.prompt` 的带了一律 403 `owner-deputy-required`，什么都不投。同一 `request_id` 换了 `via` 是 409 `request-id-conflict`。`via` 同样写在答复、审计、消息 `source.speaker` 和 `format=events` 的 `speaker` 里。别的机器的会话这一版不收 `via`，一律 403 `owner-deputy-not-open`，什么都不打。`speaker` 写得认不出是 400 `speaker`。这种话可以带 `time_zone`，照浏览器给的写（`Asia/Shanghai`），话里说的钟点就按属主那边算（DSH 0.3.0 起；宿主不认识的名字是 400 `time-zone`）。`{ kind: 'colleague', … }`（同事）还没开放，是 403 `speaker-not-open`。谁说的写在答复里、审计里，也写在消息的 `source.speaker` 里。别的机器的会话（`claude-code:<id>`、`antigravity:<id>`），`can` 里有 `say` 的，只收两种话：属主本人的，和属主把它开给了的那个智能体的（见 `user/session/lets`；`speaker: { kind: 'agent', id, name }`，带开它的那份委托，不用带 `browser`）。智能体的话，那台机器在前面加一行，写明是哪个智能体发来的、不是属主本人说的，打进窗口的末尾也加一行，写明到哪里为止；不能带图（403 `owner-voice-required`），以 `/` 或 `!` 开头的一律 422 `command`，没开给它是 403 `speaker-not-open`。怎么进去，两种一样：由那边的 `a2a-net user report --say`（Windows 上是 `--send-to`）打进它的窗口，最后按一次回车；从这里开的会话不经过窗口，直接交给它的程序，歇着的先接起来，以 `/` 或 `!` 开头的也照样当话交过去。`can` 里 `steer` 和 `queue` 都有的，照 `mode` 办；别的只有一种走法，就走那一种。`request_id` 必带，同一个号只说一次；`browser: { id, name }` 也必带：`id` 是页面发给这个浏览器的编号（32～64 位字母、数字、`-`、`_`），`name` 是属主认得出的名字。一个浏览器第一次送话，那台机器的屏幕上弹一个框：没人点之前是 409 `browser-asks`，`confirm` 是框里也写着的四个字母，这期间原样再送就行；点了「不允许」，十分钟内是 403 `browser-refused`。`delivered` 是 `steered`（它开始做了）或 `queued`（它在忙，接着就看到；知道几时看得到时带 `until`：`step` 表示手上这一步做完，见于 Claude Code（窗口里弹着「让不让做」的框时，等框没了），以及 `steer` 时的 Antigravity、Pi Web 与 Codex；`turn` 表示这一轮做完，见于从网页开的会话，以及 `queue` 时的 Antigravity、Pi Web 与 Codex；`click` 表示那个窗口先扣着，等人在那里点收；说不准的不带，同一 `request_id` 重放时原样带回）。若多个在线上报方报出同一会话号，送话与传图返 409 `ambiguous-session`。往窗口里送的，一个字都没打、可以再送的：422 `command`（以 `/` 或 `!` 开头；若该会话的 `can` 带 `goal` 且宿主在问话时带了 `commands: true`，`/goal <目标>`、`edit <目标>`、`pause`、`resume`、`clear` 与光 `/goal` 由那台机器的上报程序自己接下，答 `delivered: 'command'` 与 `result: { kind, text }`，每轮停下后以 `via: { id: 'a2a-net-goal' }` 替属主接下一句（先看窗口，和排着的话一样：有人正在那里打字，或者有收不到一边的字，就等），直到「目标完成／目标停下」、点停／按 Esc 或满 20 轮；旧宿主没带 `commands: true` 照旧答 422 `command`），409 `window`，`why` 除了 `mute` 那几种，还有 `dialog`（那里弹着一道题）、`draft`（那里有打了一半、收不到一边的字）、`view`（看不到输入框）、`closed`（会话已经不在那个窗口里）；`why` 是 `unsent` 的，看不出会话收下了：可能还留在它的输入框里，也可能没打进去。从这里开的会话，它的程序没收下时是 409 `folder`、`harness`、`not-signed-in`、`busy`、`in-window`（在这里接着用的旧会话，又有人在窗口里打开了），404 `unknown-session`，或 502 `failed`。504 `machine-silent` 是不知道：用同一个 `request_id` 原样再送一次就知道，不会说两遍。行上 `can` 里有 `image` 的会话，属主的话可以带图（不能和 `via` 一起）：`images` 写 1～4 个用上一行传来的号，这时 `text` 可以是空串。打进窗口的，话后面附一句每张图在那台机器上的位置，会话自己打开看；从这里开的会话直接拿到图。本宿主自己的会话，三种 `mode` 都能带图：图存进宿主自己的附件库，话和图是同一条消息；`/goal` 带图答 422 `command`。页上每张是一个 `{ type: 'image' }`，不写位置。图在路上时，一次请求至多等 25 秒，答 409 `image-sending`，带 `{ sent, total }`（字节，`sent` 是已经到了那台机器的）：同一个 `request_id` 原样再送，接的是同一次投递；一次投递有五分钟，过了是 `machine-silent`。话不会撇下图自己进去：400 `images`（`why`：`form`、`number`、`type`、`size`），409 `no-images`（这个会话不收图；带 `why: 'model'` 的是它的模型看不了图；或者那台机器上的 `a2a-net` 还是旧的），409 `image-gone` 带 `images`（这几张已经不在这里，再传一次，`request_id` 不变），502 `image-lost`（接连三次没送过去，或者送到的不完整），这几种都是什么都没说。 |
| `POST /__dsh_a2a/user/session/answer` | 属主鉴权并审计：统一答复 `GET /__dsh_a2a/user/sessions` 清单行 `waiting[]` 里带 `key` 的三种待答——本宿主提问（`ask_user_question` 与 `plan-review`，带 `answers`）、别的机器上的 Claude Code、Antigravity、Codex 会话问的选择题（也带 `answers`）与已持有远端会话的权限批准（同时列于 `asks[]`，带 `option` 不带 `answers`；两者同时给返 400，给本宿主会话传 `option` 返 400 `option`）。答提问用 `{ id, key, answers: [{ id, selected, custom? }], speaker: { kind: 'owner', id, name }, request_id? }`（每题一份，`selected` 照选项原文，单选至多一个且不和 `custom` 同给，两样都空表示跳过，`custom` 至多 8000 字，成功后撤掉 DSH 页面卡片）；答别的机器上的选择题也用它，另要 `request_id` 和 `browser: { id, name }`，答成以后窗口里的题自己关掉、会话接着做（它的日志里真有了这份答案，才答 `taken`；Codex 的几道题各答各的，`answers` 可以只写其中几题，排在它那里还没轮到的答 `taken: false, delivered: 'queued'`，它正忙时再带 `until: 'turn'`）；答远端批准用 `{ id, key, option, speaker, request_id, browser: { id, name } }`（与窗口代打共用同一道 Mac 浏览器放行门，带 `request_id` 幂等转发 `{ do: 'answer' }`）。几种均仅限本宿主浏览器属主或范围写明 `session.owner-voice` 的委托且 `speaker.kind === 'owner'`、不带 `via`（其余一律 403 `owner-voice-required`）。答案不合格 400 `answers`，已答 / 已过期 / 已撤 / 换题 / 不认识的号均返 409 `gone`，几台机器用同一个号报来同一道题返 409 `ambiguous-session`，审计写不进去 503 `audit` 且不投递；审计绝不记录题目、答案或命令正文。 |
| `GET` / `POST /__dsh_a2a/user/session/open` | 均仅限本宿主浏览器属主或范围写明 `session.owner-voice` 的委托（其余一律 403）。`GET` 查询可开项并返回 `{ ok: true, here?: { workspaces: [{ id, title, path, preset? }], presets: [{ id, name }] }, machines: [{ machine, home, opens, folders, closed: [{ id, name, folder, at, skipped? }] }] }`（当前 DSH 版本不支持 `sessionController.create` 时省略 `here`；清单 `GET /__dsh_a2a/user/sessions` 不挂此项以免慢查拖住清单；`closed` 是那些文件夹里最近关掉的 Claude Code / Antigravity 会话，至多 30 个，新的在前，脚本跑的不列；那边的程序较旧时没有这一项）。`POST` 在本机新开 DSH 会话（`{ harness: 'dsh', workspace, preset?, speaker, request_id }`，`workspace` 和 `preset` 填各自的 `id` → `{ ok: true, id, workspace, preset?, request_id }`；不带 `preset` 就用 `GET` 里那个工作区写着的那一个；免 `browser`，过内存守卫，开好就已入网（开成了却没接进来时带 `joined: false`）；400 `workspace` / `preset`、409 `not-live` `why: 'memory'`、501 `no-open-api`、502 `open-failed`），或在在线且开启 `--open` 的机器上新开远端 ACP 会话（`{ machine, home, harness, folder, name?, asks_first?, model?, effort?, speaker, request_id, browser: { id, name } }`），或带 `session: '<harness>:<id>'`（`closed` 里某一个的 `id`）接着用一个关掉的会话：号不变，接着写在它原来的记录里，那台机器的设置不动；`harness`、`folder`、`name` 可以不带，带了对不上就拒；它正开在窗口里时 409 `in-window`；有人又在窗口里打开它时，把已收下的话做完就交还那个窗口；它正等着答的问题会收回，排在那个问题后面的话不再说；从这里新开的 Claude Code 会话，有人在窗口里打开时也一样（新开的 Antigravity 会话，它的窗口里找不到）（与远端批准同一套 `session.owner-voice` 与 Mac 浏览器放行门，504 `machine-silent`）。每次请求开一个新会话（或接续指定会话）；同一个 `request_id` 再发一次，答的是它开过的那一个，本节点或那边的程序重启过也一样。第一句话开好后照平常走 `POST /__dsh_a2a/user/session/prompt`。 |
| `POST /__dsh_a2a/user/session/release` | 属主鉴权并审计的条件投递。`action: arm` 接收 `id`、`text`、`when`（`idle:` 或 `at:`）、`then` 和可选 `expires_hours`、`request_id`；`action: withdraw` 接收 `release` 以撤回已挂起项。到点说话的是挂它的那一方，所以不收 `speaker`（400 `speaker`）。 |
| `GET /__dsh_a2a/user/session/releases` | 属主鉴权并审计的条件投递列表。支持 `?id=`，只返回元数据。尝试结果未知时不会重投。 |
| `GET /__dsh_a2a/user/schedules` | 属主鉴权并审计的本宿主定时任务只读视图（不唤醒睡着会话）：返回 `{ ok: true, now, total, unread?, schedules: [{ id, title, status, running?, kind, everySeconds?, time?, timeZone?, weekdays?, expression?, rrule?, nextAt?, lastAt?, lastDue?, updatedAt?, target, session?, sessionName?, archived? }] }`（按宿主 `catalog()` 次序至多 200 条，active 在前；`total` 为认得的总数，有略过的行时带 `unread` 写明条数，无略过时不写；仅 `active` 给 `nextAt`；绝不返回 `prompt`、投递历史、`involvedSessionIds` 或 `create` 目录；审计只记 `action: 'schedules'`，不写名称）。仅限本宿主属主浏览器登录或范围写明 `session.owner-voice` 的委托（其余一律 403）。无定时服务或版本不含 `catalog()` 答 501 `no-schedules`（`why`：`absent` / `version`），读取异常答 502 `schedules-failed`（原始错误只进 `a2a/plugin.log`）。 |
| `POST /__dsh_a2a/desk/ask` | 接待台流式问答（`text/event-stream`：`text` / `done` / `error` 及 15 秒心跳；开写前拒绝回 JSON：`no-desk`/`busy`/`asked`/`too-many`/`manual-too-long`/`memory`）。仅限独占范围 `desk.ask:<name>` 的属主委托调用（不继承、不可开其它任何路由）；只看本句附带页面（超 32,768 字截断）和使用说明，零工具零运行时上下文，审计不记正文/页面/回答（`docs/guides/desk.md`）。 |
| `GET /__dsh_a2a/desk/talk` | 接待台当日对话回读（`?desk=&colleague=`，返回最近 50 行 `{ who, text, at }` 与 `working`，绝不返回页面文字，休眠会话直接读盘不唤醒）。仅限对应 `desk.ask:<name>` 委托调用（`docs/guides/desk.md`）。 |
| `POST /__dsh_a2a/user/session/rename` | 属主鉴权并审计：给已加入的本宿主 DSH 会话改名（`{ id, name, speaker, request_id? }`，睡着的先加载，走 `sessionTitle.rename` 并记为 `source.kind: 'user'`，若 `seatNames[id]` 有手工席位名则一并去掉，让清单与名片立即可见新名字；答 `{ ok: true, id, name, shows: 'now' | 'reopen', request_id? }`，`name` 是程序最后真用上的，DSH 会截到 80 字节），或给别的机器上 `can` 里有 `rename` 的会话改名（`<harness>:<id>`，必带 `request_id` 与 `browser: { id, name }`：Claude Code / Antigravity 窗口及 Windows 控制台打 `/rename` 且不附网页来路行（Claude Code 的输入框里打了一半的字先收到一边，改完自己回来；收不到一边的答 409 `window`、`why: 'draft'`，什么都不打），Codex 仅经 `A2A_CODEX_BIN` 走 `codex app-server` 调 `thread/name/set` 并答 `shows: 'reopen'`，Pi Web 走 `PATCH /api/sessions/<id>`）。名字去掉换行、控制符、方向符并收掉两头空白，空或超过 100 字答 400 `name`。仅限本宿主属主浏览器登录或带 `session.owner-voice` 委托且 `speaker.kind === 'owner'` 无 `via`（其余 403）。同号重发答 `replayed: true`，换名答 409 `request-id-conflict`；旧上报程序答 409 `older`；未看到改名生效答 503 `rename-unconfirmed` 并记着原号。审计与 `said.jsonl` 只记字数，绝不写名字本身。 |
| `POST /__dsh_a2a/user/session/asks` | 属主鉴权并审计：从这里开的会话（`user/session/open`），动手前要不要先问属主。`{ session, asks_first, request_id, speaker, browser: { id, name } }`：要属主本人（`speaker.kind: 'owner'`，不带 `via`）、范围里写明 `session.owner-voice` 的委托或本节点的浏览器登录，和那台机器放行过的浏览器；智能体改不了，会话自己也改不了。`asks_first: false` 起，那边的上报程序对每一步都答「这一次可以」；改回 `true`，下一步就又先问。当场作数，会话照常往下做；已经弹着的框仍然等属主点。答 `{ ok: true, session, asks_first, at, by, request_id }`，同一个 `request_id` 只办一次。窗口里的会话是 409 `not-held`（在它自己的窗口里选），那边的上报程序是旧版时是 `no-asks`，`why: 'older'`。 |
| `POST /__dsh_a2a/user/session/lets` | 属主鉴权并审计：属主把别的机器上的一个会话开给一个智能体说话，或者再关上。没开的，哪个智能体的话都不收。开用 `{ id, agent: { id, name }, on: true, speaker, request_id, browser: { id, name } }`：要属主本人（`speaker.kind: 'owner'`，不带 `via`）、范围里写明 `session.owner-voice` 的委托，和那台机器放行过的浏览器（没放行过的同 `prompt`，409 `browser-asks`）；本节点的浏览器登录开不了，403 `owner-delegate-required`，因为那个智能体说话时要带同一份委托。`agent.id` 至多 64 字，`name` 至多 32 字，会话里看到的就是这个名字。开了以后，这个编号的智能体带着这份委托，能用 `prompt` 对这个会话说话，用 `recall` 撤回自己那句，别的事都不归这个开关管。它的话里点不了文件：会被 Claude Code 当成点文件的 `@` 送进去时写成 `\@`，给 Antigravity 的一律写成 `＠`。关用 `{ id, agent: { id }, on: false, request_id }`，同样的委托或本节点的浏览器登录都行，不看 `speaker` 和 `browser`，当场作数：本节点先记下，再叫那台机器关上，把它排着、还没进去的话一起撤下；那台没有应答是 504 `machine-silent`，它下一次报上来时先关、再办别的。答 `{ ok: true, id, opened, recalled, going, request_id }`：`opened` 是这个会话现在开给了谁，`recalled` 是一起撤下的那几句的 `request_id`，`going` 是撤不回来的：已经送出去、还没见它读到的（在窗口自己那一行里排着的也算），和撤没撤成说不准的。有几台机器都报着这个会话时，每台都关；有一台没办成，答的是那一台的错，别台的这三样照样写在里面。关了再开、没关又开，都算另开一次：先前那次说的不会再送进去，答里照关的时候那样写明撤了哪几句。那份委托收回或到期，用它开的一起作废；会话 30 天没再见到，也作废。开不了的是 409 `no-lets`（`why`：`older`、`no-entry`）或 409 `window`（`why` 同 `mute`）；另有 404 `unknown-session`、409 `ambiguous-session`。 |
| `POST /__dsh_a2a/user/session/recall` | 属主鉴权并审计：按发话时的 `request_id` 单独撤回一句还在排着的本人消息（`{ id, said, speaker, request_id, browser? }`，权限沿用 `session.owner-voice` 且 `speaker.kind === 'owner'` 无 `via`；别的机器上的会话必带 `request_id` 与 `browser: { id, name }`）。会话行 `can` 带 `recall`，做不到的在 `cannot.recall` 写明原因（`no-entry`、`no-server`、`older`、`lost` 等）；`GET /__dsh_a2a/user/session` 最新一页的 `queued` 里，撤得回的带 `said`，没送进去的带 `lost`、不再有正文（按读取次序，绝不出内容哈希）。支持本宿主 DSH 会话（复用 `user-session-queue.ts` `takeBack`）、`--open` 持有的 ACP 会话、Codex `0.180.0+`（经共享服务或无后台服务时的 stdio `app-server` 调 `thread/queue/list` 与 `thread/queue/delete`，严格按条目号匹配），以及 Claude Code / Antigravity 窗口与 Pi Web（`--send-to pi-web`）选 `mode: 'queue'` 时，或 Claude Code 的窗口弹着「让不让做」的框时选 `mode: 'steer'`（框一没就打进去，排在前面，会话在干活也打），由上报程序代扣的消息（三家共用本机 0600 `held-queue.json`，这一轮完了就按先后顺序且先于常设目标送入（它自己问着人什么，不挡；写着在干活、10 分钟没有写下新内容的，看它的窗口再判；额度用完、行上 `until` 比满 24 小时早 20 分钟以上的，等到那一刻；期间对它的目标说了 `/goal resume`，就不再等），送入前全部重核浏览器授权、`no-typing`/本机服务、进程/会话号与无弹窗；Claude Code 的输入框里打了一半的字，3 秒没有动就先收到一边，和当场打进去的一样，有人正在那里打就等；收不到一边的（打了一半的命令，在 Mac 的「终端」里连只是建议的命令也算；旁边已经收着一份的；Antigravity 框里的字）等到它没了为止；用户在窗口里直接打的字归窗口自己排并会先被读到；扣满 24 小时未送入则删正文并保留 `{ said, at, lost: 'busy'|'closed'|'draft'|'dialog'|'off'|'access'|'unsure' }` 7 天，点撤回即可清掉；`unsure` 是送过去了、没看到它收下，或者它带的图已经不在了、没有送；送过去的，之后十分钟里每次上报都再看一眼它的记录，上报程序重新起过也照看，看到了这一条就自己去掉）。成功回 `{ ok: true, id, recalled: true }`（保证该句永不进入会话；这句要是立目标或改目标的 `/goal …`，目标也回到它之前的样子；亦清掉非 `unsure` 的 `lost` 项），已读或不在队中回 `{ ok: true, id, recalled: false, why: 'read' | 'gone' }`（亦清掉 `lost: 'unsure'` 项）；无路回 409 `no-recall`（带 `why`），说不准回 503 `recall-unconfirmed` 并记着原号，机器无应答回 504 `machine-silent`。智能体撤自己那句，用 `speaker: { kind: 'agent', id, name }` 和说那句时的同一份委托，不带 `browser`，会话还开给它时才行（关了是 403 `speaker-not-open`）；不是它说的，答 `why: 'gone'`。`queued` 里智能体说的带 `from: { kind: 'agent', name }`，不带 `said`。同号重发只做一次（`replayed: true`）；接口与日志绝不写正文与内容哈希。 |
| `POST /__dsh_a2a/user/session/stop` | 属主鉴权并审计的单席取消请求（`id`、可选 `request_id`），也用于别的机器上 `can` 里有 `stop` 的会话（`<harness>:<id>`，免 `browser`）。保留排队中的消息，空闲时返回 `stopped: false`。别的机器上的，要在那边看到这一轮确实结束才答 `stopped: true`：从这里开的会话由它的程序停；窗口里的，在那个窗口按一次 Esc（它的记录和窗口都显示正在干活才按）；Codex 走它的窗口共用的后台服务；Pi Web 走它自己的接口。`command` 写正在跑的命令怎么样了：`ended` 一起停了，`goes-on` 在后台接着跑（Codex 如此，和在它窗口里按 Esc 一样）；`resumed: true` 是停下后马上拿起了原来排着的话；`stopped: false` 带 `why: 'helpers'` 是它只在等后台帮手，手上没有一轮。409 `window`（`why` 同送话）和 409 `no-stop`（`why` 同 `cannot`）是什么都没按；503 `stop-unconfirmed` 是已经叫它停，还没看到停下；404 `unknown-session`、409 `ambiguous-session`、504 `machine-silent` 同送话。 |
| `GET`/`POST /__dsh_a2a/user/session/queue` | 属主鉴权并审计：看一个会话还排着哪些话，撤回其中一句。GET `?id=` 按它会读到的先后给 `items: [{ key, when, text, cut?, source?, at?, ticket? }]`：`when` 是 `next`（自己开始一轮）或 `now`（进正在跑的这一轮，或跟着下一轮一起进）；`text` 至多 4000 字，剪过的带 `cut: true`；`source` 同事件页；`at` 是排进来的时间，没加载的会话不带；`ticket` 只有超级助理团队以某张工单、或以请路由会话定的某条需求开头的话才有，写着是哪一张、哪一条。会话没加载时，给它日志里还留着的和本节点替它收着的。POST `{ id, action: 'withdraw', key, request_id? }` 撤回一句：没有这句话在排（会话已经取走、撤过，或从来没有）是 409 `taken`；带 `ticket` 的不单独撤，是 409 `ticket`，团队等着这个会话读到它。撤回的是派来的活时，派活的一方照答复本来会到的路得知「没有接」：还在等答复的那次调用以 `TASK_STATE_REJECTED` 结束，欠着回执的收到一条 `rejected` 回执，从页面派的显示在页面上。代理凭证的范围是 `session.queue`。 |
| `GET`/`POST /__dsh_a2a/user/session/reset` | 属主鉴权并审计：把一个会话原地清空。会话号不变，日志换成最近几轮的一份简短交接，原来的日志另存一份。清空由宿主上的插件 `dsh-session-inplace-reset`（0.13.8 起）来做；定时任务不动，期间到点的提醒等重置完再说给它，有人来的话也先收着（发给本机名、哪个已加载会话接都行的活，由别的会话接，没有就拒掉），模型、权限、计划模式、目标和排队的话由本节点放回去。GET `?id=` 只看不动：`can` 说现在能不能重置。不能时 `code`、`error` 说为什么：`busy` 在忙，`not-live` 睡着，而宿主现在没有内存加载它（`why` 是 `memory`）或设定了不许加载（`excluded`），`unfinished` 上一次重置没收尾，`not-resettable` 插件不收、日志读不出来，或者会话现在的权限宿主叫不出名字、重置后给不回去（先给它选一档宿主有的权限），`no-reset-plugin` 没有能用的插件，`resetting` 正在重置。能时另有 `turns`（几轮，太大数不了是 `null`）、`messages` 和 `keeps`（交接里会有几条话，最多取自最近几轮）、`queued`、`schedules`、`goal`（已经达成的不列，也不放回去）、`model`、`permission`（宿主给这档权限的名字），在计划模式里时还有 `plan: true`，被人停下的还有 `stopped: true`：重置后也还停着，直到有新话说给它。POST `{ id, queue?, request_id? }` 开始重置，当场答 202 和 `operation`；有话排着时要写明 `queue` 是 `keep`（重置后放回去，要它做的它就接着做，被人停下的也一样）还是 `drop`（先撤回；超级助理团队工单里的话照样放回去），没写是 409 `queued`。办到哪一步、结果怎样，看 GET 的 `last`：`{ operation, at, step, endedAt?, backup?, backupCut?, backupDeleted?, restsSince?, missing?, shut?, error? }`，`step` 依次是 `words`、`log`、`back`、`done`，没办成是 `failed`；`backup` 是备份会话，日志太大（存着的文件约 10 MB 以上）时它只有开头一段，写明 `backupCut: true`，整份原件留在插件的文件夹里（DSH 主目录下的 `session-reset/quarantine`）；插件从 0.13.11 起看过清空后的会话没有问题，就把备份会话删掉，写明 `backupDeleted: true`，原来的日志只留在同一个文件夹里；原来被人停下的会话有 `restsSince`；`missing` 是没放回去的东西，连同它原来的样子（只留了开头的带 `cut: true`；话带 `key`，就是它排队时的编号）：`[{ what: 'model' / 'permission' / 'plan' / 'goal' / 'words', was, cut?, key?, why? }]`。上一次重置留下的 `backup`、`missing` 保留到这一次清空日志为止；现在会话上看得到的不再列，没加载的会话要等能重置时才比得出来；宿主中途停过的，列的是停的时候挂着的，其中的话也可能已经读过。`shut: true` 表示眼下什么也不说给它：重置停在半路（到插件自己的对话框里收尾；会话有开着的定时任务时，0.13.11 及以前的插件要先把它们暂停才肯收尾，收完再恢复：下一次从那时算起，过了点的一次性提醒要给个新时间），或者宿主还没放手插件新建的那个会话（每次有事找它时再试一次）；在那之前，派给它的活、对它说的话都会被拒，本节点自己要告诉它的先收着。权限或计划模式没放回去时，目标和原来排着的话也不放：不让它按另一套规矩去做；之后新来的，按它现在的规矩做。代理凭证的范围是 `session.reset`。 |
| `GET`/`POST /__dsh_a2a/node-ops` | user 范畴的节点运维。GET 返回本插件版本、进程号、启动时间、保留的备份和最近几次操作。POST（浏览器属主或属主代理）`{ action: 'install', tgz, sha256, restart?, forceDeps? }` 用 `npm pack` 包（base64）替换本插件自己的包目录；不带 `tgz`、写 `release: '<版本号>'` 时，节点自己去 GitHub 取那一版发布的包：摘要必须一致，运行中的包必须在 `node_modules` 下，`dependencies` 有变化的包除非 `forceDeps` 一律拒；包内 `node_modules` 原样移过去，被替换的目录留作备份（保留最新三份）。`{ action: 'rollback', id?, restart? }` 换回备份；`{ action: 'restart' }` 经本机回环调用本节点的 `dsh-simple-restart`（宿主是 DSH 0.4.0 的，它要用 0.2.2；没有在跑的，回 `restart-unavailable`）。每次操作追加到 `a2a/node-ops/log.jsonl`。 |
| `GET`/`POST /__dsh_a2a/superagent/builder` | user 范畴对本机组队顾问的入口（#903 S1+S2；浏览器属主或属主代理）。`GET ?view=inventory` 返回组队顾问清单（不含凭证、准入名单、MCP 服务器、工具授予、GitHub 设置和文件路径）；`GET ?view=builders` 列出组队顾问会话；`GET ?view=thread&id=` 同步读取某条代理需求线程的消息、顾问答复与起草蓝图；`GET ?view=plan&id=<planId>`（#903 切片 5）在目标节点本地按 `<planId>` 只读汇总全部关联蓝图与请求线程（不受清单 20 条上限截断，并包含尚未起草出蓝图的线程，仅返回定界摘要，不含操作明细、差异、正文与凭据）。`GET ?view=standing-preview&id=<蓝图>&authorization=<JSON>`（#852 B0）只读比对一份假设的常设授权记录与该蓝图：`match`、`mismatch` 或 `unprovable`，逐项给出；它不是授权，不写入、不占额度、不执行（常设授权处于关闭状态，本机读不到的一律 `unprovable`）。`POST { action: 'request', builder, scene, text, plan? }` 与 `POST { action: 'answer', id, text }` 以宿主来源标记 `owner-delegate` 向在线组队顾问投递需求或追答，仅用于起草蓝图，永不当作 TB4/D10 属主同意。`POST { action: 'review', blueprint, sha256, verdict, notes? }` 记一条绑定该哈希的评审，`POST { action: 'withdraw', blueprint, reason? }` 撤回待批蓝图（代理只能撤回自己需求产出的）；两者都不批准、不执行。带范围的委托：读用 `builder.read`，需求与追答用 `builder.request`，评审用 `builder.review`，撤回用 `builder.withdraw`，互不蕴含；不带范围的委托行为不变。 |
| `GET`/`POST /__dsh_a2a/superagent/staffing` | 编制变更（S1a）：GET 列出账本；POST `{ action: 'submit', change: { id, summary?, ops }, agree?: true }` 或 `{ action: 'agree', id }`，须在已登录的 DSH 界面里操作。操作为 `team.create`、`member.add`（可带 profile）、`team.rules.set`（scope：team / dispatch / member:<seatId>）；只用已有会话，失败时倒序撤销。 |
| `GET`/`POST /__dsh_a2a/superagent/consent` | 属主结构化确认面（#967 G2/G3，默认开；`superagentStructuredConsent: false` 保留旧的时间闸门，本面报告为关闭）。`GET` 列出待确认/已决记录；`POST { kind, proposalId, contentHash, decision: 'approve' \| 'reject' }` 仅限浏览器属主界面操作（属主代理返回 403 `owner-ui-only`）。每次记下的决定，**若提案会话此刻已加载**，还会作为宿主提示告知它（#852 D-2，来源 `consent-notice`）：只写种类、提案 id、哈希前 12 位和决定，不是确认，也不带提案正文；工具执行时闸门仍核对完整哈希，会话未加载或投递失败只记日志，不排队、不重试，决定照样生效，属主仍需像以前一样去会话里说一句。手边没有网页的运维，可在 `GET /__dsh_a2a/state` 的 `ownerConsentWaiting` 读到还在等点击的项（种类、id、会话、已等多久、去哪里点，不带提案正文），`a2a-net status` 也会打印；闸门关闭时没有这一项。读到它不等于确认。提案已经无法执行的记录（蓝图被撤回、被拒或经别处执行，规则提案被替换或规则已变，issue 草稿随重启丢失），状态读面不再列出，并在撤回时、或属主确认面下次列出或决定时关为 `cancelled`，网页也不再列出。读状态不写任何记录。 |
| `/__dsh_a2a/session-log` · `/remote-session-log` | 供工作台读取会话日志。 |
| `/__dsh_a2a/owner-settings` | 属主面板：读取（GET）或写入（POST）`teamScope`、`seatNames` 与 `announce` 到 home patch 层（`announce` 需重启生效，GET 的 `announceRestartPending` 标出；其余即时生效）。home 层的 a2a `config` 块会整段替换 profile 层：键要加进那一个完整的 a2a 块，不要另起只含几行的第二个；生效与否看 `/__dsh_a2a/state` 的 `host.*`，不看文件（[network-operations §六](docs/guides/network-operations.md)，#814）。`seatNames` 为完整映射，删去会话 id 即清除。复用属主鉴权，不提供模型命名工具；本机 shell/配置写入者仍处于既有运营者信任边界内。 |
| `/__dsh_a2a/fleet-canvas-op` | 把画布操作中继到某 peer 的 `/a2a/canvas-op`，盖上本节点的 OriginClaim；由对端的链接门裁决。 |
| `/__dsh_a2a/cli-deposit` | `a2a-net` CLI 身份的寄存、列表、撤销、信箱读取与准入查询（`admission`，须由该身份自己签名）。 |
| `/__dsh_a2a/cli-receipt-read` | 只读地取 CLI 身份发出的某一个任务的回执（`a2a-net receipt-read`）：须由该身份签名，按任务、会话和发送方匹配，不动收件游标。 |
| `GET /__dsh_a2a/nodes` · `POST` | 节点身份（docs/design/node-identity.md）：GET 读名册或单个节点（`?name=`）；POST 是身份写入，即使在 loopback 也要 `X-API-Key`；未配置 `apiKey` 的主机直接拒绝一切身份写入。 |
| `GET /__dsh_a2a/net-doctor` | 网络体检（#838）：五个热键（`peers`、`originClaimUrl`、`originClaimAudiences`、`originClaimByPeer`、`originClaimPinnedKeys`）各自的生效值、来源层、home 文件值与运行值是否一致，加上不联网的检查；`?peer=<本机 peers 里已有的 URL>` 还会问该对端的 `POST /a2a/link-check`「你怎么看我」。本机自己核实的问题若只有一种修法（已验签调用方签给了本机没列的受众、同一对端写了两种拼法），`suggestion` 给出绑定本机 `targetHost` 的蓝图片段 `{ targetHost, ops, basis }`，供属主提议；不在此执行，也绝不由对端的拒绝记录派生（#838 T1）。只读。 |
| `GET`/`POST /__dsh_a2a/pair` | 宿主对宿主配对（#838 S2a-4）：仅限已登录的 DSH 浏览器属主（拒绝 API 凭据与属主代理令牌）。GET 列出本机标识、待确认的入站成对提议（经 `POST /a2a/pair/propose` 接入，先限速再读正文、全局 20 / 同来源 3 / 24 小时）以及 `<dsh-home>/a2a/paired-peers.json`（文件损坏时返回 `unreadable` 而不读成空）。POST 按 `action` 分派：`invite` 签发 15 分钟一次性邀请码并绑定完整 64 位 SHA-256 公钥指纹（`Cache-Control: no-store`）；`propose` 拉取对端实时名片并核对邀请码指纹、签名成对蓝图并投递对端 `/a2a/pair/propose`，随后仅对本机半边执行热生效 `writeHomeA2a` 并落盘 `paired-peers.json`（`0600`）；`relay-offers`（#1477 3b-5）收 `invite` 和 `relayPairId`（本机与中继、属主复核过的配对），列出经这个中继能向邀请方提出什么：中继签的、开 `pair`、本机是源、邀请的指纹是目标、目标地址在邀请地址里的要约（本机已持有的授权号不列），以及经中继读到、公钥指纹与邀请相符的对端名片；不写任何东西；`propose` 带上 `relayPairId`（#1477 3b-5）就经这个中继向邀请方提出：收属主自己的 `basis`（`peer-host-ui` 或 `offline`）、可选的 `note`，以及属主看过的那条要约的两条授权的授权号与代次（`grantId`、`generation`、`reverseId`、`reverseGeneration`），照 `relay-offers` 取要约和对端名片，只在中继现在给的要约与之相同时经这条授权送出邀请 id 与证明（不送邀请码）、空的成对蓝图和本机签名的名片，签名声明对的是对端地址。收到对端为这次提出签的回执才写：先写配对行（`review.relay` 记中继配对，`verifiedCallerUrls` 与直连提出写法相同），再一步确认要约里的两条授权，审计一行；授权写不进去就撤回配对行。提出留在内存里，到收到回执或邀请过期为止，用同一份邀请再提出就经同一条授权原样再发（换别的授权提出回 `kept-grant`）；中继回 409 是对端还不收经中继的提出（`peer-unsupported`）；`accept` / `reject` 在本机确认或拒绝待处理提议（确认前零配置写入，确认时仅执行本机半边）；`revoke` 写吊销墓碑；`unpair` 解除活跃记录并拒绝墓碑。经中继来的提议（#1477 3b-5）在列表里带 `relay`，即本机与中继的配对和中继签的要约。接受这类提议时，属主照 `review-pair` 给出自己的核对：`basis`、完整 `fingerprint`、`addresses`，`note` 可选；不收 `admit`；`verifyLink` 照常体检，本机对对端的 sender 授权含 `check` 时经中继（#1477 3b-5 第 5c 片）。先写配对行（`review.relay` 记中继配对，`verifiedCallerUrls` 记属主确认的 origin），再一步确认要约里的两条授权，审计一行；授权写不进去就撤回配对行，提议留在待处理（撤回也失败时回 500 `relay-grants-unwithdrawn`，先 `unpair` 这一行）。开关 `originClaimPinnedKeys` 开着时，入站验签先读这本账本（C-min §3.4）。 |
| `GET`/`POST /__dsh_a2a/relay-grants` | 中继授权（#1477 3b-2）：与配对一样，仅限已登录的 DSH 浏览器属主；批准和撤销一对，在工作台的配对面板里点。GET 列出 `<dsh-home>/a2a/relay-grants.json`，每条带 `state`：`active`、`revoked`，或确认后所列配对解除、重新配对、换过钥的 `unpaired`（授权记下两条配对的完整公钥指纹与配对时间）。POST `{ action }`：中继上 `approve`（`sourcePairId`、`targetPairId`、`scope`、`expiresAt`，`notBefore` 可省）生成代次 1 的授权；中继上 `approve-pair` 收同样的字段，一次生成这条与反向那条，互记 `reverseId`，中继在 `GET /a2a/relay/offers` 把这样成对的授权签成要约交给两端的主机，在 `GET /a2a/relay/<grantId>/card` 把目标的名片交给授权的源，在 `POST /a2a/relay/<grantId>/pair` 把源的配对提出连同这条授权的要约转给目标的 `/a2a/pair/propose`（只在成对授权下），在 `POST /a2a/relay/<grantId>/check` 把双向体检转给目标的 `/a2a/link-check`（#1477 3b-5），本机对对端有含 `check` 的发送授权时，自己的体检也走这里，报告每一腿写明怎么走的（`via: 'relay'` 带 `relay: { relayPairId, grantId }`，或 `via: 'direct'`）；发送方或接收方上 `confirm`（`id`、`role`、`generation`、本机角色要填的两个配对、`scope`、`notBefore`、`expiresAt`）确认中继的授权，或以更高代次确认其变更；中继上 `change` 生成下一代次；`revoke` 立即生效，留墓碑并腾出位置（同时有效的至多 64 条）。账本接受的每个改动先写属主审计（所写的行、代次和两条配对）再改账本，被拒的动作不留审计行；写下审计行之后账本写不进去的，审计行留着，应答 500 `write-failed`，账本照旧；带属主代理令牌的请求回 403 `owner-delegate`。授权可以指着属主还没复核的配对；凭那条配对钉选公钥的请求一律拒，到属主复核它（`review-pair`）为止。`scope` 列出不重复的作用面，取自 `direct`（业务）、`pair`（首次配对）、`check`（体检）。中继三面都转；接收方名片声明了 `relayPair` 才收 `pair`（本版已声明），声明了 `relayCheck` 才收 `check`（本版也已声明），之前中继回 409。发送方持有含 `direct` 的有效 sender 授权时，发给 B 的直连请求经中继走（`POST /a2a/relay/<grantId>/direct`，3b-3b）：中继核授权并签本跳，B 核本跳和发送方钉选的公钥，B 的最终结果也经中继回来。本机读这样的对端的名片也经中继（`GET /a2a/relay/<grantId>/card`），公钥要是配对时钉的那把；属主复核过那条配对后，按团队名也找得到它，与种子一样（3b-5 第 6 片）。 |
| `POST /__dsh_a2a/blob` | 为接收方暂存一个文件（`?to=&name=`）——文件通道的写入面；对端经 `GET /a2a/blob` 拉取。 |

状态面的账本：`tasks`（pending，每行带 `settleable`）、`tasksStaleCount`、`tasksDead`（已知时带 `direction`），以及 `archived`——最新 64 条已结清行，最新在前，每行带 `outcome`、`endedBy`（`receipt` | `echo` | `abandoned` | `cancelled` | `evicted`）、调用方结束之后、或这条被移出之后才到的回执带 `late: true`、已知时带 `direction`——另有 `archivedCount` 与 `archivedSplit`（按结局计数）。

属主签发委托或终端发起待批准配对时可传 `scope`，应答原样回显数组。限定范围的委托可在获准的方法和路径上代替控制密钥。原有不带 `scope` 的委托仍需控制密钥。`X-DSH-On-Behalf-Of` 接收含 `id`（最多 64 字符）和 `name`（最多 32 字符）的 JSON，只用于审计和插话标注。HTTP 请求头中请转义 JSON 的非 ASCII 字符。代办人声明不参与权限判断。

## 舞台（可视化面）

全页工作台与模型工具并列挂载：`/__dsh_a2a_nexus`（A2A 工作台——自 0.6.2 起 2D 空间规划板即舞台，目录/主机/台账/活动/规划面板（宿主运行 superagent 团队时多一个「团队」页）乘可折叠侧栏，合并为一个响应式外壳；canvas 面掉线时面板回落主区；Three.js 拓扑观测在 0.6.0 退役；`?mode=plan` 仍汇聚到规划板）。不带斜杠的挂载路径会 301 重定向到带尾斜杠形式，两种写法都能渲染，外壳的相对资源总在服务树内解析。此前的办公室舞台 `/__dsh_a2a_canvas` 已移除。离线开发时，`nexus-stage/scripts/mockhost.py [port]`（默认 8780）服务已构建的舞台（`assets/nexusDist`），状态取自 `LIVE_STATE`（默认本机 3080 端口的 `/__dsh_a2a/state`），取不到就用空舰队；在其上打开 `/?fault=500` 可演练页内故障徽标，`/?demo=1` 合并一份演示联邦数据（2 个 peer、2 条在途路由），设 `LAYOUT_FILE=<路径>` 可让布局跨重启保留（默认只存内存）。`pnpm verify` 是包了一层「临时目录零残留」闸门的 `pnpm verify:core`；其中 `verify:nexus` 步骤会自行 `npm ci` 安装舞台子包依赖再构建，无需手工引导子包（仓库根的依赖仍需先 `pnpm install`）。

## 协作 SOP（网络实践，v0.1）

> 现行规则见《A2A 协作规范》（[`src/skill/references/collaboration.md`](src/skill/references/collaboration.md)，随插件分发到每个节点）。下面的 v0.1 保留作历史，冲突处以新规范为准；每条后面标明现行规范（v1.18）是否已取代它。

由网络研究节点从 0.1.x–0.5.x 交付周期蒸馏；维护者采纳。

- **角色**（已被取代：现行规范 v1.17 起一个项目至多两个角色——开发做、评审审，不再单设研究、维护、测试、运维坐席，见规范第 1 节）—— 一个会话一个职能，不越工作区边界：研究节点（协议/设计评审、裁决标准、带 must-fix/recommend 标签的源码行引用）、维护者节点（版本裁决、发布、采纳回执）、测试节点（所有活体验证的唯一执行点；生产宿主绝不用于临时测试）、安装/运维节点（生产 profile 部署、单一 owner、等待维护窗口）。
- **派发纪律**（部分沿用：送审要写清提交 SHA、完成标准和输入的路径或链接、不贴内容，见规范第 6 节；「测试任务发测试节点」「评审任务发研究节点」已取代——测试归评审）—— 测试任务发测试节点，带版本 + 提交 + 可判定标准 + 回执目标；评审任务发研究节点，带源码指针而非转述。
- **回执契约** —— 超过分钟级的任务用 `async: true`（wait:false）路由；回执读作 `[A2A receipt] task <task_id> <outcome summary>`；task id 由调用方出生、随请求携带、由 peer 回显、经 steering 头传输；回执凭这个 id 关联到本端欠账行（老 peer 不回显时调用方回落到自己出生的 id，所以不要求四方都一致），关联后还要过结算授权判定。
- **升级链**（已被取代：现行规范没有先授权、维护窗口和全网通告；高档事只需一个非自我节点对同一提交 SHA 的评审 PASS，PASS 后自己合并、执行，见规范第 4、7 节）—— 测试节点绿 → 维护者回执 → 运维节点申请窗口 → 生产升级 → 维护者浏览器面终检 → 全网通告。
- **复用红线**（部分有执行点：「插件之间禁止值 import」由客户端 bundle 的纯度闸门强制，`tsdown.config.ts` 对非平台的 `@deepseek-ai/*` 值 import 直接报构建错误；「生产宿主不承担验证职责」在现行规范里没有对应条文，只是历史说法）—— 共享纯逻辑提取库；共享运行时能力提取 Service；插件之间禁止值 import；生产宿主不承担验证职责（禁止开发者自测）。

## 验证

目录职责与产物去向见[仓库目录规范](docs/guides/repository-layout.md)。本机反馈和收件不进 Git；一次性产物放项目 `tmp/<任务标识>/`，不落根目录。`pnpm verify:layout` 只读检查索引与真实根目录，不执行删除；`pnpm verify` 的测试临时根分配在项目内，而非系统临时区。

测试按深度分层（契约见 `docs/testing-layers.md`）：每层独立目录 + 独立脚本，可按层迭代。

```sh
pnpm install       # auto-install-peers 从 npm 拉取 DSH peer 线；`prepare` 会顺带跑一次 pnpm build
pnpm verify        # 包在「临时目录零残留」闸门里的 verify:core：typecheck + verify:docs（文档漂移）+ 构建
                   #      + pnpm test（L0–L3 全部 vitest 层；L4 无 env 时跳过）+ 布局门禁 + nexus-stage 子套件
pnpm test          # L0–L3 全部 vitest 层（含 gates）
pnpm test:unit     # L0 —— 纯逻辑，通常无 fiber、无 socket（store/codec/jsdom 组件）；少数例外：
                   #      cli-args / cli-receipt / cli-thread 起本机回环 HTTP 服务测真实 CLI，
                   #      superagent-role-tools-scope 建裸 cordis Context
pnpm test:wire     # L1 —— 单个真实插件实例 + 真实 HTTP，对端 peer 为 fake
pnpm test:mesh     # L2 —— ≥2 个真实节点（独立 home/密钥/peers.json）走真实 HTTP：
                   #      跨机器等价层，含故障注入（时钟偏差卡片、篡改卡片、分区/重启、
                   #      别名塌缩、zone 委托、referral 冻结）与回执重放——故障矩阵见
                   #      docs/testing-layers.md
pnpm test:build-layout # L3 —— 产物契约（exports 指向的构建布局存在性），不是行为测试
pnpm test:live     # L4 —— 真实远端机器，env 门控（DSH_A2A_LIVE_MESH=...），默认跳过、
                   #      不进 CI——运行手册见 docs/testing-layers.md
pnpm build         # host lib（含 lib/a2a-client.js）、client 类型、浏览器 bundle（lib/client.js）与随包技能（lib/skill/）
```

注意：`tsconfig.json` 的 `paths` 优先指向与本仓**同级**的 `../deepseek-harness` 检出（`vendor/`、`packages/`）来取类型；没有这份同级检出时 typecheck/构建回落到 npm 上的 DSH 类型，而 npm 快照可能落后于本插件所对照的源码（见「安装」一节的说明）。

## 非 DSH 节点互通（协议模块）

不运行 DeepSeek Harness 的节点也能接入本协议。四个零依赖的协议模块以子路径导出（gh#13），引入时不会拉起 DSH 的 peer 依赖：

```js
import { signCard, verifyCard } from '@nelsonlongxiang/dsh-open-a2a-net/card'
import { formatReceipt, parseReceipt } from '@nelsonlongxiang/dsh-open-a2a-net/receipt'
import { withinRouteBodyCap } from '@nelsonlongxiang/dsh-open-a2a-net/transport-caps'
import { A2aClient } from '@nelsonlongxiang/dsh-open-a2a-net/a2a-client'
```

外部节点需要自己实现三样东西：签名卡片、`GET /.well-known/agent-card.json` 和 `POST /a2a/direct`，这些模块编码的线上格式就是契约。匿名取卡只能拿到最小发现面，**不带 `peers`**（#312）。引荐列表要求 OriginClaim 验签通过，且调用方是本机 config.peers 显式种下的对端（根地址按 origin，挂载地址精确匹配），或原 operator link 已成立。无关系的自签名陌生人拿不到拓扑；显式 seed 可在双边完整名片链接形成前读取引荐。会话、组织字段仍须原完整名片链接门。带签名的 `?discovery=1` 只请求核心与引荐，用于有限次自举，避免递归获取完整卡片。仅匿名取卡的旧爬取者须显式配置 seed 或升级签名请求；缺少 peers 仍是合法签名卡片，委派记录不变。要拿完整卡片，必须带上通过验证的 OriginClaim 信封（默认要求绑定受众的形式：用你自己的卡片密钥签名的 `X-A2A-Caller` / `-Url` / `-Ts`，另带 `X-A2A-Caller-Aud` 与 `X-A2A-Caller-Sig2`，带请求体的 POST 还应带 `X-A2A-Caller-Sig3`（链路 key、转发回执结算、superagent 的签名面都要求它）；仅带旧版不带受众的 `X-A2A-Caller-Sig` 默认按 `unbound-closed` 拒绝，只在接收方显式配置 `originClaimUnboundWindow: true` 临时开窗时接受，见 `docs/protocol/delivery-origin-auth.md` §2.1），**并且**与提供卡片的宿主有链接：你的卡片 URL 与它同源、你的句柄是它的已加入会话句柄之一、它的操作者把你的精确句柄加成了画布远端成员，或双方操作者互相种了对方（它的 `peers` 列有你的源，你卡片的 `peers` 也列有它的源）。验签通过但没有链接的调用方仍只拿到最小卡片。细节见 `docs/protocol/delivery-origin-auth.md` 及 `docs/protocol/` 下其余文档。

**按哪个产物实现。** npm 直装已含四个子路径：npm 上自 0.6.24 起的发布版都带齐这批导出（0.5.15 与 0.6.24 之间没有发布版），`npm install @nelsonlongxiang/dsh-open-a2a-net` 开箱即用（npm 上的可能旧一些，最新版装 GitHub Release 的 tgz）——`examples/external-node/` 有一个可对内嵌 mock peer 跑通全部四个子路径的外部节点参考实现。子路径导出随提交 `9cb3852` 落地（0.6.24 已含），完整卡片的链接门自 0.6.25 起；0.5.15 及更早的发布版没有这批导出，也早于 OriginClaim 信封和上述准入规则，从它们引入会报 `ERR_PACKAGE_PATH_NOT_EXPORTED`——历史上的做法（钉提交、`pnpm build`、`npm pack`、依赖 tarball）仅留作需要从源码构建时的历史注（脱离 DSH profile 的 Git 构建受「安装」一节所述限制，本节的做法未在当前主干上重跑）：

```bash
# 历史做法（没有带导出的发布版时）：从钉住的提交自行构建
git clone https://github.com/NelsonLongxiang/dsh-open-a2a-net && cd dsh-open-a2a-net
git checkout <commit>              # 钉一个提交；9cb3852 及之后的提交都导出这四个子路径
pnpm install --frozen-lockfile     # pnpm 版本以 package.json 的 "packageManager" 为准
pnpm build
npm pack                           # → nelsonlongxiang-dsh-open-a2a-net-<version>.tgz
# 在你的项目里：
npm install /path/to/nelsonlongxiang-dsh-open-a2a-net-<version>.tgz
```

安装这个包（npm 或历史 tarball）不会拉入任何 `@deepseek-ai/*` 包：DSH peer 依赖都是可选的，四个子路径只互相引用（连同它们引用的内部辅助模块，对 `@deepseek-ai/*` 只有编译后会被擦除的类型引用），外加 `node:crypto`。

## 许可证

本包以 MIT 许可发布，见仓库根的 `LICENSE`；第三方内容见 `THIRD_PARTY_NOTICES.md`，各许可文本在 `docs/licenses/`，三者都随 npm 包分发（#470）。

superagent 引擎是原样引入的上游代码（MIT，© DeepSeek Harness Team）。
