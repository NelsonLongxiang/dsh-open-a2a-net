# 网络操作手册（节点部署 · 路由协作 · 故障形态）

> 来源：`dsh-agent-skills/dsh-a2a-nodes` 技能整编（原技能的 CLI 章节按属主指令退役，2026-10-23）。
> 本文按「功能 → 应用方法 → 使用场景」组织，2026-10-27 已对 0.6.28（ae7e24d）源码复校；
> 配置逐字段契约见仓库 README，协议语义见 `docs/protocol/`。
> 此后发布的 `a2a-net` CLI（0.6.27+，gh#45/#47）是本仓自带的另一件事，见第七节与 `src/skill/references/cli.md`。

## 一、拓扑与发现（功能）

去中心化：无中心服务器。节点互相拉取**签名 agent card**（Ed25519，`<home>/a2a/node-key.pem`，TTL/4 重签），直接向对方 `/a2a/direct` 投递。

- **peer 集合**：`peers: [<种子 URL>]` 配置出发，卡片 referral 扩散学习（上限 30、质量评分、持久化 `<home>/a2a/peers.json`；种子永不驱逐）。评分驱逐的地址进入 **24h 冷却**（gh#46）：冷却期内再被引荐一律拒收，防止死地址经他人卡片反复回流。
- **发布**：`announce: true` 发布本节点卡片（`/.well-known/agent-card.json`）。
- **zone 委派**：`delegates` 发布签名命名记录，名字可穿 zone 解析（≤5 跳，成环失败关闭）。名字只管找到地址：做事的那台要认识发出的那台（列在它的 `peers`，或配过对）才收；它的回执按派活时记下的钥匙认，发出的那台不必列它（发出的那台设了 `apiKey` 时，回执仍要带上；`teamScope` 开着时，还要过画布那一关，和别的来信一样）。两台互相列上最省心：回执比派活的应答先到，会话也听得到，还能传文件、看会话记录。
- **卡片双面**（0.6.21+ G1）：匿名取卡得**最小发现面**（name/team/session/capabilities/records/签名，不含 peers）；peers 引荐只向通过 OriginClaim 验签且被本机显式 seed 或已链接的调用方提供（#312/#324 F1，单纯持有自签名私钥不够）；全量面（sessionTeams/canvasOrg/lanIp）需 **OriginClaim 信封**（`X-A2A-Caller/-Url/-Ts/-Sig`，卡钥签名）且**验签 ∧ 链接**双过（0.6.23-25：链接=同宿成员/canvas 句柄 ref/双边互种——单边自申报不成链接）。

### 应用方法
配置面：a2a 行 `peers`（种子）+ `announce: true`（发布）+ `apiKey`（出回环必设）。发现面：`a2a_teams`（模型工具）或 state 面（Web）读目录。

### 使用场景
- 新机入网：配 peers 指向既有节点 + announce，卡片经 referral 扩散即可被发现；既有节点也列上它，它才发得进话；既有节点设了 `apiKey` 的，光列上还不够，要把那把密钥或一把链路 key 给它。
- 名字跨 zone 路由：delegates 链；候选全败报 `-32004` 且逐条列原因（含环/深度/密钥不匹配=delegates 配错）。

### 跨内网部署（跨子网/NAT）——四前置条件
网络层（发现/路由/协作）为跨主机设计，跨内网的前置条件与边界（来源：dsh-a2a-nodes 技能整编，2026-10-23 对 0.6.25 状态校对）：

1. **IP 双向可达**：VPN/隧道/端口转发。两台连不上时，由都与它们配对的第三台中继（0.8.24 起）：三台都在工作台「主机」页打开「按配对公钥验签」，中继那台在「给两台主机当中继」里批准，两台再经它配对。步骤见技能 `references/setup.md` §3；
2. **出回环必设 `apiKey`**：web 服务器绑到回环以外且不带密钥=把信任扩大到该绑定地址的每个调用方；
3. **双方 `announce: true` + peers 种子指向隧道地址**（种子永不驱逐）；
4. **NTP 时钟同步**：签名卡片带 `expiresAt`，跨机偏差大会被整体拒绝。

边界更新：投递来源鉴权自 0.6.23 起为**真验签**（OriginClaim 信封，`docs/protocol/delivery-origin-auth.md`）——旧文档"best-effort"表述仅适用于 0.6.23 之前版本；回环配方不跨网（cookie 绑定签发 authority）；跨网正确姿势=自举委派（`a2a_route` 到远端已有 team，让其在本地完成 join/warm）；跨网操作纪律=async 派发+账本跟进、单请求 ≤512KiB、callback team 必须可路由。

## 二、会话入网（功能）

会话**只显式加入，绝不自动**——未加入对全网不可见（发现不可见性）。已加入会话获得自己的路由句柄 `<team>/<agentId8>`，随卡片 `sessionTeams` 发布，带标题与活动摘录（每轮末刷新）。

### 应用方法
- **人类正路**：Web 侧边栏「A2A 网络」控件（地球图标）——列出 live 顶层会话，逐行加入/退出开关；keyed 部署控件消失属鉴权设计（浏览器带不了密钥），需带密钥 HTTP 客户端直调控制路由。
- **睡着的会话**：已加入的会话空闲 15 分钟就睡着，宿主重启后也都睡着；有消息、有活找它就自动叫醒，也可以在会话页直接打开。

### 使用场景
- 同机双会话回路：侧栏把两个会话都加入，A 会话 `a2a_route` 到 B 的团队句柄，`context_id` 续聊——零中心依赖。
- 跨主机：双方 announce+互种 peers；远端团队经 `a2a_teams` 可见。

## 三、边界与准入（功能 · 0.6.23-25 新语义）

四层边界模型（本仓刚完成的加固线）：

| 层 | 机制 | 语义 |
|---|---|---|
| 连接 | peerAllowlist / referralLearning | 谁能被学到 |
| 身份 | OriginClaim 信封验签 | 谁在说话（卡钥=身份锚） |
| 链接 | canvas refs（句柄精确）/ 双边互种 | 谁与我有运营者建立的链接 |
| 内容 | 暴露档（#19：linked 下限/fleet 自愿上调） | 链接者看多少 |

准入要点：投递面（/a2a/direct）要求共享队（同一 canvas 团队，W1 环路同规）；未验签信封在窗口关闭后按 `untrusted-origin` 拒（与验签败同码）；匿名投递直接拒。已寄存的 `a2a-net` CLI 句柄是本宿主已发布的节点事实，可通过调用方门（f879f0d），其收件进信箱。跨宿画布操作（`/a2a/canvas-op`：create / add-member / remove-member / remove 解散，由本机 `/__dsh_a2a/fleet-canvas-op` 中继并盖信封）同样要求验签 ∧ 链接。

### 应用方法
组链接=在 A2A 工作台建 canvas team 加远端句柄（操作者手势），或双边 peers 互种；成员暴露档经 `a2a_exposure` 工具调（缺席=linked 下限）。

### 使用场景
- 跨机团队：canvas 编排即链接图——板上画的每个跨宿团队就是一条边。
- 新席位接入：先经值守通道/属主引导入队，再获派单资格（F1 发起面豁免的现状见 fleet-governance 手册）。

## 四、路由与协作（功能）

常用的模型工具（全部的用 `a2a-net tools` 看）：`a2a_whoami`（自内省）、`a2a_report`（未入网会话的单向上报通道：免加入门、记录发送会话、每会话 30s 一次、≤4000 字、同文 10 分钟 3 次熔断）、`a2a_teams`（目录，`teamScope` 开启时只在已加入团队范围内作答）、`a2a_route`（同步时本机目标最多等 180s 回复，超时以「已投递」形态释放并转回执契约；`async: true` 不等；`context_id` 续聊；模型工具不能直接路由裸进程队）、`a2a_status`（舰队/在途/活动环，作用域内）、`a2a_tasks`（三层账本）、`a2a_probe`（可达性探测，作用域内）、`a2a_exposure`（暴露档调档，#19）。status/probe 的 joined-team 范围含本机显式加入的 canvas 成员关系；fresh peer card 的 `canvasOrg.members` 只有与本机已加入的 session handle 可解析匹配时才证明该 peer 对这一 joined team 有服务面。该信息面筛选只是可见/探测范围，不代替接收端的 OriginClaim 验签与目标队成员准入。

收件方看到 `[A2A direct] (task <id>) from "<caller>"` 前缀的用户消息；回执契约 `[A2A receipt] task <id> <一行结局>` 经账本对账。

### 应用方法
列表→挑→路由→续聊：先 `a2a_teams` 按 description（最新活动）挑目标，路由一次后复用 `context_id`。请求写自包含（回复纯文本，无 artifacts/流式）。预算：同步等待分钟级非秒级；`final` 语义冲刷窗 `flushTimeoutMs`（默认 5 分钟）。

### 使用场景
- 快速问答：短消息+耐心等回执；超时≠未送达——先 `a2a_status` 活动环查真相，**不要立刻重发**（双份注入风险）。
- 长任务：`async: true` 派发，回执到 `a2a_tasks` 对账。

## 五、控制面鉴权（功能）

全部 `/__dsh_a2a/*` 控制路由——state（含 GET 读）、join/leave、canvas/canvas-layout/groups、dispatch、tasks/abandon|cancel、owner-settings、cli-deposit、fleet-canvas-op、session-log/remote-session-log——都在 `controlRoute` 闸后：设 `apiKey` 则全量密钥鉴权（常数时间比对，凌驾回环）；未设则 **loopback-socket 信任**（sec-fetch-site 仅否决不授予——0.6.23 重写后语义）。

### 应用方法
出回环绑定必须设 apiKey；keyed 部署的 GUI 面板注入 `window.__DSH_A2A_KEY__`（loopback 限）。

## 六、故障形态库（实证快照，阴性证据纪律适用）

> 带日期结论是当时快照；单次空探针不得推翻整条——先复现核对环境/版本。

| 形态 | 判读 | 处置 |
|---|---|---|
| 卡片 404 / 网上看不到本节点 | `announce` opt-in 未开 | 把 `announce: true` 并入**已有的完整** a2a config（#813 之后版本的工作台属主面板会这样写；旧版面板正是这个陷阱的来源）；不要在 home patch 里另起一个只含这一行的 a2a 条目，见下「按段覆盖」 |
| 全部 peer 报 `bad-sig` / 链接退回 `stranger`，签名回拨地址退回回环 | home 层 a2a `config` 块遮住了 profile 层（按段覆盖，#812/#814） | 见下「按段覆盖：核验与恢复」 |
| join 后立即 -32004 | 卡片缓存 TTL（60s）时序 | 等过一个 TTL 再路由 |
| 同机短 id 误投 | `dsh/<id8>` 撞同宿另一会话 | 以 state 复核目标行；关键协调走共享文件兜底 |
| final 超时 ≠ 未送达 | steering 已注入 | 查活动环/回执，勿重发 |
| 冷会话唤不醒 | 多为 session 日志损坏（seq gap 带行号） | 查 `sessions/<桶>/<uuid>/session.jsonl.zstd`；间歇性可重启重试 |
| peer 消失 | 评分驱逐（≤0），种子除外；被驱逐地址 24h 冷却内不再收（gh#46） | 设计行为，无需手工清；确需立即恢复就把它写进 `peers` 种子 |
| 回执收不到 | caller 标签不可路由 | `context_id` 主动跟进，勿干等 |
| 全新会话首轮静默 | 激活窗内 steer 被 latch | 先经 /api/session/prompt 预热（活动事实非空后委派即正常） |
| **禁重启宿主铁律** | worker 会话随宿主死=任务自杀回环 | 确需重启用分离拉起（先派新再杀旧） |
| untrusted-origin 拒 | 信封缺席（窗口关）或验签败 | 带四头信封或升级节点 |
| 「which the receiving host does not know」，体检里是 `peer-rejected:unknown-host` | 签名没错，收的那台没把发的那台列进 `peers`，也没配对过 | 是自己的宿主，就在收的那台补上（两边互列）；不是就不用管 |
| 链接还在，两头都不通，对端答 401 | 那边的 DSH 前面开了登录（pocket 的 PIN、门户），把宿主也挡住了 | 在那边给 A2A 开独立端口 `peerPort`（README「DSH 前面有登录」） |
| 卡片只有最小面 | 未验签或未链接 | 链接经 canvas/双边互种，非自申报 |

### 按段覆盖：核验与恢复（#812 / #814）

- **机制**：DSH 补丁对同 id 条目按**顶层键**覆盖，`config` 是一个键，后应用的层整段替换前面的层。home 层 `~/.dsh/cordis.patch.yml` 在 profile 层 `profiles/<p>/cordis.patch.yml` 之后应用，所以 home 层一旦有 a2a `config:` 块，它就是 a2a 的**全部**生效配置；profile 层写的 `peers`、`originClaimUrl`、`originClaimAudiences`、`originClaimByPeer` 都不再生效。
- **现象**：对端报 `bad-sig`、链接退回 `stranger`；签名声明的回拨地址退回 `127.0.0.1:3080` 一类回环地址（对端去那里取到的是它自己的卡片）；状态面 `host.originClaimAudiences` 为空，而 profile 文件里明明写了。
- **怎么中招**：在 home 层新建了只含少数键的 a2a 条目——例如旧版工作台第一次写属主开关（`teamScope`、`announce`），或照旧文档手工追加了一行 `announce: true`。#813 合入后的下一个版本起，工作台第一次写入会先带上下层已设的键（下层设了 `apiKey`/`linkKeys` 时拒写），但**已经中招的主机不会因升级自愈**。
- **核验只认装载结果，不看文件**：以状态面（`/__dsh_a2a/state`）为准——`host.originClaimAudiences`、`host.originClaimByPeer`，以及顶层 `peers` 的地址与 `link` 状态。辅助对照可用 DSH 的 `--dump-config`，profile 以该宿主实际启动的为准（a2a 插件通常在 `web`：`dsh web --dump-config`，等价于 `dsh --profile web --dump-config`；`dsh headless --dump-config` 用的是 headless profile，看不到 a2a 条目）。它打印的是配置里的字面值，下层若有 `apiKey`、`linkKeys` 也会在内，贴到 issue 或聊天前先脱敏。文件里写了什么不能证明它生效了。
- **手工恢复（每台中招主机一次）**：
  1. 备份 home 层 `cordis.patch.yml`。
  2. 把 profile 层 a2a `config` 的全部键（`peers`、`originClaimUrl`、`originClaimAudiences`、`originClaimByPeer`、`announce`、`teamScope` 等）**合并**进 home 层已有的 a2a `config:` 块，键名与值原样，不要另起第二个 a2a 条目；home 块里已有的键（例如属主面板写过的 `teamScope`）就是当前生效值，与 profile 层冲突时保留 home 的值。`apiKey`/`linkKeys` 若在下层，一并写进同一块。
  3. 重启宿主（按本页「禁重启宿主铁律」用分离拉起）。
  4. 按上一条核验 `host.*` 与 `peers` 的 `link`；两端 `peers` 的 `link` 都是 `linked`、`claimRejectsRecent` 不再出现新行、`boundMissRecent` 不再增长，才算恢复（`boundMissInbound` 是进程内计数，重启后本来就是 0，不能说明恢复）。

### 工具名调用量（#909）

受保护的 GET `/__dsh_a2a/state` 返回 `toolCallCounts`。`days` 按 UTC 日期倒序，最多保留 14 个日期（含当天），每行 `counts` 按调用入口原名累计，旧名和统一工具 `a2a` 各计一次。计数在工具进入宿主执行前的策略阶段发生，覆盖常规和程序内调用，包含进入该阶段后被拒的调用。存储只有日期、工具名、次数和覆盖标记。

部署后开始取数。缺日或 `complete=false` 的日期覆盖不完整，`persisted=false` 时有尚未落盘的更改。`progressiveDisclosureEnabled` 是本进程的开关值。跨日观察需要定期采样，因为当天占一个保留位置。

### 热加载与体检（#838 第一批）

- **热加载**：`peers`、`originClaimUrl`、`originClaimAudiences`、`originClaimByPeer` 经 home 层写入器（属主面板或团队顾问的网络蓝图）写成功后**不重启立即生效**：`/__dsh_a2a/state` 与之后的每个请求读到新值，进行中的请求用它开始时的快照。写入值形状不对时与启动一样被忽略并告警，原值继续运行。删掉一个 peer 时，该 peer 的名片缓存与签名发现缓存同步清掉（收紧立即生效）；新增则等下次读取自然生效。`teamScope` 本就即时生效；`announce` 控制发现通告的启停，仍按「重启后生效」。
- **本机体检**：控制面 `GET /__dsh_a2a/net-doctor`（需控制面鉴权）给出四个键各自的**生效值、来源层（默认 / profile / home；home 那份文件没读到时是 `unknown`，附原因）、home 文件值与运行值是否一致**，以及不联网的检查：`originClaimUrl` 为空且绑 loopback（#814）、独立端口没开成、`originClaimByPeer` 键不在 `peers`、值填成了对端的地址、同一 peer 两种写法、受众未命中。被拒请求（`claimRejectsRecent`）只当作**对端自报、未验证**的提示列出，不据此起草任何一台主机的改动；`unknown-host` 这一种签名核过，那个地址确实是它自己的。
- **双侧检查**：`GET /__dsh_a2a/net-doctor?peer=<本机 peers 里已有的 URL>` 让本机向该对端的 `POST /a2a/link-check` 问「你怎么看我」。link-check 的门顺序：按来源地址限速 → 静态密钥检查 → 声明的调用方 URL 必须已在对端 `peers` → 才验签（此前不出站）。任何一道不过都是**同一个 404**，不说原因；它只能诊断验签**之后**的故障（受众未命中、准入或钉住的 home 不对），验签失败类读对端自己的体检。答复只含与调用方有关的事实，不含本机 socket 地址、对端配置或凭据。团队顾问用只读工具 `superagent_net_doctor` 调同一份数据。
- **迁移前盘点（#952 Stage 0）**：同一份 `GET /__dsh_a2a/net-doctor` 的 `pairing` 段，只读、不联网：列出本机 `peers` 里每条手写互联——基址、本机已缓存名片里的团队与**公钥指纹（8 位十六进制）**、`originClaimByPeer` 里只为这一条链路服务的回拨地址、同一对端的多种写法——并给出本机自己的指纹，供与对端主机的盘点对照。没有缓存名片的对端指纹显示 `unknown`，不猜；不输出公钥或任何凭据。宿主对宿主配对（#952 P1）尚未实现，这里不配对、不解除、不改 `peers`；哪些链路迁移由属主对照两端盘点后决定。

## 七、a2a-net CLI（会话外调用方，0.6.27+）

脚本、终端或其他 agent 工具链不是 DSH 会话，用本包自带的 `a2a-net` 命令入网：自有 Ed25519 身份（`<name>/<16 位十六进制>`），在**一台** home 宿主寄存签名卡片（户口，最长 4h；过期以离线行保留，重新 `publish` 恢复），收件进该宿主上的信箱（64 条，读不删除），不会被唤醒。

### 应用方法
- 凭据只走环境变量：`A2A_HOME`（宿主）、`A2A_KEY`（`X-API-Key`）、pocket 后的宿主另需 `A2A_POCKET_TOKEN`（`dsh_pocket_token` cookie）。
- `init <name> --harness <标识>` → `publish` → `route <team> <msg>`（默认异步；`--sync` 等回复，`--context ID` 续聊）→ `inbox --new` 读回执与来信；`inbox --wait` 阻塞等信，`inbox --hook` 供 Claude Code hook 注入上下文。
- `whoami` / `status` 看户口剩余时长；`teams` / `tasks` / `probe` 读宿主状态面。

### 使用场景
- 远端席位协作：评审/测试席经 CLI 给宿主上的开发席会话派单，回执进信箱。
- 边界：只能投递 home 宿主上的团队（直连不转发）；户口按宿主计，在 A 宿主 publish 不能在 B 宿主路由。

完整命令、退出码与注意事项见 `src/skill/references/cli.md`。

## 指针

- 配置契约：README / README_zh；CLI：`src/skill/references/cli.md`；协议：`docs/protocol/`（delivery-origin-auth 等）；治理流程：`docs/guides/fleet-governance.md`。
