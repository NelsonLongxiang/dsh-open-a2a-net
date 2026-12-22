# 发布纪律（release discipline）

> 2026-10-21 立，源自 K3 测试章前瞻（cordis 事故线收尾）：两项与「锁重生成 × 环境策略」
> 交互的坑，已实测咬人，故入档为纪律。

> 2026-11-10（#569）：预览版从 npm 回读、核对通过后，立即单独提交一次「记录已发布」：把该版本一节的标题改成「已发布到 npm 的 preview 标签」，并写上状态行（标签指向的提交、npm 发布时间、shasum、integrity、回读结果）。不要等到下一版发版时才顺手改。

## 下一版（版号未定，尚未发布）

本节在发版前由发版 PR 补全；有不能漏的升级注意时先记在这里。

## 0.8.20（正式版，发布为 GitHub Release）

- 发布方式：同 0.8.19，只发 GitHub Release，包括附注标签、说明和 `npm pack` 的 tgz 附件，不发 npm。npm 上 `latest` 是 0.8.12，`preview` 是 0.8.10-hotfix.8。
- 截点与发布：
  - 发版 PR 以分支名 `next/0.8` 为基线。
  - 合入后，在合并提交上打附注标签 `v0.8.20`，在该提交的干净检出上 `npm pack`，tgz 作为 Release 附件，Release 标为 Latest。
  - tgz 的字节数、SHA-256 与 SHA-1 写在 Release 页面上。
- 范围：`v0.8.19`（`5a191e5e`）之后合入 `next/0.8` 的 4 个 PR，用 `git log --first-parent v0.8.19..<截点>` 逐个核对。
- 本次发布不含节点装版。

### 升级注意

- **空闲的团队成员从这一版起真的会睡**：装了模板插件（0.25.0 起）的宿主，到 0.8.19 为止一名成员都没卸载过（#1627）。装上这一版，本机团队成员空闲满 `superagentIdleUnloadHours`（默认 4 小时）、手上没有事，宿主就把它卸载，腾出它占的内存。会话记录都在盘上，派给它的活、属主的话、队友的消息会把它叫醒；日志越大，叫醒越慢。
  - 谁睡着、谁为什么没睡，在工作台的目录、画布和团队成员里看（#1630）。
  - 不想让成员睡：设 `superagentIdleUnload: false`，或设环境变量 `DSH_SUPERAGENT_IDLE_UNLOAD=0`，重启宿主后生效。
  - 总工、观察者、助理和没进团队的会话，这一版不睡。
- **宿主重启以后**：宿主不记得重启前谁睡着。`wakeReconcile` 开着时（默认），已入网的会话会被一个个加载回来，空闲够久再睡。关着时它们是冷会话：属主的话和队友的消息照样叫醒，派活要先打开它，或者把 `superagentWakeColdMembers` 设为 `true`（默认 `false`）。
- **回退**：本版不改任何账本的格式，回退到 0.8.19 照读；回退后成员照旧不睡。
- **补正 0.8.19 的升级注意（#1626 评审）**：
  - 能走到属主证明、看到 503 说明的还有一种：带 `decision.decide` 作用域的属主代理令牌，去决只认浏览器属主的卡。
  - 0.8.18 一节补正的「先被控制面关卡拒」有一个例外：没设控制钥匙的宿主，在本机回环上打开不会先被拒。
  - 卡上解绑工单（#1265）、停掉孤儿单（#1330）的选项，有作用域的代理令牌也被拒成 403。core 0.3.0-rc.3 的宿主上，只有没有作用域的旧令牌能做。

### 新增

- #1628（#990）：对睡着的成员说话会先把它叫醒，加载好再送进去。以前只有团队派活会叫醒它，属主的话和定时投递、队友的消息、助理的 `session prompt`、观察者投的卡都被拒收。最多等 30 秒，没叫醒就照实答「没在运行」，之后不会补送。
- #1629（#990）：睡着的成员留在网页的会话列表里，名字、预设、目录照旧显示；正被网页打开的成员不睡；空闲从加载那一刻起算。
- #1630（#990）：工作台分开标出睡着的和冷的成员，写明从什么时候起睡；空闲已经够久、还没睡的成员写出被什么事留住。状态接口里已载入的成员带 `awake`，睡着的带 `asleepSince`。待办里不再列睡着的成员；选总工的下拉框给没载入的会话标「（未载入）」；网页一打开某个会话就报给宿主，不等下一个 10 秒。

### 修复

- #1627（#990）：查模板插件的待发卡片时问了它不认识的状态，结果装了模板插件的宿主上空闲卸载和成员重置从来没有生效。会话清单读错了 id，已入网、没载入的会话在状态和面板里一行都没有。
- #1628（#990）：成员名下的子代理还在跑、有定时投递在等它时，不卸载。模板插件里有卡片在等不再挡住卸载：卡片存在插件自己的库里，成员下一步照常收到。
- #1629（#990）：团队设了派单前准备命令（`prepare`）时，睡着的成员读不到工作目录，工单直接失败；现在读得到。跑在宿主外面的子代理（Codex、Claude Code）也算在成员名下。
- #1630：A2A 面板里点一条活动记录，现在会打开那个会话。以前在插件支持的宿主上点了没有反应。

### 已知限制

- 经中继首接与只经中继可达的对端（#1477 3b-5）：
  - CLI 名片（`/a2a/cli/<handle>`）R 不转。家在只经 R 可达的主机上的 CLI 客户端，本机读不到它的 CLI 名片：回执回送与在线核对、体检里核调用方 CLI 的家、画布准入、请求恢复都用不上它（3b-6 之后再做）。
  - 经 R 读到的名片如果带着 `peers` 推荐表，推荐的地址照样进本机的对端列表。它们多半在对端那一侧，本机随后直连去探，探不通由淘汰和冷却收住。
  - 本机持有作用面含 `direct` 的 sender 授权时，回执授权戳含整个目录。目录会随中继授权的起止而变，也会在属主的改动让某条经中继可达的配对进出目录时变。一条回执在验证到投递之间碰上这种变化，就以 `RECEIPT_AUTHORITY_CHANGED` 停住，不论发往哪里。这段窗口里经 R 读名片一次最长 20 秒；结果是拦住不发。
  - 经中继的待定项不收 `admit`。
  - A 留着的提出只在内存里，留到邀请过期，至多 15 分钟。提出已送到 B、A 还没写下自己一半时 A 重启，再用同一份邀请提出会被 B 拒（邀请已花掉），要请 B 的属主另发一份。B 上那条待定项由 B 的属主拒掉，或 24 小时后过期。
  - 本机名片连同蓝图超过 32 KiB 时提不出（`card-too-large`），要先减本机的 zone 记录。
  - 还没在在用节点上验收（3b-6）。
- 开关 `originClaimPinnedKeys` 开着时，钉选验过的已配对主机若在本机缓存里没有未过期的名片，宿主用配对记录拼一张不签名的身份卡。要签名名片的面（如画布写入）用不上它，这类请求仍要本机缓存里有对方的名片（#1580）。
- 升级前已经被归档掉子单的分单父单不会自动恢复，仍停在未结。被归档的子单可以在 `<team>/archive/state-<日>.jsonl` 里读回（#1505）。
- `run_code` 程序里，`${…}` 中出现反引号（嵌套模板串，或那里的字符串、正则、注释里的反引号）时，后面的模板串仍会配错；`${…}` 里写的字符串不单独读出，它拼出的调用单独出卡。两者都是多出卡的方向（#1513）。
- `skip`、`defer` 策略下，成员的唤醒若又被挂起，挂起期间健康只报 `member-wake-held`；内存回落、守卫再查时才再报 `heap-expansion` 拒绝（#1524）。
- 路由席到保留期满还没整合的拆分冲突，仍随父单归档离开，冲突记录不进归档；在这之前团队健康一直报着它（#1510 第 3 项，#1534）。拆分清理时子单停不下来、它的请求又已离开时，这条清理会一直留着；手动停掉那个子单，下一次归档就会收掉（#1514 评审）。
- 成员正在卸载的那一刻到达的 A2A 路由找不到它，要重发（#1488 已知限制）。说给它的话会等卸载完、叫醒它再送（#1628）。
- 一轮派单里有多名成员拒收同一张工单时，只记最后一名：之前拒收的成员不算它手上的工作，仍可能赶在团队重试之前被空闲卸载（#1569 评审 N2）。
- 各子单声明不一致、没有整合而正式结果已经结算的拆分，声明仍留在交付账本里，等保留期归档拆分才离开；保留期关着时一直占着待定名额（#1550 PE3）。
- 宿主读不到承办队列的成员（远端成员、Pi 成员、已卸载的成员）仍按认领放行压住的输入：认领对不上的，之后的输入照旧压着（#1565）。
- 席位处在维护阶段时（属主发 `/compact`，或席位加载时初始化），宿主读到它空闲，这期间到达的每条输入各发一张卡，不合成一张。维护结束后席位照常按顺序取走，输入不丢也不卡（#1577 复评应改）。
- `a2a-net serve` 缺运行时包时打印的安装行是 `npm i @nelsonlongxiang/dsh-open-a2a-net@0.8.20 …`，npm 上没有这个版本：把第一个包换成 Release 的 tgz 路径，其余照抄。
- 宿主重启后，远端会话成员和 Pi 席位上保留的运行中派单也按回合结束结清（#1591）。它们的回合跑在自己的主机上，本机重启时可能还没跑完：这时让出的执行槽可能先派给别的单，卡片排进或插进那个还在跑的回合；之后迟到的回合结束被忽略，不丢单（#1591 评审 A1）。
- 中继：不结清的回执（`acknowledged`、`progress`、带 `question` 的 `attention`）、经中继的跨主机交接、经中继发到 B 上 CLI 信箱的任务和 B 没验明调用方的任务，B 的结果仍走对端通道，B 连不到 A 时送不到。授权在 B 收下任务后被撤销或过期时，这个任务的结果停在 B 的回执外发箱里，等属主处理。按任务号查结果、请求恢复等其他请求仍直连 B；读名片自 0.8.18 起经 R（`docs/design/1477-relay-back.md` §8，`docs/design/1477-relay-send.md` §6，`docs/design/1477-relay-first-contact.md` §13 第 6 项）。
- 钉选开关关掉时（#1599）：经中继收进 CLI 信箱、跨主机交接和请求恢复的在办任务不进 `relay-rollback.json` 的清单；A 自己拼的经中继同步请求（`wait` 不为 `false`）在等冷会话唤醒途中开关翻转时，可能照样收进会话，也不进清单（`docs/design/1477-relay-back.md` §10、`docs/design/1477-wire-options.md` §8）。清单只在热更新把开关改成关时写；改启动配置后重启关掉的，不写清单，`relayRollback` 为 null。
- core 0.3.0-rc.3 的宿主（#1450）：rc.3 给每个浏览器登录各建一个属主 Peer，属主证明只认 Connection 的 `browserPeer`。所以就算 503 那一步过去了，已登录的属主仍会被拒成 403 `owner-proof`。要在 0.3.0 上用属主操作，a2a-net 还要适配这一点。
- 日志超过 `wakeMaxLogMiB`（默认 50 MiB）的成员不会睡，除非 `wakeOverLimitPolicy` 是 `defer`；工作台上写「日志太大，睡了叫不醒」。
- 工作台上「没睡」的原因是最近一次检查（每五分钟一次）看到的，之后有变化要等下一次检查才更新。一次检查只卸载一名成员，几名同时空闲够久时要轮几次，「下次查看就睡」会说早（#1630 评审）。

### 本版全部 PR（新到旧，共 4 个）

- feat(nexus): the workbench says who sleeps, and why the others do not [#1630](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1630)
- feat(superagent): a sleeping member stays in view, and one a page shows does not sleep [#1629](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1629)
- feat(superagent): load a sleeping seat before something is said to it [#1628](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1628)
- fix(idle-unload): read the card queue and the session list as their services answer [#1627](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1627)

## 0.8.19（正式版，发布为 GitHub Release）

- 发布方式：同 0.8.18，只发 GitHub Release，包括附注标签、说明和 `npm pack` 的 tgz 附件，不发 npm。npm 上 `latest` 是 0.8.12，`preview` 是 0.8.10-hotfix.8。
- 截点与发布：
  - 发版 PR 以分支名 `next/0.8` 为基线。
  - 合入后，在合并提交上打附注标签 `v0.8.19`，在该提交的干净检出上 `npm pack`，tgz 作为 Release 附件，Release 标为 Latest。
  - tgz 的字节数、SHA-256 与 SHA-1 写在 Release 页面上。
- 范围：`v0.8.18`（`3a22baff`）之后合入 `next/0.8` 的 1 个 PR，用 `git log --first-parent v0.8.18..<截点>` 逐个核对。
- 本次发布不含节点装版。

### 升级注意

- **回退**：本版不改任何账本的格式，回退到 0.8.18 照读。
- **503 写明停在哪一步（#1625）**：`owner-auth-unavailable` 的说明在括号里写明宿主的属主检查停在哪一步：宿主没有 Connection 服务、Connection 缺 admit 或 browserPeer、admit 没有给出结论、admit 回了某个码、admit 没给出带 id 的 Peer、鉴权时抛错。「admit 回了 503」是宿主自己说鉴权提供方出错，去宿主日志里找它的错误；其余标签说明宿主给插件的接口或应答不是插件认的样子，或者检查时抛了错。要看到这个说明，请求得走到属主证明那一步：带控制钥匙，或者在没设钥匙的宿主本机回环上打开。
- **补正 0.8.18 的升级注意（#1624 评审）**：0.8.18 说 core 0.3.0-rc.3 的宿主上浏览器属主的操作回 503，还要补三处。
  - 不带控制钥匙的浏览器在控制面关卡就先被拒：宿主设了钥匙回 401 `unauthorized`，没设回 403 `untrusted-origin`，看不到 503。看到这两种拒绝，也先查宿主 core。
  - 属主代理令牌能决大多数决策卡，但 `observer-correct`、`credential-control` 两种决定，以及对端频道卡、蓝图卡、凭据汇总卡，只认浏览器属主。
  - 换回 `0.2.2-rc.5` 要跨 PTC bootstrap 协议号，照 #1455 的顺序：先停，再换盘，再启，宿主与 worker 同版。
  - 0.8.18 一节已照此改正。

### 修复

- #1625（#1450）：`owner-auth-unavailable` 的 503 写明停在哪一步，见升级注意；`admit` 回的码只读一次，标签只用固定文字，不带宿主的原话。

### 文档

- 0.8.18 一节补正，见升级注意。

### 已知限制

- 经中继首接与只经中继可达的对端（#1477 3b-5）：
  - CLI 名片（`/a2a/cli/<handle>`）R 不转。家在只经 R 可达的主机上的 CLI 客户端，本机读不到它的 CLI 名片：回执回送与在线核对、体检里核调用方 CLI 的家、画布准入、请求恢复都用不上它（3b-6 之后再做）。
  - 经 R 读到的名片如果带着 `peers` 推荐表，推荐的地址照样进本机的对端列表。它们多半在对端那一侧，本机随后直连去探，探不通由淘汰和冷却收住。
  - 本机持有作用面含 `direct` 的 sender 授权时，回执授权戳含整个目录。目录会随中继授权的起止而变，也会在属主的改动让某条经中继可达的配对进出目录时变。一条回执在验证到投递之间碰上这种变化，就以 `RECEIPT_AUTHORITY_CHANGED` 停住，不论发往哪里。这段窗口里经 R 读名片一次最长 20 秒；结果是拦住不发。
  - 经中继的待定项不收 `admit`。
  - A 留着的提出只在内存里，留到邀请过期，至多 15 分钟。提出已送到 B、A 还没写下自己一半时 A 重启，再用同一份邀请提出会被 B 拒（邀请已花掉），要请 B 的属主另发一份。B 上那条待定项由 B 的属主拒掉，或 24 小时后过期。
  - 本机名片连同蓝图超过 32 KiB 时提不出（`card-too-large`），要先减本机的 zone 记录。
  - 还没在在用节点上验收（3b-6）。
- 开关 `originClaimPinnedKeys` 开着时，钉选验过的已配对主机若在本机缓存里没有未过期的名片，宿主用配对记录拼一张不签名的身份卡。要签名名片的面（如画布写入）用不上它，这类请求仍要本机缓存里有对方的名片（#1580）。
- 升级前已经被归档掉子单的分单父单不会自动恢复，仍停在未结。被归档的子单可以在 `<team>/archive/state-<日>.jsonl` 里读回（#1505）。
- `run_code` 程序里，`${…}` 中出现反引号（嵌套模板串，或那里的字符串、正则、注释里的反引号）时，后面的模板串仍会配错；`${…}` 里写的字符串不单独读出，它拼出的调用单独出卡。两者都是多出卡的方向（#1513）。
- `skip`、`defer` 策略下，成员的唤醒若又被挂起，挂起期间健康只报 `member-wake-held`；内存回落、守卫再查时才再报 `heap-expansion` 拒绝（#1524）。
- 路由席到保留期满还没整合的拆分冲突，仍随父单归档离开，冲突记录不进归档；在这之前团队健康一直报着它（#1510 第 3 项，#1534）。拆分清理时子单停不下来、它的请求又已离开时，这条清理会一直留着；手动停掉那个子单，下一次归档就会收掉（#1514 评审）。
- 卸载期间到达的路由找不到这名成员。助理的 `session prompt` 对已卸载成员回「未加载」，同伴消息被拒，都不会唤醒它（#1488 已知限制）。
- 一轮派单里有多名成员拒收同一张工单时，只记最后一名：之前拒收的成员不算它手上的工作，仍可能赶在团队重试之前被空闲卸载（#1569 评审 N2）。
- 各子单声明不一致、没有整合而正式结果已经结算的拆分，声明仍留在交付账本里，等保留期归档拆分才离开；保留期关着时一直占着待定名额（#1550 PE3）。
- 宿主读不到承办队列的成员（远端成员、Pi 成员、已卸载的成员）仍按认领放行压住的输入：认领对不上的，之后的输入照旧压着（#1565）。
- 席位处在维护阶段时（属主发 `/compact`，或席位加载时初始化），宿主读到它空闲，这期间到达的每条输入各发一张卡，不合成一张。维护结束后席位照常按顺序取走，输入不丢也不卡（#1577 复评应改）。
- `a2a-net serve` 缺运行时包时打印的安装行是 `npm i @nelsonlongxiang/dsh-open-a2a-net@0.8.19 …`，npm 上没有这个版本：把第一个包换成 Release 的 tgz 路径，其余照抄。
- 宿主重启后，远端会话成员和 Pi 席位上保留的运行中派单也按回合结束结清（#1591）。它们的回合跑在自己的主机上，本机重启时可能还没跑完：这时让出的执行槽可能先派给别的单，卡片排进或插进那个还在跑的回合；之后迟到的回合结束被忽略，不丢单（#1591 评审 A1）。
- 中继：不结清的回执（`acknowledged`、`progress`、带 `question` 的 `attention`）、经中继的跨主机交接、经中继发到 B 上 CLI 信箱的任务和 B 没验明调用方的任务，B 的结果仍走对端通道，B 连不到 A 时送不到。授权在 B 收下任务后被撤销或过期时，这个任务的结果停在 B 的回执外发箱里，等属主处理。按任务号查结果、请求恢复等其他请求仍直连 B；读名片自 0.8.18 起经 R（`docs/design/1477-relay-back.md` §8，`docs/design/1477-relay-send.md` §6，`docs/design/1477-relay-first-contact.md` §13 第 6 项）。
- 钉选开关关掉时（#1599）：经中继收进 CLI 信箱、跨主机交接和请求恢复的在办任务不进 `relay-rollback.json` 的清单；A 自己拼的经中继同步请求（`wait` 不为 `false`）在等冷会话唤醒途中开关翻转时，可能照样收进会话，也不进清单（`docs/design/1477-relay-back.md` §10、`docs/design/1477-wire-options.md` §8）。清单只在热更新把开关改成关时写；改启动配置后重启关掉的，不写清单，`relayRollback` 为 null。
- core 0.3.0-rc.3 的宿主（#1450）：rc.3 给每个浏览器登录各建一个属主 Peer，属主证明只认 Connection 的 `browserPeer`。所以就算 503 那一步过去了，已登录的属主仍会被拒成 403 `owner-proof`。要在 0.3.0 上用属主操作，a2a-net 还要适配这一点。

### 本版全部 PR（新到旧，共 1 个）

- fix(owner-proof): a 503 owner-auth-unavailable names the step that failed [#1625](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1625)

## 0.8.18（正式版，发布为 GitHub Release）

- 发布方式：同 0.8.17，只发 GitHub Release，包括附注标签、说明和 `npm pack` 的 tgz 附件，不发 npm。npm 上 `latest` 是 0.8.12，`preview` 是 0.8.10-hotfix.8。
- 截点与发布：
  - 发版 PR 以分支名 `next/0.8` 为基线。
  - 合入后，在合并提交上打附注标签 `v0.8.18`，在该提交的干净检出上 `npm pack`，tgz 作为 Release 附件，Release 标为 Latest。
  - tgz 的字节数、SHA-256 与 SHA-1 写在 Release 页面上。
- 范围：`v0.8.17`（`e06c5f14`）之后合入 `next/0.8` 的 4 个 PR，用 `git log --first-parent v0.8.17..<截点>` 逐个核对。
- 本次发布不含节点装版。

### 升级注意

- **体检经中继（#1477 3b-5 第 5 片）**：A、B 只经 R 互通时，链路体检也经 R 走。
  - A 对 B 有含 `check` 的 sender 授权时，体检经 R 的 `POST /a2a/relay/<grantId>/check` 走：配对面的 `link-check` 动作、体检页的 `?peer=`、接受时的 `verifyLink`（体检页的 `?peer=` 只收本机 `peers` 配置里的对端，只经中继配上的对端回 400 `peer-unknown`，请用配对面的 `link-check`），以及 B 收到 `bilateral` 体检后的回程。没有这样的授权照旧直连。
  - B 的 `/a2a/link-check` 收经中继的体检：不要 `X-API-Key`，调用方也不必在 `config.peers` 里，改由授权、receiver 记录和钉选签名把关。报告里 `you.dialledHost` 是 R 拨 B 用的地址，不写 `you.inPeers`。B 的名片声明 `relayCheck`。
  - 报告每一腿写 `via`：`'relay'` 带 `relay: { relayPairId, grantId }`，或 `'direct'`。配对页在经中继的那一腿后标「（经中继转述）」。
  - 每端收到对端经 R 的体检、核过本跳和签名时记一笔：日志一行，`/__dsh_a2a/state` 的 `relayCheckTaken`。
  - 接受经中继的待定项时，`verifyLink` 照常体检，页面也带上它；0.8.17 回 `unavailable`。
  - 升级次序：R 自 0.8.17 起转 `check`，不必再升；B 要升到本版才声明 `relayCheck`，否则 R 回 409，A 读作 `unsupported`；A 要升到本版才经 R 发起。B 刚升级的一分钟内，R 可能还按缓存里的旧名片回 409（名片缓存 `cardCacheTtlMs` 默认 60 秒），过一分钟再查即可。
- **直连体检带的钥匙（#1621）**：直连体检只给本机 `config.peers` 里的对端带本机的 `apiKey`。不在列表里的对端只带它的链路钥匙，没有就不带，包括经中继配上的对端和蓝图不把它写进对端列表的 #838 配对。0.8.17 对任何对端都退回本机的 `apiKey`。升级后体检不在列表里的对端被拒时，给它配链路钥匙，或把它加进 `peers`。经中继的体检从不带钥匙。
- **R 回 409 的读法（#1621）**：经中继体检时 R 回 409，A 读作 `unsupported`，说明里写两种可能：对端名片没声明 `relayCheck`（请对端升级），或 R 读不到对端名片（看对端在不在）。回 502 读作 `unreachable`。
- **只经中继可达的配对对端按团队名可达（第 6 片，#1622）**：本机对一个配对对端有含 `direct` 的 sender 授权、经某个中继有路时：
  - 读它的名片经 R 的 `GET /a2a/relay/<grantId>/card`，名片公钥必须是配对时钉的那把，不是就当读不到。目录和 `a2a_probe` 都这样读（#1623）；
  - 目录收这样的配对行（要已复核），按团队名找得到它，与种子一样。

  没有中继授权的节点不受影响。
- **宿主 core 为 0.3.0-rc.3 时，浏览器属主的操作回 503（#1450）**：配对面和中继授权面的读写、决策卡的浏览器属主写操作，都回 503 `owner-auth-unavailable`，与 a2a-net 的版本无关。不带控制钥匙的浏览器在控制面关卡就先被拒，回 401 `unauthorized` 或 403 `untrusted-origin`。属主代理令牌能决大多数决策卡，但 `observer-correct`、`credential-control` 两种决定，以及对端频道卡、蓝图卡、凭据汇总卡，只认浏览器属主（0.8.19 补正）。12-22 跑 core `0.2.2-rc.5` 的宿主正常（npm 上没有 `0.3.0-rc.5`）。要在这样的宿主上用配对和中继授权，先把宿主 core 换回 `0.2.2-rc.5`，照 #1455 的顺序先停、再换盘、再启。
- **回退**：本版不改任何账本的格式，回退到 0.8.17 照读。
- **补正 0.8.17 的升级注意（#1620 评审）**：0.8.17「R 上的新路由」说 R 读不到 B 的名片回 502 `relay-unreachable`。名片入口是这样；`pair`、`check` 读不到 B 的名片、名片缓存里也没有在期副本时，回 409 `relay-capability-missing`。经 R 提议配对时，A 同一次操作先经 R 读名片，所以属主多半先看到 502；体检不先读名片，属主看到的是 409，读法见「R 回 409 的读法」。0.8.17 一节已照此改正。

### 新增

- #1618（第 5 片 5a、5b）：
  - B 的 `/a2a/link-check` 收经中继的体检，名片声明 `relayCheck`，本机记一笔（日志与 `relayCheckTaken`）。
  - A 的体检对只经 R 可达的对端改走 R，B 的 `bilateral` 回程也经 R，两处共用一个发送半边（`relayRouteFor` 按作用面 `check` 取路）。报告每一腿写 `via`。
- #1621（第 5 片 5c）：配对页在经中继的那一腿后标「（经中继转述）」；接受经中继的待定项时 `verifyLink` 照常体检。
- #1622（第 6 片）：只经中继可达的配对对端按团队名可达；读它的名片经 R，公钥须是配对时钉的那把。

### 修复

- #1621（#1618 评审）：
  - 直连体检只给 `config.peers` 里的对端带本机的 `apiKey`，见升级注意。
  - R 回 409 的说明写两种可能，见升级注意。
  - 对端报告里的授权号格式不对时，`relay` 不收，那一腿也不写 `via`。
- #1622（#1621 评审）：R 回 502 时的说明只说 R 连不上对端；设计稿、注释和用例名的几处说法。
- #1623（#1622 评审）：`a2a_probe` 对只经中继可达的对端经 R 读名片，不再报它不可达、扣它的分。

### 文档

- 设计稿 `docs/design/1477-relay-first-contact.md` 的 §10、§13 随各片更新：体检经 R 的两侧、直连带钥匙的规则、页面标记说的是哪一腿；§13 第 6 项列出仍直连读主机名片之处和两条已知限制。
- 设计稿 `docs/design/1477-relay-send.md` §3、§6 改成第 6 片之后的事实：名片经 R 读，取消通知带得上 `cancel_task_id`，写明请求恢复和回执外发箱现在各走到哪一步（#1623）。
- 0.8.17 一节补正，见升级注意。

### 已知限制

- 经中继首接与只经中继可达的对端（#1477 3b-5）：
  - CLI 名片（`/a2a/cli/<handle>`）R 不转。家在只经 R 可达的主机上的 CLI 客户端，本机读不到它的 CLI 名片：回执回送与在线核对、体检里核调用方 CLI 的家、画布准入、请求恢复都用不上它（3b-6 之后再做）。
  - 经 R 读到的名片如果带着 `peers` 推荐表，推荐的地址照样进本机的对端列表。它们多半在对端那一侧，本机随后直连去探，探不通由淘汰和冷却收住。
  - 本机持有作用面含 `direct` 的 sender 授权时，回执授权戳含整个目录。目录会随中继授权的起止而变，也会在属主的改动让某条经中继可达的配对进出目录时变。一条回执在验证到投递之间碰上这种变化，就以 `RECEIPT_AUTHORITY_CHANGED` 停住，不论发往哪里。这段窗口里经 R 读名片一次最长 20 秒；结果是拦住不发。
  - 经中继的待定项不收 `admit`。
  - A 留着的提出只在内存里，留到邀请过期，至多 15 分钟。提出已送到 B、A 还没写下自己一半时 A 重启，再用同一份邀请提出会被 B 拒（邀请已花掉），要请 B 的属主另发一份。B 上那条待定项由 B 的属主拒掉，或 24 小时后过期。
  - 本机名片连同蓝图超过 32 KiB 时提不出（`card-too-large`），要先减本机的 zone 记录。
  - 还没在在用节点上验收（3b-6）。
- 开关 `originClaimPinnedKeys` 开着时，钉选验过的已配对主机若在本机缓存里没有未过期的名片，宿主用配对记录拼一张不签名的身份卡。要签名名片的面（如画布写入）用不上它，这类请求仍要本机缓存里有对方的名片（#1580）。
- 升级前已经被归档掉子单的分单父单不会自动恢复，仍停在未结。被归档的子单可以在 `<team>/archive/state-<日>.jsonl` 里读回（#1505）。
- `run_code` 程序里，`${…}` 中出现反引号（嵌套模板串，或那里的字符串、正则、注释里的反引号）时，后面的模板串仍会配错；`${…}` 里写的字符串不单独读出，它拼出的调用单独出卡。两者都是多出卡的方向（#1513）。
- `skip`、`defer` 策略下，成员的唤醒若又被挂起，挂起期间健康只报 `member-wake-held`；内存回落、守卫再查时才再报 `heap-expansion` 拒绝（#1524）。
- 路由席到保留期满还没整合的拆分冲突，仍随父单归档离开，冲突记录不进归档；在这之前团队健康一直报着它（#1510 第 3 项，#1534）。拆分清理时子单停不下来、它的请求又已离开时，这条清理会一直留着；手动停掉那个子单，下一次归档就会收掉（#1514 评审）。
- 卸载期间到达的路由找不到这名成员。助理的 `session prompt` 对已卸载成员回「未加载」，同伴消息被拒，都不会唤醒它（#1488 已知限制）。
- 一轮派单里有多名成员拒收同一张工单时，只记最后一名：之前拒收的成员不算它手上的工作，仍可能赶在团队重试之前被空闲卸载（#1569 评审 N2）。
- 各子单声明不一致、没有整合而正式结果已经结算的拆分，声明仍留在交付账本里，等保留期归档拆分才离开；保留期关着时一直占着待定名额（#1550 PE3）。
- 宿主读不到承办队列的成员（远端成员、Pi 成员、已卸载的成员）仍按认领放行压住的输入：认领对不上的，之后的输入照旧压着（#1565）。
- 席位处在维护阶段时（属主发 `/compact`，或席位加载时初始化），宿主读到它空闲，这期间到达的每条输入各发一张卡，不合成一张。维护结束后席位照常按顺序取走，输入不丢也不卡（#1577 复评应改）。
- `a2a-net serve` 缺运行时包时打印的安装行是 `npm i @nelsonlongxiang/dsh-open-a2a-net@0.8.18 …`，npm 上没有这个版本：把第一个包换成 Release 的 tgz 路径，其余照抄。
- 宿主重启后，远端会话成员和 Pi 席位上保留的运行中派单也按回合结束结清（#1591）。它们的回合跑在自己的主机上，本机重启时可能还没跑完：这时让出的执行槽可能先派给别的单，卡片排进或插进那个还在跑的回合；之后迟到的回合结束被忽略，不丢单（#1591 评审 A1）。
- 中继：不结清的回执（`acknowledged`、`progress`、带 `question` 的 `attention`）、经中继的跨主机交接、经中继发到 B 上 CLI 信箱的任务和 B 没验明调用方的任务，B 的结果仍走对端通道，B 连不到 A 时送不到。授权在 B 收下任务后被撤销或过期时，这个任务的结果停在 B 的回执外发箱里，等属主处理。按任务号查结果、请求恢复等其他请求仍直连 B；读名片自 0.8.18 起经 R（`docs/design/1477-relay-back.md` §8，`docs/design/1477-relay-send.md` §6，`docs/design/1477-relay-first-contact.md` §13 第 6 项）。
- 钉选开关关掉时（#1599）：经中继收进 CLI 信箱、跨主机交接和请求恢复的在办任务不进 `relay-rollback.json` 的清单；A 自己拼的经中继同步请求（`wait` 不为 `false`）在等冷会话唤醒途中开关翻转时，可能照样收进会话，也不进清单（`docs/design/1477-relay-back.md` §10、`docs/design/1477-wire-options.md` §8）。清单只在热更新把开关改成关时写；改启动配置后重启关掉的，不写清单，`relayRollback` 为 null。

### 本版全部 PR（新到旧，共 4 个）

- fix(relay): a2a_probe reads a relay-only peer's card through the relay; design notes after the #1622 review [#1623](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1623)
- feat(relay): a host reached only through a relay is found by team name, its card read through the relay (#1477 3b-5 slice 6) [#1622](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1622)
- feat(relay): accepting a relayed pairing checks it, and this host's key stays off peers met through a relay (#1477 3b-5 slice 5c) [#1621](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1621)
- feat(relay): a link check through a relay, both ways (#1477 3b-5 slices 5a, 5b) [#1618](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1618)

## 0.8.17（正式版，发布为 GitHub Release）

- 发布方式：同 0.8.16，只发 GitHub Release，包括附注标签、说明和 `npm pack` 的 tgz 附件，不发 npm。npm 上 `latest` 是 0.8.12（2026-12-21 发上 npm），`preview` 是 0.8.10-hotfix.8。
- 截点与发布：
  - 发版 PR 以分支名 `next/0.8` 为基线。
  - 合入后，在合并提交上打附注标签 `v0.8.17`，在该提交的干净检出上 `npm pack`，tgz 作为 Release 附件，Release 标为 Latest。
  - tgz 的字节数、SHA-256 与 SHA-1 写在 Release 页面上。
- 范围：`v0.8.16`（`bf41f52e`）之后合入 `next/0.8` 的 13 个 PR，用 `git log --first-parent v0.8.16..<截点>` 逐个核对。
- 本次发布不含节点装版。

### 升级注意

- **经中继首接（#1477 3b-5 第 1–4 片）**：A、B 互相连不上、都和中继 R 配过对时，从本版起可以经 R 首次配对，不用两端直连。共四步：
  1. R 的属主用授权面的 `approve-pair` 一次批准 A、B 之间的一对授权，作用面含 `pair`；之后业务也要经 R 走，就再含 `direct`。R 把这一对签成要约，交给两端。
  2. B 的属主签发一次性邀请，经不走 R 的渠道交给 A 的属主。
  3. A 的属主在主机配对页的「向对端提出配对」粘进邀请，选经 R。页面经 R 读要约和 B 的名片，名片公钥与邀请指纹相符才显示。属主看着要约选依据，再提出。A 验过 B 签的回执，写下自己一半配对和两条授权。
  4. B 的属主在配对页看到标着「经中继」的待定项，填从对端本机或线下得到的完整指纹，勾选核对过的地址，再接受。B 写下自己一半配对和两条授权。

  三端都要升到本版：R 新开四个入口，B 的名片声明 `relayPair`，A 的配对面和配对页会经中继提出。先升 R，再升 B，最后升 A。R 还是旧版时，R 对读要约回 404，A 回 `relay-refused`，下一步请 R 的属主升级；B 还是旧版时，R 回 409，A 回 `peer-unsupported`，下一步请升级对端。A 要开着 `announce`：A 发给 R 的请求用本机的签名名片签，没有名片就回 `own-card`。
- **R 上的新路由（第 2 片）**：`GET /a2a/relay/offers`、`GET /a2a/relay/<grantId>/card`、`POST /a2a/relay/<grantId>/pair`、`POST /a2a/relay/<grantId>/check`。
  - 与 `direct` 一样不核本机 `X-API-Key`，把关的是本机属主批准的授权和调用方的钉选签名。授权、配对或签名不成立，都回同一个不透明 404。
  - `pair` 只在成对批准、作用面含 `pair` 的授权下转，B 的名片没声明 `relayPair` 时回 409 `relay-capability-missing`。
  - `check` 要 B 声明 `relayCheck`，本版还没有版本声明它。
  - 名片入口读不到 B 的名片、名片缓存里也没有在期副本时，回 502 `relay-unreachable`；`pair`、`check` 这时回 409 `relay-capability-missing`（0.8.18 补正）。B 没给完整应答，回 502 `relay-unreachable`。
- **B 的提出面（第 3 片）**：`POST /a2a/pair/propose` 收到带中继头的请求，只按经中继的规则核：R 的本跳签名、R 签的要约、A 的名片和邀请证明。拒绝一律回不透明 404，不落回直连那一支。
- **属主配对面 `POST /__dsh_a2a/pair`**：
  - 新动作 `relay-offers`：经某条配对的中继读要约和对端名片，不写任何东西。
  - `propose` 带 `relayPairId` 就经这个中继提出，另收 `grantId`、`generation`、`reverseId`、`reverseGeneration`（属主看过的那条要约两条授权的授权号与代次，R 现在给的要约四项都对上才提出）、`basis` 和可选的 `note`。
  - 接受经中继的待定项要给 `basis`、`fingerprint`、`addresses`，不收 `admit`。
  - `review-pair` 收可选的 `note`。
  - 配对行的 `review` 多了 `note`、`relay` 两格。0.8.16 读配对账本时不看这两格，回退照读。
- **中继授权面 `POST /__dsh_a2a/relay-grants`（#1609、#1610、#1612）**：
  - 新动作 `approve-pair`，一次批准一对授权。
  - 审计行改在账本接受改动之后、写盘之前记，写明所写各行的 id、代次和两条配对；被拒的动作不留审计行。
  - 带属主代理令牌的请求先回 403 `owner-delegate`。`confirm`、`change`、`revoke` 不带 `id` 回 `input`。写盘失败只回下一步，错误原文进日志。
  - `change` 按值判断有没有改动：同样的期限、`null`、换个顺序的作用面，都拒为 `input`。
  - 属主给的时间晚于 UTC 9999 年末就拒。以前这样的时间会存成六位年份，`confirm` 读不回来。
- **回退注意（#1607，#1477 3b-5 第 1 片）**：从本版起，中继授权的 `approve`、`confirm`、`change` 收 `pair`、`check` 两个作用面：R 三面都转（第 2 片）；B 的名片声明 `relayPair`，收经中继的配对提出（第 3 片）；A 的配对面经 R 读要约和 B 的名片（`relay-offers`），再经 R 提出、验 B 的回执、写自己一半（`propose` 带 `relayPairId`，以及属主看过的要约两条授权的授权号与代次），配对页加了「向对端提出配对」，直连与经中继同一个入口（第 4 片）；`check` 等 B 声明 `relayCheck`（第 5 片）。账本里只要有一行带 `pair` 或 `check`（撤销留下的墓碑也算），回退到本版之前的版本，整本就读作 unreadable：这台主机不再经中继收发（作为 A，发给 B 的请求改走直连），授权面连 `revoke` 也拒。要回退时，先停服务，把 `<dsh-home>/a2a/relay-grants.json` 移到别处留档，再回退；旧版本读到没有账本，就当空账本。没回退的各端先撤销这条路上的旧授权行：A 选路取账本里第一条有效的 sender 行，旧行排在前面，会一直被选中。之后由 R 的属主只选 `direct` 重批，两端确认新的一对（`docs/design/1477-relay-first-contact.md` §12）。对端还是旧版时，批准只选 `direct`，因为旧版的 `confirm` 只收 `direct`。改作用面会让代次加一，两端都要确认新代次。
- **补正 0.8.16 的升级注意（#1605 第二轮评审）**：0.8.16「成员执行槽（#1603）」一条说宽了。升级重启时按重启结清并停放的，只有最近一次回报为 `waiting`、`ready`、`blocked` 或 `failed`、之后没再送进输入的派单。最近一次回报是 `progress`、回报后又送进了输入，以及还没回报的派单，都按宿主重启结束，带恢复说明再派一次。0.8.16 一节已照此改正。

### 新增

- #1607（第 1 片）：授权账本认得 `pair`、`check` 两个作用面（墓碑也算），`approve`、`confirm`、`change` 也收它们。配对复核收属主写的 `note`：1–200 字符的纯文本，不收邀请码样子的串，账本把它与 `by`、`at`、`basis` 一起存。
- #1609（第 2 片 2a）：R 一次批准一对授权（`approve-pair`），两行互记 `reverseId`，要么都写成，要么都不写。R 上的 `GET /a2a/relay/offers` 给每对授权按两个方向各出一份 R 签名的要约，冻结向量见设计 §8。
- #1610（第 2 片 2b–2d），R 一侧的其余三个入口：
  - `GET /a2a/relay/<grantId>/card`：R 经名片缓存读 B 的名片，交给 A；
  - `POST /a2a/relay/<grantId>/pair`：在成对批准、含 `pair` 的授权下，把 A 的配对提出转给 B，附上要约头 `x-a2a-grant-offer`；
  - `POST /a2a/relay/<grantId>/check`：在含 `check` 的授权下，把体检转给 B 的 `/a2a/link-check`。
- #1611（第 3 片 3a、3b）：
  - 邀请证明、B 的回执签名和要约读取，都带冻结向量。
  - B 的 `/a2a/pair/propose` 收经中继的提出：核本跳、要约、A 的名片与签名、邀请证明，然后花掉邀请、写待定项（记下中继配对号和要约），回 B 签的回执。
  - 邀请簿改按邀请 id 存。
- #1612（第 3 片 3c）：
  - B 的属主接受经中继的待定项：给依据、完整指纹和核过的地址。B 先写配对行（`review.relay`），再一步确认两条授权（`confirmAll`，要么都成，要么都不成）；授权写不进就撤回配对行。
  - B 的名片声明 `relayPair`。
  - 配对页给这类待定项标「经中继」，并列出要约。
- #1613（第 4 片服务端）：A 经 R 读要约和 B 的名片（`relay-offers`），再经 R 提出（`propose` 带 `relayPairId`）。
  - A 送出邀请 id 与证明、空蓝图和本机签名名片，不送邀请码。
  - A 验过 B 签的回执，才写自己一半配对和两条授权。
  - 提出留在内存里，直到收到回执或邀请过期；重试经同一条授权原样再发。
- #1614（第 4 片页面）：配对页加「向对端提出配对」，直连与经中继走同一个入口；邀请码只留在内存里。

### 修复

- #1608（#1607 评审）：配对账本写入时自己守 `note` 的规则。结果回程上的两处 `direct` 检查补了用例。
- #1610 的第一个提交（#1581、#1583、#1586 评审）：授权面的审计、拒绝次序和 `change` 的判断，见升级注意。
- #1612（#1610 评审应改 2）：属主给的时间晚于 UTC 9999 年末就拒，见升级注意。
- #1615（#1613、#1614 评审）：
  - `announce` 关着时，A 读要约、经中继提出都先回 `own-card`。以前 R 拒掉没签名的请求，A 回 `relay-refused`，让属主去找 R 的属主。
  - `propose` 只在属主看过的那条要约的授权（`grantId`）下提出。
  - A 侧几种拒绝的下一步改成提出方照得着做的。
  - 页面的几处防护：读不出的粘贴之后不留旧邀请；换路线时作废要约，忙完再读；页面自己核名片指纹和地址与邀请相符。
- #1616（#1615 评审）：
  - `propose` 改带要约两条授权的授权号与代次。R 的属主在此期间改过授权，代次就变了，A 回 `no-offer`，不会写进属主没看过的条款。
  - `relay-offers` 应答里的名片指纹取经中继读到的名片公钥，页面拿它再与邀请核一次。
  - 页面：换了路线或邀请之后才到的拒绝和失败也不显示；名片的名字、团队不限长，显示截到 128 字；读邀请照宿主的规矩，1 到 8 个地址、每个不超过 200 字，有一个读不了就整份不收。
- #1617（#1616 评审）：经中继的提出回 `no-offer` 时，页面丢掉所示要约、自动重读一次，并写明要约变了，属主核对新条款再提出；`peer-refused` 的下一步改成请对端属主另发邀请。
- #1619（#1617 评审）：留住的提出在别的授权下提出时，单独回 `kept-grant`，下一步是 R 仍给原授权就在它下面提出，否则请对端属主另发邀请；`no-offer` 只表示 R 没给提出所带的那四项。页面只在属主还在被拒的那条路线和那份邀请上时，才丢掉要约、重读并写明要约变了。

### 文档

- #1606：经中继首接、home 与链路体检的设计稿（`docs/design/1477-relay-first-contact.md`），写定了决策闸门 §4 要求的两样东西：首接控制报文的审查，独立指纹核对的留痕格式。
- 0.8.12 一节和 `src/skill/references/cli.md` 改正：npm 上现在有 0.8.12（`latest`）。

### 已知限制

- 经中继首接（#1477 3b-5）：
  - 体检还不经 R。`check` 要 B 声明 `relayCheck`（第 5 片）；B 接受经中继的待定项时，`verifyLink` 回 `unavailable`；`net-doctor?peer=` 仍直连。
  - 经中继配上的对端，A 读它的名片、目录、home 仍直连（第 6 片）。授权含 `direct` 时，经 R 走的是业务请求和结果。
  - 经中继的待定项不收 `admit`。
  - A 留着的提出只在内存里，留到邀请过期，至多 15 分钟。提出已送到 B、A 还没写下自己一半时 A 重启，再用同一份邀请提出会被 B 拒（邀请已花掉），要请 B 的属主另发一份。B 上那条待定项由 B 的属主拒掉，或 24 小时后过期。
  - 本机名片连同蓝图超过 32 KiB 时提不出（`card-too-large`），要先减本机的 zone 记录。
- 开关 `originClaimPinnedKeys` 开着时，钉选验过的已配对主机若在本机缓存里没有未过期的名片，宿主用配对记录拼一张不签名的身份卡。要签名名片的面（如画布写入）用不上它，这类请求仍要本机缓存里有对方的名片（#1580）。
- 升级前已经被归档掉子单的分单父单不会自动恢复，仍停在未结。被归档的子单可以在 `<team>/archive/state-<日>.jsonl` 里读回（#1505）。
- `run_code` 程序里，`${…}` 中出现反引号（嵌套模板串，或那里的字符串、正则、注释里的反引号）时，后面的模板串仍会配错；`${…}` 里写的字符串不单独读出，它拼出的调用单独出卡。两者都是多出卡的方向（#1513）。
- `skip`、`defer` 策略下，成员的唤醒若又被挂起，挂起期间健康只报 `member-wake-held`；内存回落、守卫再查时才再报 `heap-expansion` 拒绝（#1524）。
- 路由席到保留期满还没整合的拆分冲突，仍随父单归档离开，冲突记录不进归档；在这之前团队健康一直报着它（#1510 第 3 项，#1534）。拆分清理时子单停不下来、它的请求又已离开时，这条清理会一直留着；手动停掉那个子单，下一次归档就会收掉（#1514 评审）。
- 卸载期间到达的路由找不到这名成员。助理的 `session prompt` 对已卸载成员回「未加载」，同伴消息被拒，都不会唤醒它（#1488 已知限制）。
- 一轮派单里有多名成员拒收同一张工单时，只记最后一名：之前拒收的成员不算它手上的工作，仍可能赶在团队重试之前被空闲卸载（#1569 评审 N2）。
- 各子单声明不一致、没有整合而正式结果已经结算的拆分，声明仍留在交付账本里，等保留期归档拆分才离开；保留期关着时一直占着待定名额（#1550 PE3）。
- 宿主读不到承办队列的成员（远端成员、Pi 成员、已卸载的成员）仍按认领放行压住的输入：认领对不上的，之后的输入照旧压着（#1565）。
- 席位处在维护阶段时（属主发 `/compact`，或席位加载时初始化），宿主读到它空闲，这期间到达的每条输入各发一张卡，不合成一张。维护结束后席位照常按顺序取走，输入不丢也不卡（#1577 复评应改）。
- `a2a-net serve` 缺运行时包时打印的安装行是 `npm i @nelsonlongxiang/dsh-open-a2a-net@0.8.17 …`，npm 上没有这个版本：把第一个包换成 Release 的 tgz 路径，其余照抄。
- 宿主重启后，远端会话成员和 Pi 席位上保留的运行中派单也按回合结束结清（#1591）。它们的回合跑在自己的主机上，本机重启时可能还没跑完：这时让出的执行槽可能先派给别的单，卡片排进或插进那个还在跑的回合；之后迟到的回合结束被忽略，不丢单（#1591 评审 A1）。
- 中继：不结清的回执（`acknowledged`、`progress`、带 `question` 的 `attention`）、经中继的跨主机交接、经中继发到 B 上 CLI 信箱的任务和 B 没验明调用方的任务，B 的结果仍走对端通道，B 连不到 A 时送不到。授权在 B 收下任务后被撤销或过期时，这个任务的结果停在 B 的回执外发箱里，等属主处理。读名片、按任务号查结果等其他请求仍直连 B（`docs/design/1477-relay-back.md` §8，`docs/design/1477-relay-send.md` §6）。
- 钉选开关关掉时（#1599）：经中继收进 CLI 信箱、跨主机交接和请求恢复的在办任务不进 `relay-rollback.json` 的清单；A 自己拼的经中继同步请求（`wait` 不为 `false`）在等冷会话唤醒途中开关翻转时，可能照样收进会话，也不进清单（`docs/design/1477-relay-back.md` §10、`docs/design/1477-wire-options.md` §8）。清单只在热更新把开关改成关时写；改启动配置后重启关掉的，不写清单，`relayRollback` 为 null。

### 本版全部 PR（新到旧，共 13 个）

- fix(pair): a kept proposal under another grant is refused as kept-grant; the page marks a changed offer only where it was refused (#1617 review) [#1619](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1619)
- fix(pair): the page reads the offer again after no-offer; tests that can fail for a kept proposal (#1616 review) [#1617](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1617)
- fix(pair): propose under the offer the owner saw, both grants and their generations (#1615 review) [#1616](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1616)
- fix(relay): A checks its own card first and proposes under the grant the owner saw (#1477) [#1615](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1615)
- feat(nexus): the pairings page proposes to a peer, directly or through a relay (#1477) [#1614](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1614)
- feat(relay): A proposes a pairing through a relay and writes its half on the peer's receipt (#1477) [#1613](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1613)
- feat(relay): B accepts a pairing through R and declares relayPair (#1477) [#1612](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1612)
- feat(relay): B takes a pairing proposal that came through R (#1477) [#1611](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1611)
- feat(relay): R hands over B's card and forwards a pairing proposal and a check (#1477) [#1610](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1610)
- feat(relay): approve an endpoint pair at once; R offers it to the two hosts (#1477) [#1609](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1609)
- fix(relay): hold the review note rules in the book; test the result's direct checks (#1477) [#1608](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1608)
- feat(relay): know the pair and check grant faces; keep a review's note (#1477) [#1607](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1607)
- docs(relay): first contact, home and link check through a relay (#1477 3b-5 design) [#1606](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1606)

## 0.8.16（正式版，发布为 GitHub Release）

- 发布方式：同 0.8.15，只发 GitHub Release，包括附注标签、说明和 `npm pack` 的 tgz 附件，不发 npm。npm 上 `latest` 是 0.8.12，`preview` 是 0.8.10-hotfix.8。
- 截点与发布：
  - 发版 PR 以分支名 `next/0.8` 为基线。
  - 合入后，在合并提交上打附注标签 `v0.8.16`，在该提交的干净检出上 `npm pack`，tgz 作为 Release 附件，Release 标为 Latest。
  - tgz 的字节数、SHA-256 与 SHA-1 写在 Release 页面上。
- 范围：`v0.8.15`（`21f6b8b9`）之后合入 `next/0.8` 的 9 个 PR，用 `git log --first-parent v0.8.15..<截点>` 逐个核对。
- 本次发布不含节点装版。

### 升级注意

- **补正 0.8.15 的中继说明（#1593 评审）**：中继入口 `POST /a2a/relay/<grantId>/direct` 不核本机的 `X-API-Key`，把关的是本机属主批准的 relay 授权和 A 的钉选签名；设了 `apiKey` 的节点，批准 relay 授权前请知悉。这个入口在核授权之前，限速超了回 429，正文超大回 413，正文读不出回 400，这几种应答都不转发，也不透露授权与配对；之后的拒绝都回同一个 404；A 的签名验过之后还有两种应答：B 的名片没声明 `relayHop` 回 409 `relay-capability-missing`，B 没给完整应答回 502 `relay-unreachable`。有 sender 授权时，属主对账后的请求恢复仍直连 B：B 只能经中继到达时，恢复在读 B 名片一步就停下，不会绕过中继投递。
- **新路由 `POST /a2a/relay/<grantId>/result`（#1477 3b-3b-ii-d-2）**：本机当中继、批准过 relay 授权时，把 B 签给 A 的最终结果转到 A 的 `/a2a/relay-result`，应答原样交回。不核本机 `X-API-Key`，把关的是 relay 授权、为 B 钉下的公钥和受众；授权、配对、签名或受众不成立都回同一个 404（限速 429、正文超 64 KiB 的 413、读不出正文的 400 在前），A 没给完整应答回 502。`/__dsh_a2a/state` 多 `relayResultsForwarded` 和按原因分项的 `relayResultsForwardRefused`。中继转发（请求与结果）改走宿主的 `peerFetch`：本机隔离时什么也不转出去。以前 B 的名片不在缓存里时，请求转发停在读名片一步（409）；在缓存里时，隔离的中继照样转出去。
- **B 的结果经中继发回（#1477 3b-3b-ii-d-3）**：本机属主确认过 receiver 授权时，B 在主路径上经中继收下、调用方已验明（`origin-claim`）的任务，最终结果由回执外发箱经同一中继发回 A：B 的节点钥签给 A 的地址，发到中继的 `/a2a/relay/<grantId>/result`。不再要 A 在本机的种子对端或委托名单里，也不直连读 A 的名片。不结清的回执、经中继的跨主机交接和没验明调用方的任务照旧走对端通道。回执外发箱多五个码：授权或中继的配对不在了记 `RECEIPT_RELAY_GRANT`，拒收记 `RECEIPT_RELAY_REFUSED`，A 已收下另一份结果记 `RECEIPT_RELAY_CONFLICT`，这三种停下；限速记 `RECEIPT_RELAY_BUSY`，中继或 A 没给应答记 `RECEIPT_RELAY_UNREACHABLE`，这两种按退避重试。先把中继节点升到本版，再升接收方：B 先升而中继还是 0.8.15 时，中继没有结果入口，B 的最终结果记 `RECEIPT_RELAY_REFUSED` 停下，中继升级后也不会再发。替本机 CLI 经中继转发过任务的发送方，也要先于接收方升级：A 还是 0.8.15 时，这类任务行不记授权（#1594），A 的结果入口回 404，B 记 `RECEIPT_RELAY_REFUSED` 停下，A 升级后也不会再发。主路径上发出的任务不受影响。降级到旧版时，入站行上的授权号在载入时丢掉，这些最终结果改走对端通道，先过通道的核对：A 不在本机的种子对端或委托名单里时停下（`RECEIPT_AUTHORITY_CHANGED`），读不到 A 的名片时等着；已经经中继投递过、结果不明的只做对账，查不到就等到 23 小时的窗口结束。
- **回执外发箱（#1598、#1601）**：从没发出过就停下的回执记录（通道还未解析，核对拒绝或 23 小时窗口结束），重启后不再让整个外发箱判为损坏。报过 `receipt outbox is corrupt`、或有任务的 `receiptRecovery.state` 为 `corrupt` 的节点，升级后每次载入都按当前规则重核盘上剩下的记录，核过就恢复，自动补发和新回执照常。被拒的那条和它之后的记录，已在旧版写账本时丢掉，找不回；对应的任务显示 `receiptRecovery: legacy-unknown`，接收会话会收到一次「回执送不出」的提示，要按原 task 核账（`docs/ops/0.8.1-upgrade-check.md`）。降到旧版时，旧版仍按损坏标记判损坏，并在写账本时再丢掉被拒那条之后的记录；再升回来，按剩下的记录重核恢复。
- **成员执行槽（#1603）**：因 #1602 一直占着的槽，升级重启时放开：最近一次回报为 `waiting`、`ready`、`blocked` 或 `failed`、之后没再送进输入的派单，按重启结清并停放，最后一次回报照旧；最近一次回报是 `progress`、回报后又送进了输入，以及还没回报的派单，按宿主重启结束，带恢复说明再派一次（0.8.17 补正）；同一成员停放的单子收到新输入时回来。升级后不再新出这种占槽。

### 新增

- #1595（#1477 3b-3b-ii-d-2）：中继 R 的结果入口 `POST /a2a/relay/<grantId>/result`。在本机属主批准的 relay 授权下（在期限内、作用面含 `direct`、A 与 B 的配对都在），R 用为 B 钉下的公钥验 B 签给 A 的最终结果，核受众是 A 在本机配对里的地址，再把正文和三个结果头经宿主唯一的对外出口 `peerFetch` 转给 A 的 `/a2a/relay-result`，A 的应答原样交回。拒绝回同一个不透明 404，A 没给完整应答回 502；`/__dsh_a2a/state` 另计 `relayResultsForwarded`、`relayResultsForwardRefused`。
- #1596（#1477 3b-3b-ii-d-3）：接收方 B 把经中继收下的任务的最终结果经同一中继发回 A。B 在主路径上收下经中继的请求时，入站任务行记下授权号；回执外发箱投递调用方已验明的任务的最终结果时，用 B 的节点钥为 A 的地址签名，发到中继的 `/a2a/relay/<grantId>/result`。由授权和中继的配对把关，不要求 A 在本机的种子对端里，也不直连读 A 的名片，B 连不到 A 时 A 也能结清。中继的应答按 `docs/design/1477-relay-back.md` §5 记：429、5xx 和没有应答按退避重试，结果不明之后的 404 仍记结果不明。
- #1599（#1477 ii-e，L8 A）：接收方 B 的属主关掉钉选开关 `originClaimPinnedKeys` 时，经中继来、还没收进会话的请求一律拒，答复与核对失败相同（`reason: relay-hop`），计进 `relayHopRefused.unpinned`。开关读两次：业务准入的末尾一次，收进会话的那一步再一次，所以等冷会话唤醒、跨主机交接、请求恢复途中翻转的也会拒；拒时放开幂等占的任务号，开关开回后同一任务可重发。关掉的那一刻，B 把还没结的经中继任务（主路径上收下、行上记着授权号的入站任务）写进 `a2a/relay-rollback.json`，状态面 `relayRollback` 给出时间和件数；这些任务照进入时的判定做完，结果照旧经 R 回 A。已知限制见下。B 核对经中继的请求时，拒绝只计数，不再逐条记 warn。

### 修复

- #1594（#1477 3b-3b-ii-d-1）：替本机 CLI 转发的任务经中继发出时，任务行和主路径一样记下授权、B 的配对和为 B 钉下的公钥，B 的结果经中继回来时 A 的结果入口据此核对。以前这类任务的结果会被入口拒收（#1592 评审应改 1）。
- #1597（#1596 评审）：结果不明之后中继回 429，仍记结果不明，之后的 404 不会被记成拒收；B 没验明调用方的经中继任务，结果照旧走对端通道，B 的回执外发箱重启后照常恢复。设计补写升级次序（先升中继）和另外四处记入站行的地方。
- #1598（#1597 评审）：回执外发箱里通道还未解析的记录，在投递前就停下（核对拒绝，或 23 小时窗口结束）时，重启后整个外发箱会被判为损坏，自动补发全部停下。现在这类从没发出过的记录照常恢复。0.8.1 起各版都有这个问题；已经判过损坏的节点见升级注意。
- #1601（#1600，#1598 评审应改 2）：回执外发箱载入时只要判过一次损坏，就永久停用：自动补发停下，新回执也预留不了；被拒那条和它之后的记录，还会在下一次写账本时从盘上丢掉。现在判损坏时，外发箱照读到的样子写回，每次载入都按当前规则重新核，核过就恢复。没有任务行的项、任务号不是字符串的项，以及本身不是数组或超过上限的外发箱，仍在第一次写账本时去掉。损坏标记照旧写出，旧版读到它仍判损坏。
- #1603（#1602）：超级助理把单子消息送进空闲的成员会话时，DSH 在送达调用里就开了回合、认领了消息，宿主这时还没登记消息属于哪个执行号。这个回合结束时对不上执行号，单子停在 `waiting`、`blocked` 或没回报时，成员唯一的执行槽就一直占着，直到成员结单或宿主重启。现在会话送达方在交出消息之前就报出消息号，宿主当即登记；执行器派单和团队宿主转来的工作都这样。
- #1604（#1603 评审）：送达方报出消息号后，送达又失败（拒收或抛错）时，宿主撤掉会话还没认领的那条登记。之前这条登记会一直留着，下一个回合紧接着开始时，压住这个执行号回合的结束，单子又占着成员的执行槽。

### 已知限制

- 开关 `originClaimPinnedKeys` 开着时，钉选验过的已配对主机若在本机缓存里没有未过期的名片，宿主用配对记录拼一张不签名的身份卡。要签名名片的面（如画布写入）用不上它，这类请求仍要本机缓存里有对方的名片（#1580）。
- 升级前已经被归档掉子单的分单父单不会自动恢复，仍停在未结。被归档的子单可以在 `<team>/archive/state-<日>.jsonl` 里读回（#1505）。
- `run_code` 程序里，`${…}` 中出现反引号（嵌套模板串，或那里的字符串、正则、注释里的反引号）时，后面的模板串仍会配错；`${…}` 里写的字符串不单独读出，它拼出的调用单独出卡。两者都是多出卡的方向（#1513）。
- `skip`、`defer` 策略下，成员的唤醒若又被挂起，挂起期间健康只报 `member-wake-held`；内存回落、守卫再查时才再报 `heap-expansion` 拒绝（#1524）。
- 路由席到保留期满还没整合的拆分冲突，仍随父单归档离开，冲突记录不进归档；在这之前团队健康一直报着它（#1510 第 3 项，#1534）。拆分清理时子单停不下来、它的请求又已离开时，这条清理会一直留着；手动停掉那个子单，下一次归档就会收掉（#1514 评审）。
- 卸载期间到达的路由找不到这名成员。助理的 `session prompt` 对已卸载成员回「未加载」，同伴消息被拒，都不会唤醒它（#1488 已知限制）。
- 一轮派单里有多名成员拒收同一张工单时，只记最后一名：之前拒收的成员不算它手上的工作，仍可能赶在团队重试之前被空闲卸载（#1569 评审 N2）。
- 各子单声明不一致、没有整合而正式结果已经结算的拆分，声明仍留在交付账本里，等保留期归档拆分才离开；保留期关着时一直占着待定名额（#1550 PE3）。
- 宿主读不到承办队列的成员（远端成员、Pi 成员、已卸载的成员）仍按认领放行压住的输入：认领对不上的，之后的输入照旧压着（#1565）。
- 席位处在维护阶段时（属主发 `/compact`，或席位加载时初始化），宿主读到它空闲，这期间到达的每条输入各发一张卡，不合成一张。维护结束后席位照常按顺序取走，输入不丢也不卡（#1577 复评应改）。
- `a2a-net serve` 缺运行时包时打印的安装行是 `npm i @nelsonlongxiang/dsh-open-a2a-net@0.8.16 …`，npm 上没有这个版本：把第一个包换成 Release 的 tgz 路径，其余照抄。
- 宿主重启后，远端会话成员和 Pi 席位上保留的运行中派单也按回合结束结清（#1591）。它们的回合跑在自己的主机上，本机重启时可能还没跑完：这时让出的执行槽可能先派给别的单，卡片排进或插进那个还在跑的回合；之后迟到的回合结束被忽略，不丢单（#1591 评审 A1）。
- 中继：不结清的回执（`acknowledged`、`progress`、带 `question` 的 `attention`）、经中继的跨主机交接、经中继发到 B 上 CLI 信箱的任务和 B 没验明调用方的任务，B 的结果仍走对端通道，B 连不到 A 时送不到。授权在 B 收下任务后被撤销或过期时，这个任务的结果停在 B 的回执外发箱里，等属主处理。读名片、按任务号查结果等其他请求仍直连 B（`docs/design/1477-relay-back.md` §8，`docs/design/1477-relay-send.md` §6）。
- 钉选开关关掉时（#1599）：经中继收进 CLI 信箱、跨主机交接和请求恢复的在办任务不进 `relay-rollback.json` 的清单；A 自己拼的经中继同步请求（`wait` 不为 `false`）在等冷会话唤醒途中开关翻转时，可能照样收进会话，也不进清单（`docs/design/1477-relay-back.md` §10、`docs/design/1477-wire-options.md` §8）。清单只在热更新把开关改成关时写；改启动配置后重启关掉的，不写清单，`relayRollback` 为 null。

### 本版全部 PR（新到旧，共 9 个）

- fix(superagent): a delivery that fails after reporting its id leaves no binding behind (#1603 review) [#1604](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1604)
- fix(superagent): bind a run's message before an idle session takes it in (#1602) [#1603](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1603)
- feat(relay): pinned keys turned off: refuse relayed requests at admission, list relayed tasks still open (#1477 ii-e) [#1599](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1599)
- fix(task-ledger): a refused receipt outbox stays whole on disk, and every load checks it again (#1600) [#1601](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1601)
- fix(receipt-outbox): a record never sent on an unresolved lane restores after it stops (#1597 review) [#1598](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1598)
- fix(relay): keep the unknown after a busy relay; relay only proven callers' results (#1596 review) [#1597](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1597)
- feat(relay): B sends its final result back to A through the relay (#1477 3b-3b-ii-d-3) [#1596](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1596)
- feat(relay): the relay carries B's signed result to A under its owner's grant (#1477 3b-3b-ii-d-2) [#1595](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1595)
- fix(relay): a CLI forward sent through the relay keeps the relay facts on its row (#1477 3b-3b-ii-d-1) [#1594](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1594)

## 0.8.15（正式版，发布为 GitHub Release）

- 发布方式：同 0.8.14，只发 GitHub Release，包括附注标签、说明和 `npm pack` 的 tgz 附件，不发 npm。npm 上 `latest` 是 0.8.12，`preview` 是 0.8.10-hotfix.8。
- 截点与发布：
  - 发版 PR 以分支名 `next/0.8` 为基线。
  - 合入后，在合并提交上打附注标签 `v0.8.15`，在该提交的干净检出上 `npm pack`，tgz 作为 Release 附件，Release 标为 Latest。
  - tgz 的字节数、SHA-256 与 SHA-1 写在 Release 页面上。
- 范围：`v0.8.14`（`f35ce228`）之后合入 `next/0.8` 的 4 个 PR，用 `git log --first-parent v0.8.14..<截点>` 逐个核对。
- 本次发布不含节点装版。

### 升级注意

- **B 收经中继的请求（#1589，#1477 3b-3b-ii-b）**：名片声明 `relayHop: true`。本机属主确认过 receiver 授权、钉选开关 `originClaimPinnedKeys` 开着时，`/a2a/direct` 收经中继转来的请求：A 的签名用本机钉下的 A 公钥验，本跳用钉下的中继公钥验；其他面不收。没确认过 receiver 授权的节点照旧。`/__dsh_a2a/state` 多 `relayHopTaken` 和按原因分项的 `relayHopRefused`。
- **新路由 `POST /a2a/relay/<grantId>/direct`（#1477 3b-3b-ii-a）**：本机当中继，只在本机属主批准的 relay 授权下，把 A 签给 B 的请求加上本跳证明转给 B，再把 B 的应答原样交回；要开着钉选开关。没批准过 relay 授权的节点对它一律回 404。`/__dsh_a2a/state` 多 `relayForwarded` 和按原因分项的 `relayForwardRefused`。设计见 `docs/design/1477-relay-forward.md`。
- **设了 `apiKey` 的节点（#1477 3b-3b-ii-a）**：`/a2a/direct` 对带 `x-a2a-relay…` 头的请求不再要 `X-API-Key`，由经中继的核对来定；核对不成立回 `relay-hop`（200，`delivered: false`），以前回 401。只带中继头、没有调用方签名的请求也由这条核对来拒。
- **A 经中继发出（#1477 3b-3b-ii-c）**：本机属主确认过对 B 的 sender 授权时，发往 B 的每一次直投都改经该授权的中继发出，包括主路径、回执、替本机 CLI 的转发、跨主机交接和取消通知；一律异步，签名仍签给 B。主路径的任务行记授权、B 的配对和为 B 钉下的公钥。没确认过 sender 授权的节点照旧直投。B 的结果经中继回来要等 ii-d；在那之前，B 连不到 A 时，经中继的任务停在送达。设计见 `docs/design/1477-relay-send.md`。

### 新增

- #1589（#1477 3b-3b-ii-b）：接收方 B 收经中继转来的请求。名片声明 `relayHop: true`。本机属主确认过 receiver 授权、钉选开关 `originClaimPinnedKeys` 开着时，`/a2a/direct` 按 `docs/design/1477-relay-hop.md` §5 的顺序核：receiver 授权有效、中继的配对未吊销且已复核、本跳签名与时窗、代次、授权期限、受众、A 的配对、业务面；A 的签名只走钉选路径。全部成立才照直投收下，别的面见到中继头一律拒。对外只回 `relay-hop`，原因分项记在 `/__dsh_a2a/state` 的 `relayHopRefused`。同一 PR 里，`/a2a/query` 对任务号不合规的查询，在任何查找之前回 `unknown-task`（#1585 评审）。
- #1590（#1477 3b-3b-ii-a）：中继 R 的转发入口 `POST /a2a/relay/<grantId>/direct`。R 先按来源地址限速（每地址每分钟 60、总共 240，超了回 429），再依次核方法与路径、正文上限 512 KiB、单跳、本机 relay 授权（`active`、作用面、期限）、A 的签名（只走钉选路径，验过的配对须是授权的 `sourcePairId`）、B 的名片声明 `relayHop`，然后用 R 的节点钥签本跳转给 B，把 B 的状态码与正文原样交回。方法路径、单跳、授权、A 的签名这几步的拒绝都回同一个不透明 404；A 证明了自己之后，才回 409 `relay-capability-missing` 或 502 `relay-unreachable`（15 秒内没拿到 B 的完整应答）。设计见 `docs/design/1477-relay-forward.md`。
- #1592（#1477 3b-3b-ii-c）：本机属主确认过对 B 的 sender 授权时，A 发给 B 的直投改经该授权指定的中继发出：发到中继的 `/a2a/relay/<grantId>/direct`，签名仍签给 B 的 `/a2a/direct`，`X-API-Key` 按中继的地址取，一律异步、不带等待保护。选路在客户端：发往 B 的每一次直投都经中继，包括主路径、回执、替本机 CLI 的转发、跨主机交接和取消通知。主路径的任务行记授权号、B 的配对号和为 B 钉下的公钥，供 B 的结果经中继回来时核对（ii-d）。没有 sender 授权的节点照旧直投。设计见 `docs/design/1477-relay-send.md`。

### 修复

- #1591（#1565 跟进）：宿主重启后，或插件在运行中的进程里停用再启用后，上游保留下来的运行中派单（最近回报已定、之后没再送过输入）现在按一次空闲结清：已交出去的派单停放，让出执行槽；还有输入在路上的，照旧等它送完。以前这一回合的空闲不会再来：进程重启时，这一回合已随重启结束；进程内重载后，回合与 run 的对应只在内存里，回合结束对不上 run，被当成无归属的空闲丢掉。派单因此一直占着成员唯一的执行槽，同一成员被停放的其他派单收到新输入也回不来。能活过重启的成员（在自己主机上的子团队）照旧不动。

### 已知限制

- 开关 `originClaimPinnedKeys` 开着时，钉选验过的已配对主机若在本机缓存里没有未过期的名片，宿主用配对记录拼一张不签名的身份卡。要签名名片的面（如画布写入）用不上它，这类请求仍要本机缓存里有对方的名片（#1580）。
- 升级前已经被归档掉子单的分单父单不会自动恢复，仍停在未结。被归档的子单可以在 `<team>/archive/state-<日>.jsonl` 里读回（#1505）。
- `run_code` 程序里，`${…}` 中出现反引号（嵌套模板串，或那里的字符串、正则、注释里的反引号）时，后面的模板串仍会配错；`${…}` 里写的字符串不单独读出，它拼出的调用单独出卡。两者都是多出卡的方向（#1513）。
- `skip`、`defer` 策略下，成员的唤醒若又被挂起，挂起期间健康只报 `member-wake-held`；内存回落、守卫再查时才再报 `heap-expansion` 拒绝（#1524）。
- 路由席到保留期满还没整合的拆分冲突，仍随父单归档离开，冲突记录不进归档；在这之前团队健康一直报着它（#1510 第 3 项，#1534）。拆分清理时子单停不下来、它的请求又已离开时，这条清理会一直留着；手动停掉那个子单，下一次归档就会收掉（#1514 评审）。
- 卸载期间到达的路由找不到这名成员。助理的 `session prompt` 对已卸载成员回「未加载」，同伴消息被拒，都不会唤醒它（#1488 已知限制）。
- 一轮派单里有多名成员拒收同一张工单时，只记最后一名：之前拒收的成员不算它手上的工作，仍可能赶在团队重试之前被空闲卸载（#1569 评审 N2）。
- 各子单声明不一致、没有整合而正式结果已经结算的拆分，声明仍留在交付账本里，等保留期归档拆分才离开；保留期关着时一直占着待定名额（#1550 PE3）。
- 宿主读不到承办队列的成员（远端成员、Pi 成员、已卸载的成员）仍按认领放行压住的输入：认领对不上的，之后的输入照旧压着（#1565）。
- 席位处在维护阶段时（属主发 `/compact`，或席位加载时初始化），宿主读到它空闲，这期间到达的每条输入各发一张卡，不合成一张。维护结束后席位照常按顺序取走，输入不丢也不卡（#1577 复评应改）。
- `a2a-net serve` 缺运行时包时打印的安装行是 `npm i @nelsonlongxiang/dsh-open-a2a-net@0.8.15 …`，npm 上没有这个版本：把第一个包换成 Release 的 tgz 路径，其余照抄。
- 宿主重启后，远端会话成员和 Pi 席位上保留的运行中派单也按回合结束结清（#1591）。它们的回合跑在自己的主机上，本机重启时可能还没跑完：这时让出的执行槽可能先派给别的单，卡片排进或插进那个还在跑的回合；之后迟到的回合结束被忽略，不丢单（#1591 评审 A1）。
- 中继还差一片：接收方的结果经中继回到 A（#1477 3b-3b-ii-d）。在那之前，B 连不到 A 时，经中继发出的任务停在送达，按任务号对账；替本机 CLI 转发的任务行不记授权（#1592 评审应改 1）。读名片、按任务号查结果等其他请求仍直连 B。

### 本版全部 PR（新到旧，共 4 个）

- feat(relay): A sends its direct requests for B through the relay its owner's sender grant names (#1477 3b-3b-ii-c) [#1592](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1592)
- fix(superagent): recovery settles a kept Assignment whose turn end will never come (#1565 follow-up) [#1591](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1591)
- feat(relay): the relay forwards A's request to B under its owner's grant (#1477 3b-3b-ii-a) [#1590](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1590)
- feat(relay): B takes a request that came through a relay, under its owner's receiver grant (#1477 3b-3b-ii-b) [#1589](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1589)

## 0.8.14（正式版，发布为 GitHub Release）

- 发布方式：同 0.8.13，只发 GitHub Release，包括附注标签、说明和 `npm pack` 的 tgz 附件，不发 npm。npm 上 `latest` 是 0.8.12，`preview` 是 0.8.10-hotfix.8。
- 截点与发布：
  - 发版 PR 以分支名 `next/0.8` 为基线。
  - 合入后，在合并提交上打附注标签 `v0.8.14`，在该提交的干净检出上 `npm pack`，tgz 作为 Release 附件，Release 标为 Latest。
  - tgz 的字节数、SHA-256 与 SHA-1 写在 Release 页面上。
- 范围：`v0.8.13`（`854e110f`）之后合入 `next/0.8` 的 5 个 PR，用 `git log --first-parent v0.8.13..<截点>` 逐个核对。
- 本次发布不含节点装版。

### 升级注意

- **新路由 `POST /a2a/relay-result`（#1583）**：经中继发出的任务，接收方把签过名的最终结果送到这里结清。3b-3b 接上之前没有任务经中继发出，它对任何请求都回 404 或 400（正文过大回 413，同一来源太频繁回 429）；`/__dsh_a2a/state` 多五个计数 `relayResultSettled`、`relayResultReplay`、`relayResultConflict`、`relayResultRefused`、`relayResultLate`。
- **中继授权的属主入口收紧（#1583）**：
  - 属主写的期限只收带 `Z` 或时差的 ISO-8601（0.8.13 收 `Date.parse` 能读的任何写法），账本统一存成 `toISOString` 的形式。
  - 0.8.13 写下的不带时区的期限照旧按本机时区读。中继下一次 `change` 时，属主没给的那一端按这个时刻改存成 `toISOString`（#1586）。
  - `change` 不收空改动，回 `input`；配对已失效的授权，`change` 回 `unpaired`。
  - 更高代次的确认不能换掉所列的配对，回 `input`。
- **开关 `originClaimPinnedKeys`（0.8.13 起）补两点（#1582 评审）**：新配对的地址带路径（挂载）时，确认写下的 `verifiedCallerUrls` 为空，打开开关后这台主机的请求以 `paired-url-not-allowed` 被拒，同样先用 `review-pair` 核对根 origin；`review-pair` 要带 `basis`，只收 `peer-host-ui`（在对端宿主本机界面上核对）或 `offline`（线下与对端属主核对）。

### 新增

- #1583（#1477 3b-3a）：经中继发出的任务，接收方签名的最终结果回到发送方结清，这一片是发送方。`POST /a2a/relay-result` 读体之前先按来源地址限速（每地址每分钟 60、总共 240）；读体之后依次核头与回执、受众、任务行上的授权与配对、这条授权在本机读作 `active` 且角色是 `sender`，再用为接收方钉下的公钥验签。全部成立后照直投的回执结清，不加新凭据。每个任务只认一份结果：同一份再来回同样的 200，另一份回 409；涉及本机记录的拒绝一律回同一个 404。远端外发的任务行加 `relayGrantId`、`targetPairId` 两个字段。设计见 `docs/design/1477-relay-result.md`。
- #1584（#1477 3b-3b-i）：中继本跳证明的四个纯函数 `src/relay-hop.ts`：请求摘要、签、读、验。设计 `docs/design/1477-relay-hop.md` 写明线上格式、冻结向量，以及接收方接线后的核对顺序。还没有接线，在用节点不受影响。

### 修复

- #1585（本版 #1583 的评审跟进）：中继结果在幂等存储里的键改为 `relay-result <taskId>`（冒号换成空格），任务号不会与它相同，直投的任务占不住接收方结果的键。
- #1586（本版 #1583 的评审跟进）：变更授权时，属主没给的作用面和期限按账本存的形式保留。0.8.13 写下的不带时区的期限，只改作用面或一端时不用再把两端都重给一遍；属主这次给的仍要带时区。
- #1587（#1565 跟进）：成员派单回合的结束现在都能传到执行器。原来有两条路会丢掉它，派单因此在回合结束后一直占着成员唯一的执行槽，同一成员被停放的其他派单收到新输入后回不来：一是回合中途取进一条不带 run 的消息（本人插话、宿主注入的自查），把这一回合和派单的对应删掉了；二是下一回合紧接着开始，整个 agent 中间不转空闲。现在回合中途取进的消息不改这一回合的对应；认领进入新回合时，上一回合按结束报给它的派单，除非这次认领或还在会话里等着的消息属于同一个派单。本人在派单回合中途和席位说话时，这一回合照旧算这张单的：回合结束后席位会收到「和属主的对话与本单无关，接着做」的提示，派单接着做（这条规则原本就有，以前这种回合对不上派单，用不上它）。

### 已知限制

- 开关 `originClaimPinnedKeys` 开着时，钉选验过的已配对主机若在本机缓存里没有未过期的名片，宿主用配对记录拼一张不签名的身份卡。要签名名片的面（如画布写入）用不上它，这类请求仍要本机缓存里有对方的名片（#1580）。
- 升级前已经被归档掉子单的分单父单不会自动恢复，仍停在未结。被归档的子单可以在 `<team>/archive/state-<日>.jsonl` 里读回（#1505）。
- `run_code` 程序里，`${…}` 中出现反引号（嵌套模板串，或那里的字符串、正则、注释里的反引号）时，后面的模板串仍会配错；`${…}` 里写的字符串不单独读出，它拼出的调用单独出卡。两者都是多出卡的方向（#1513）。
- `skip`、`defer` 策略下，成员的唤醒若又被挂起，挂起期间健康只报 `member-wake-held`；内存回落、守卫再查时才再报 `heap-expansion` 拒绝（#1524）。
- 路由席到保留期满还没整合的拆分冲突，仍随父单归档离开，冲突记录不进归档；在这之前团队健康一直报着它（#1510 第 3 项，#1534）。拆分清理时子单停不下来、它的请求又已离开时，这条清理会一直留着；手动停掉那个子单，下一次归档就会收掉（#1514 评审）。
- 卸载期间到达的路由找不到这名成员。助理的 `session prompt` 对已卸载成员回「未加载」，同伴消息被拒，都不会唤醒它（#1488 已知限制）。
- 一轮派单里有多名成员拒收同一张工单时，只记最后一名：之前拒收的成员不算它手上的工作，仍可能赶在团队重试之前被空闲卸载（#1569 评审 N2）。
- 各子单声明不一致、没有整合而正式结果已经结算的拆分，声明仍留在交付账本里，等保留期归档拆分才离开；保留期关着时一直占着待定名额（#1550 PE3）。
- 宿主读不到承办队列的成员（远端成员、Pi 成员、已卸载的成员）仍按认领放行压住的输入：认领对不上的，之后的输入照旧压着（#1565）。
- 席位处在维护阶段时（属主发 `/compact`，或席位加载时初始化），宿主读到它空闲，这期间到达的每条输入各发一张卡，不合成一张。维护结束后席位照常按顺序取走，输入不丢也不卡（#1577 复评应改）。
- `a2a-net serve` 缺运行时包时打印的安装行是 `npm i @nelsonlongxiang/dsh-open-a2a-net@0.8.14 …`，npm 上没有这个版本：把第一个包换成 Release 的 tgz 路径，其余照抄。

### 本版全部 PR（新到旧，共 5 个）

- fix(superagent): a ticket's turn end reaches the executor (#1565 follow-up) [#1587](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1587)
- fix(relay): a grant change keeps the period it leaves out as the book stores it (#1583 review 应改 3) [#1586](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1586)
- fix(relay): keep a relayed result's key apart from direct task ids (#1583 review 应改 2) [#1585](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1585)
- feat(relay): the relay's proof for one hop: digest, sign, read, verify (#1477 3b-3b-i) [#1584](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1584)
- feat(relay): the sender takes the receiver's signed result on /a2a/relay-result (#1477 3b-3a) [#1583](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1583)

## 0.8.13（正式版，发布为 GitHub Release）

- 发布方式：同 0.8.12，只发 GitHub Release，包括附注标签、说明和 `npm pack` 的 tgz 附件，不发 npm。npm 的 `latest` 在本版发布前已是 0.8.12，`preview` 仍是 0.8.10-hotfix.8。
- 截点与发布：
  - 发版 PR 以分支名 `next/0.8` 为基线。
  - 合入后，在合并提交上打附注标签 `v0.8.13`，在该提交的干净检出上 `npm pack`，tgz 作为 Release 附件，Release 标为 Latest。
  - tgz 的字节数、SHA-256 与 SHA-1 写在 Release 页面上。
- 范围：`v0.8.12`（`5f919f31`）之后合入 `next/0.8` 的 5 个 PR，用 `git log --first-parent v0.8.12..<截点>` 逐个核对。
- 本次发布不含节点装版。

### 升级注意

- **新开关 `originClaimPinnedKeys`，默认关（#1580）**：不打开时，入站验签照旧在线取对方名片，与 0.8.12 相同。打开后，已配对主机的请求改用配对时钉下的公钥验签：
  - 本版之前确认的配对没有属主复核，这些主机的请求以 `paired-unreviewed` 被拒。打开前，先在配对面用 `review-pair` 给它们补上复核（#1490）。
  - 与已配对主机同 team 名、本身未配对的主机会被拒（C-min §3.2 第一行的例外）。
  - 已复核的有效配对算与本机连通（完整名片、画布管理）。从 `peers` 删掉对方断不开，要 unpair 或 revoke（C-min §3.4）。
- **属主设置面写网络键，回的 `restartNeeded` 改为 `false`（#1580）**：`network.peers` 等键自 #838 H 起就热生效，只有 `announce` 仍要重启。
- **新路由 `/__dsh_a2a/relay-grants`（#1581）**：属主在本机批准、确认、变更、撤销中继授权，记在 `<dsh-home>/a2a/relay-grants.json`。还没有读它的地方，在用节点不受影响。

### 新增

- #1490（#1477 3b-1a）：配对记录加属主确认的根地址 `verifiedCallerUrls` 与属主复核 `review`，配对面 `propose`、`accept` 确认时一并写入。本版之前的配对用新的属主动作 `review-pair` 补复核：给出该行钉选公钥的完整 64 位指纹和已有地址的根 origin。钉选验签只认复核过的记录。
- #1486（#1477 3b-1b）：钉选验签器 `src/pinned-verify.ts`。命中单条已复核的配对记录后，先核 caller 形状、±5 分钟与受众，再用钉选公钥验 Sig2 或 Sig3（带 body 时连摘要一起验）；名片缓存里的钥与钉选钥不同时回 `paired-key-conflict`。这一片还没接进宿主，由 #1580 接上。
- #1580（#1477 3b-1b-ii）：钉选验签接进宿主的入站验签，由开关 `originClaimPinnedKeys` 控制（见升级注意）。开着时，已配对主机即使名片取不到也能验过，不进 #64 的窗口计数；钉选路径的拒绝不回落到在线取卡。state 与 net-doctor 给出 `pairedPinVerifiedInbound`、`pairedPinKeyConflict`、`pairedPinRevokedRefused` 三个计数，冲突数大于 0 时 net-doctor 报警告 `paired-key-conflict`。
- #1581（#1477 3b-2）：中继授权的账本 `<dsh-home>/a2a/relay-grants.json` 与属主入口 `GET`/`POST /__dsh_a2a/relay-grants`。三台主机各记一行，只由本机浏览器属主批准或确认；每行记下两条配对当时的完整公钥指纹与配对时间，配对解除、重新配对或换钥后读作 `unpaired`。代次只增；撤销留墓碑并腾出名额，同时有效的至多 64 条。中继与接收方的核对随 3b-3b 接上。

### 文档与测试

- #1579（#1560、#1577 评审跟进）：给两次评审点名的路补用例：宿主忽略子单请求时记 `audit: { by: 'host' }`、原因里没有 `ignoredFromCard`；在跑的席位下一回合队列不空时，下一张输入卡先压住，席位空闲后与新来的输入合成一张。空闲规则的注释写明维护阶段这一例外，代码不变。

### 已知限制

- 开关 `originClaimPinnedKeys` 开着时，钉选验过的已配对主机若在本机缓存里没有未过期的名片，宿主用配对记录拼一张不签名的身份卡。要签名名片的面（如画布写入）用不上它，这类请求仍要本机缓存里有对方的名片（#1580）。
- 升级前已经被归档掉子单的分单父单不会自动恢复，仍停在未结。被归档的子单可以在 `<team>/archive/state-<日>.jsonl` 里读回（#1505）。
- `run_code` 程序里，`${…}` 中出现反引号（嵌套模板串，或那里的字符串、正则、注释里的反引号）时，后面的模板串仍会配错；`${…}` 里写的字符串不单独读出，它拼出的调用单独出卡。两者都是多出卡的方向（#1513）。
- `skip`、`defer` 策略下，成员的唤醒若又被挂起，挂起期间健康只报 `member-wake-held`；内存回落、守卫再查时才再报 `heap-expansion` 拒绝（#1524）。
- 路由席到保留期满还没整合的拆分冲突，仍随父单归档离开，冲突记录不进归档；在这之前团队健康一直报着它（#1510 第 3 项，#1534）。拆分清理时子单停不下来、它的请求又已离开时，这条清理会一直留着；手动停掉那个子单，下一次归档就会收掉（#1514 评审）。
- 卸载期间到达的路由找不到这名成员。助理的 `session prompt` 对已卸载成员回「未加载」，同伴消息被拒，都不会唤醒它（#1488 已知限制）。
- 一轮派单里有多名成员拒收同一张工单时，只记最后一名：之前拒收的成员不算它手上的工作，仍可能赶在团队重试之前被空闲卸载（#1569 评审 N2）。
- 各子单声明不一致、没有整合而正式结果已经结算的拆分，声明仍留在交付账本里，等保留期归档拆分才离开；保留期关着时一直占着待定名额（#1550 PE3）。
- 宿主读不到承办队列的成员（远端成员、Pi 成员、已卸载的成员）仍按认领放行压住的输入：认领对不上的，之后的输入照旧压着（#1565）。
- 席位处在维护阶段时（属主发 `/compact`，或席位加载时初始化），宿主读到它空闲，这期间到达的每条输入各发一张卡，不合成一张。维护结束后席位照常按顺序取走，输入不丢也不卡（#1577 复评应改）。
- `a2a-net serve` 缺运行时包时打印的安装行是 `npm i @nelsonlongxiang/dsh-open-a2a-net@0.8.13 …`，npm 上没有这个版本：把第一个包换成 Release 的 tgz 路径，其余照抄。

### 本版全部 PR（新到旧，共 5 个）

- feat(relay): the owner approves, confirms, changes and revokes relay grants (#1477 3b-2) [#1581](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1581)
- feat(origin-claim): the host verifies paired hosts under their pinned keys (#1477 3b-1b-ii) [#1580](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1580)
- feat: #1477 3b-1b pinned-key verifier (not wired yet) [#1486](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1486)
- feat: #1477 3b-1a paired trust record runtime and confirmation write path [#1490](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1490)
- test(superagent): pin the two paths the #1560 and #1577 reviews named [#1579](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1579)

## 0.8.12（正式版，发布为 GitHub Release）

- 发布方式：同 0.8.11，只发 GitHub Release，包括附注标签、说明和 `npm pack` 的 tgz 附件，不发 npm。npm 的 `latest` 仍是 0.8.9，`preview` 仍是 0.8.10-hotfix.8。
- 截点与发布：
  - 发版 PR 以分支名 `next/0.8` 为基线。
  - 合入后，在合并提交上打附注标签 `v0.8.12`，在该提交的干净检出上 `npm pack`，tgz 作为 Release 附件，Release 标为 Latest。
  - tgz 的字节数、SHA-256 与 SHA-1 写在 Release 页面上。
- 范围：`v0.8.11`（`b455b339`）之后合入 `next/0.8` 的 19 个 PR，用 `git log --first-parent v0.8.11..<截点>` 逐个核对。
- 本次发布不含节点装版。

### 升级注意

- **空闲卸载多了两种要等的情况（#1569、#1570）**：0.8.11 默认开启的空闲成员卸载，下面两种成员现在留着不卸：
  - 日志的回放估算（日志大小的 8 倍）本身就够到唤醒预算的成员，不论哪种策略都不卸载，和列在 `wakeExcludeSessions` 里的成员、日志超过 `wakeMaxLogMiB` 且策略为 `queue` 或 `skip` 的成员一样。这种成员会一直加载着；要让它能卸载，先轮转它的日志。
  - 团队还在反复派给它的工单（还在排队，最后一张派单卡被它拒收）算作它手上的工作，等这张单派走或结束才卸载。这张单被总工或属主点名给另一名成员后，只算那名成员的，拒收的成员照常卸载（#1577）。
- **回退到本版之前的宿主（#1576）**：结果已送达的多成员整合，在旧宿主上，总工重复整合时回 `integrationPending: false` 加 `integration-result-pending`；子单续开再报交付时，旧宿主把根单的一行写进账本，但不列出，查不到也不能评分，成员的回答带 `deliveryUnconfirmed: true`。升回本版后这一行会列出，记在报的那名成员名下、能评分，这时用 skip 把它标掉；或者不要回退到本版之前。留在旧宿主上时，它自己的状态保留期（`superagentStateKeepDays`，默认 2 天）归档根单之后，这一行在旧宿主上也会列出、能评分，出现时同样用 skip 标掉。

### 修复

- #1561（#1542，#1546 第三轮评审跟进）：账本满了时，祖先读不出的冲突拆分算进最后一类（等保留期），拒绝原因和设计稿写明这一类；`report()` 读祖先出错时照常回 `deliverable-storage` 拒绝。用例补上这种拆分，评审时存活的三个变异都被抓到。
- #1523（#1520，#1517 评审跟进）：凭据审计的 `..` 守卫从折叠路径的地方移到读整段文本的地方。
  - 工具的目标（`read`、`write`、`edit`）、搜索工具的 `path` 和 `include`、笔记的 `files`、自由文本里的裸词这类单一路径，0.8.11 里带空白又含 `..` 时记为未解析；本版改回折叠 `..`，保留 24 小时去重键。
  - 用 JS 转义写的空白（`\t`、`\x20`）不再绕过守卫；程序字符串里文件名紧挨转义（如源码里写的 `\n`）时，整段记为未解析。
  - 代价都在多出卡的方向：引号串、模板串里含 `..` 的 Windows 路径，以及引号内以 `;` 或 `)` 结尾、又含 `..` 的路径，记为未解析，按 10 分钟间隔合并。
- #1556（#1519，#1547、#1544 评审跟进）：处理已放开拆分日志的那一圈，每圈只读一次线程表，只处理已有评估接着的子单请求。只在排队的那种，等它的评估开始时由门决定，所以团队暂停时不会每圈都告警。忽略失败时，重复调用的回答写明请求已按一张票（父单）接下，子单请求由宿主稍后决定、不经过总工。子单被拒时，每一份都指名自己的票；父单被保留期归档后，回答照实说它已离开团队状态。
- #1562（#1549）：整合结果落成交付行之后，子单又收到输入时，这一行不再因拆分版本变了而消失：子单仍是完成状态（如收到自动消息）时照常列出、能评分，重启后也一样；人发来的消息会重开子单，子单再完成之前这一行不列出。落成行之前的整合照旧：子单收到新输入就判为过时（`integration-stale`）。
- #1569（#1525）：团队还在反复派给成员的工单（还在排队、最后一张派单卡被它拒收；成员已卸载、正被唤醒时的拒收也算）算作它手上的工作，空闲卸载和成员会话重置都等这张单派走或结束。此前属主刚打开的成员，可能赶在团队 30 秒一次的重试之前被下一轮巡检卸掉。
- #1566（#1554，#1552 的后续）：各处短号统一成插件显示的那一种：`session-` 之后的前 8 个字符，导入会话是 `import-` 加它的前 8 位十六进制。此前几处按前 8 个字符取，导入会话都成了 `import-0`：已加入的导入会话映射不到规划板上的本地卡，两个导入的远端成员占同一张卡，导入成员不能按句柄派单，用导入会话确认画布来源时总被拒，日志总量告警里的网页会话显示成 `session-`。
- #1563（#1537）：A2A 来的请求拆给多名成员时，路由席的整合结果照常作为正式结果发给请求方，不带交付物；此前发送时取交付物出错，回复重试 24 小时后被丢掉，请求方拿不到结果。交付表里的行照旧等 R5 的归属规则，不编造归属。
- #1570（#1525，#1527 评审跟进）：单是日志估算的回放大小（日志的 8 倍）就达到唤醒预算的成员，不论哪种策略、`wakeMaxLogMiB` 填多少，都不再被空闲卸载：唤醒守卫对它的 `heap-expansion` 拒绝算作持续拒绝，和在排除名单里、日志超过上限一样处理。此前这种成员会被卸载，之后它的活怎么唤醒都不会成功。
- #1567（#1565）：#1142 的压住多了一个放行条件：承办的队列（排队加插入）为 0 时，压住的输入合成一张发出；承办每读一次，不论这次读算不算认领，都重查一次。读不到队列时（成员已卸载，或是远端、Pi 成员），仍按认领判断。此前读不计入认领的承办（有过已消费的 run，或认领对不上 run），之后的输入会一直压着，直到重启宿主。
- #1571（#1543 第一块）：凭据审计把 `xargs sh -c`、`xargs -I{} sh -c '{}'`、`find -exec sh -c '…{}…'`、`busybox sh`、`parallel`、进程替换 `>(sh)`、`<(…)` 也算作把看不见的文本交给 shell。命令里带受保护文件名时按调用计键，`..` 折叠不再把两条不同的命令并成一张卡。
- #1573（#1558）：CLI 帮助和投递来源报错里引用的两份文档（`docs/design/superagent-pi-platform.md`、`docs/protocol/delivery-origin-auth.md`）随包发出；「随包文档」测试改为扫 `src/`、`cli/`、`cordis.patch.yml` 的全部非注释行。
- #1572（#1543 第三块）：凭据审计读命令前的变量赋值（如 `KUBECONFIG`）时，整个值照旧当一条路径判、计键；值按 `:` 切出多段时，每段也各自判断、各自折叠 `..`，键取两者的并集；值开头盘符后的冒号（`C:/…`）不切。`<钥匙文件>:/../x` 这种写法不再把这个钥匙文件并进别的文件的键。
- #1574（#1543 第二块）：凭据审计把写在选项值里的命令当成命令来判：git 的 `--exec`、`--upload-pack`、`--receive-pack`，git grep 的 `-O`、`--open-files-in-pager`，sort 的 `--compress-program`，ag 的 `--pager`。选项和值照旧留在程序的参数里，值另外当一条命令判：值里的命令读了钥匙文件就出卡；第一道关和外发判定也读这些值，名字紧跟 `;`、`|`、`&&` 时照样出卡，值里的发送算向外发送。值写在下一个词里的 git archive、sort 照旧按调用计键。
- #1575（#1525 第 2 项、#1529 N6）：工作台团队页的每条健康问题都照宿主的说法显示。原来工作台只认得 4 种代码，其余 20 多种（如 `member-wake-held`、`session-log-oversized`）只显示裸代码；现在团队状态的健康行带着卡片用的那句话，工作台照着显示。宿主也补上了 `ticket-quiet`（用标题和分钟数，原来写的是「工单 <工单号> 很久没有动静」）和 `ticket-orphaned`（「没有持票席」，和 P0 卡一致）的说法；没有自己说法的代码，兜底写出代码和工单，不再说「很久没有动静」。
- #1576（#1550，#1546 评审 PE1）：多名成员的子单经总工整合、结果送达以后，交付账本放掉这些声明占着的待定名额，声明留在整合记录里等 R5；此后同一根单再来的声明（子单续开再报）在对账时放掉，R5 之前不出行。此前这些声明要等保留期才离开，保留期关着时，整合过 50 个两成员拆分的团队就收不了带交付的 ready。总工收到的整合回答不变；冲突又已结算、没有整合的拆分仍留到保留期（PE3，见 #1550）。
- #1560（#1555，#1547 评审的既有问题）：拆分清理放开后宿主自己忽略子单请求，这条决定记上 `audit: { by: 'host' }`，原因里不再带 `ignoredFromCard`（原来读起来像属主在卡上点的忽略）；总工或属主经决定工具做的忽略照旧带着。
- #1577（#1565，#1567、#1569 评审跟进）：宿主读得到承办的队列时，压住的输入只看队列：席位正在跑，它下一回合的队列为 0 才发出，不为 0 就继续压（插入本回合的消息不算）；席位空闲时照常发出，输入卡会唤醒它，它按顺序把队列取完；读不到队列才看认领。此前队列不空时，一次别的认领（如席位自己的计划消息）也会放出下一张，上一张输入卡还排着。成员拒收的单被总工或属主点名给另一名成员后，不再算作拒收成员手上的工作，它可以照常空闲卸载。

### 文档与测试

- #1559（#1529，#1551 评审跟进）：随包发出的 PTC 设计稿（席位文案让读者来这里查原因）照代码写明入口怎么选包：有 `setRoot` 的宿主（DSH 0.3.0）用 registry，有 `setExecutor` 的（DSH 0.2.2）用 executor，旧版工具留在原生执行；写明两条路径等运行时各打什么警告（registry 打「waiting for a compatible provider」，executor 不打）。「随包文档」测试再核被引用的文档在仓里确实存在，`files` 里 `!` 开头的条目算作不发出。
- #1568（#1564 评审跟进）：两份 README 里 `superagentIdleUnloadHours` 的说明照实写：填非整数时不卸载任何人；填 1–168 以外的数时，配置校验不通过，宿主不加载本插件。与 0.8.11 的说明一致。

### 已知限制

- 升级前已经被归档掉子单的分单父单不会自动恢复，仍停在未结。被归档的子单可以在 `<team>/archive/state-<日>.jsonl` 里读回（#1505）。
- `run_code` 程序里，`${…}` 中出现反引号（嵌套模板串，或那里的字符串、正则、注释里的反引号）时，后面的模板串仍会配错；`${…}` 里写的字符串不单独读出，它拼出的调用单独出卡。两者都是多出卡的方向（#1513）。
- `skip`、`defer` 策略下，成员的唤醒若又被挂起，挂起期间健康只报 `member-wake-held`；内存回落、守卫再查时才再报 `heap-expansion` 拒绝（#1524）。
- 路由席到保留期满还没整合的拆分冲突，仍随父单归档离开，冲突记录不进归档；在这之前团队健康一直报着它（#1510 第 3 项，#1534）。拆分清理时子单停不下来、它的请求又已离开时，这条清理会一直留着；手动停掉那个子单，下一次归档就会收掉（#1514 评审）。
- 卸载期间到达的路由找不到这名成员。助理的 `session prompt` 对已卸载成员回「未加载」，同伴消息被拒，都不会唤醒它（#1488 已知限制）。
- 一轮派单里有多名成员拒收同一张工单时，只记最后一名：之前拒收的成员不算它手上的工作，仍可能赶在团队重试之前被空闲卸载（#1569 评审 N2）。
- 各子单声明不一致、没有整合而正式结果已经结算的拆分，声明仍留在交付账本里，等保留期归档拆分才离开；保留期关着时一直占着待定名额（#1550 PE3）。
- 宿主读不到承办队列的成员（远端成员、Pi 成员、已卸载的成员）仍按认领放行压住的输入：认领对不上的，之后的输入照旧压着（#1565）。
- 席位处在维护阶段时（属主发 `/compact`，或席位加载时初始化），宿主读到它空闲，这期间到达的每条输入各发一张卡，不合成一张。维护结束后席位照常按顺序取走，输入不丢也不卡（#1577 复评应改）。
- `a2a-net serve` 缺运行时包时打印的安装行是 `npm i @nelsonlongxiang/dsh-open-a2a-net@0.8.12 …`。发版时 npm 上没有这个版本；2026-12-21 起 npm 上有了，`latest` 指向它，与 Release 的 tgz 是同一个包（SHA-1 `bf195b1f…` 相同），这一行可以照抄。

### 本版全部 PR（新到旧，共 19 个）

- fix(superagent): a readable queue alone holds a member's next Input; a ticket kept for another member leaves the refuser (#1565) [#1577](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1577)
- fix(superagent): the host's own ignore of a part request says the host made it (#1555) [#1560](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1560)
- fix(superagent): a split whose result is out gives its delivery ledger slots back (#1550) [#1576](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1576)
- fix(workbench): show every health problem in the host's own words (#1525) [#1575](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1575)
- fix(credential-audit): judge a command given in an option's value as the command it is (#1543) [#1574](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1574)
- fix(credential-audit): judge each file of a colon-separated credential variable on its own (#1543) [#1572](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1572)
- fix(pack): ship the documents user-facing texts cite, and check every source text's citations (#1558) [#1573](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1573)
- fix(credential-audit): count text that xargs, find, parallel, busybox and process substitution hand to a shell (#1543) [#1571](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1571)
- fix(superagent): a held Input goes out once the member's queue is empty (#1565) [#1567](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1567)
- fix(wake): a log whose own replay estimate reaches the wake budget is a lasting refusal (#1525) [#1570](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1570)
- fix(superagent): send a mixed-member split's integrated result to its A2A requester (#1537) [#1563](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1563)
- fix: one short session id everywhere, imported sessions included (#1554) [#1566](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1566)
- fix(superagent): a ticket the team keeps offering a member is its work for idle unload (#1525) [#1569](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1569)
- docs(readme): an out-of-range superagentIdleUnloadHours stops the plugin from loading [#1568](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1568)
- docs(superagent): the shipped PTC note says how the entry picks its provider (#1529) [#1559](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1559)
- fix(superagent): a projected integration's row stays listed after a part gets one more input (#1549) [#1562](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1562)
- fix(superagent): a released split's pass reads its table once and leaves a queued part request to the gate (#1519) [#1556](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1556)
- fix(superagent): guard a span's `..`, not one path's (#1520) [#1523](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1523)
- fix(superagent): a full ledger names the splits whose ancestry cannot be read (#1542) [#1561](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1561)

## 0.8.11（正式版，发布为 GitHub Release）

- 发布方式：同 0.8.10，只发 GitHub Release，包括附注标签、说明和 `npm pack` 的 tgz 附件，不发 npm。npm 的 `latest` 仍是 0.8.9，`preview` 仍是 0.8.10-hotfix.8。
- 截点与发布：
  - 发版 PR 以分支名 `next/0.8` 为基线。
  - 合入后，在合并提交上打附注标签 `v0.8.11`，在该提交的干净检出上 `npm pack`，tgz 作为 Release 附件，Release 标为 Latest。
  - tgz 的字节数、SHA-256 与 SHA-1 写在 Release 页面上。
- 范围：`v0.8.10`（`29607b01`）之后合入 `next/0.8` 的 37 个 PR，用 `git log --first-parent v0.8.10..<截点>` 逐个核对。
- 本次发布不含节点装版。

### 升级注意

- **DSH 0.3.0-rc.3 节点要装 v0.8.10 或本版（#1529）**：rc.3 把预设作用域里的工具选择接口从 `setExecutor` 换成了 `setRoot`。0.8.10-hotfix.8 及更早的版本只认 `setExecutor`，在 rc.3 上 `a2a-net-ptc` 预设会坏掉，团队席位会静默退回原生工具，code mode 关闭。v0.8.10 已经认得 `setRoot`（`3977d062`）；本版另外会在宿主没有任何 code mode 接口时打 warn，并在团队健康里报出（#1531）。换装后可以这样核对（#1450 第 3 步评论里建议补上的两项）：`agentPresets/list` 里没有 `broken`，团队席位新一轮请求带 `run_code`。
- **空闲成员卸载默认开启（#990，#1488）**：本地 superagent 成员同时满足下面三条时，宿主把它卸载：
  - 运行时空闲满 `superagentIdleUnloadHours`（默认 4 小时，填 1–168 的整数；填非整数时谁都不卸载，填 1–168 以外的数时配置校验不通过，宿主不加载本插件）；
  - 手上没有在办或排队的工作；
  - 唤醒守卫能把它重新加载回来。

  宿主每 5 分钟巡一次，每次最多卸载一名。卸载后，有活来就经交接唤醒把它唤回，历史、工单和设置都保留；团队优先把活派给已加载的成员。

  以下两类成员不卸载：
  - 列在 `wakeExcludeSessions` 里的成员；
  - 日志超过 `wakeMaxLogMiB`、且 `wakeOverLimitPolicy` 为 `queue` 或 `skip` 的成员（不设策略时，没设 `wakeMaxLogMiB` 默认 `queue`，设了默认 `skip`）。

  回退：设 `superagentIdleUnload: false`，或设环境变量 `DSH_SUPERAGENT_IDLE_UNLOAD=0`，重启宿主后生效。
- **run_code 程序里的调用并进程序那张卡（#1474，#1497）**：程序在代码里原样写出的命令或文件，被它派出的 `bash`、读写工具碰到凭据时，不再各出一张卡，只在程序的卡上列出这次调用的命令预览（已遮蔽，相同的只列一次，最多 5 条）。列满之后的新调用、运行时拼出来的命令或路径、外层卡已决定或超时关掉后的外发、程序调用 `run_code` 10 分钟之后才派出的调用等，照旧各自出卡。

### 能力与行为变化

- #1488：唤醒内存预算把 swap 也算进去（仅 Linux，其他平台只算 RSS）；另外周期性检查 V8 堆，压力高时告警。
- #1497：程序那张卡上的「在团队设置里禁用这个工具」只在两个条件都满足时生效：卡上列出的调用都来自同一个工具，并且至少一条来自出卡的程序。生效时禁的就是那个工具，否则照旧拒绝。
- #1532（#1529 第 2 项）：本团队的本机席位里，预设本该带 code mode 的（成员、办公模式成员、观察者），如果本进程为它建的最近一次请求有 `bash` 或 `pwsh`、没有 `run_code`，团队健康会报出这一席（`member-code-mode-off`）。读的是会话自己记下的 `request/header`，也就是 #1450 清单切换后要核的那一项，只是比它窄：同时带 `run_code` 和 `bash` 的请求不报。原因分两种：`native-tools` 每席一行，原因看宿主日志里以 `superagent:` 开头的警告；`tools-row-mode` 是旧版工具（DSH 0.2.1），整机只报一行、写明各席位，推荐换到 DSH 0.2.2 或 0.3.0。宿主配置里 tools 行的 `mode` 是本机所有会话的默认，总工也在内，设成 `ptc` 还要有 PTC runtime（#1538）。重启后，席位第一次请求之前不报；闲置释放期间沿用上一次的结果。宿主整体没有 code mode 接口时，只报 #1531 的那一行。旧版工具那一行和 #1531 那一行原因、建议都不同，各有各的健康键：一张没处理的卡、一次「先忽略 24 小时」只管自己那一行（#1551）。两段席位文案引的 `docs/design/superagent-ptc-activation.md` 随包发出。

### 修复

- #1496：写工具（`write`、`edit`、`Write`、`Edit`、`write_file`、`edit_file`）带目标路径时，凭据审计只按目标路径记类别。写入的内容、`new_string` 或工作目录里提到凭据文件名，不再被记成 `credential-file`。
- #1503（#1499）：会话的工具作用域读不到时（未加载，或空闲卸载后仍算已加载），健康检查不再报 `extra-tool-unresolved`／`session-scope-unknown`，不再每小时出一张没人能处理的 P1 卡；`memberTools` 状态面仍留诊断行，设置写入的回执也仍列出这一行；作用域读得到且缺工具时照旧报 `not-in-session-scope`。
- #1504（#990 P4、P5）：
  - 分单记录：一次状态保留确实归档了行之后，父单和子单都已离开存量的分单记录会被清理；已释放的清理记录还要求它的触发也已不在存量里。没开 `stateKeepDays`，或者这次没有归档任何行（包括存量读出来是空的），都不清理。
  - 宿主里按会话或引用记的表在每轮巡检末尾和每小时的保留节拍里按上限裁剪，先淘汰最久没用的：
    - `modelResults` 1024 条，团队里的路由、成员、观察者不淘汰；
    - `servedPeerGrants` 1024 条，仍在对外提供的成员不淘汰；
    - `piPins` 1024 条，画布上的远端席位和手上还有工作的席位不淘汰；
    - `refusalCounts` 512 条。
  - 会话重置记录上限 512 条，最早重置的先淘汰，本轮候选（含刚重置的会话）不淘汰；一轮里没有候选时不裁剪；失败锁定不动。
- #1507（#1505）：`superagentStateKeepDays` 默认 2，在用节点都受影响。分单的子单在父单还留在状态文件里时一律保留，父单归档后的下一轮再归档；拆分失败、清理还没完成时，清理涉及的子单也保留。此前某个子单比最后一个子单早结束 2 天以上就会被归档，父单从此不汇总、不结束，请求方收不到正式回执。
- #1508（#1505 后续）：拆分失败、清理一直没完成时，清理涉及的子单只在父单还在状态文件里时保留，父单停掉并归档后的下一轮随之归档，不再一直留着。
- #1506（#1500）：`run_code` 的代码、`node -e`／`python -c` 的内联代码里，模板字符串写出的绝对路径和单双引号写法一样读出去重路径，24 小时内同一路径不再每次出卡；含 `${…}` 的路径照旧未解析。
  - 模板字符串里写的是一条带字面路径的命令时，比如 `` execSync(`ssh -i /srv/u/.ssh/deploy_key host uptime`) ``，和引号写法一样算未解析，只按无路径的 10 分钟间隔合并，不再按路径 24 小时去重。
  - 引号串或模板字符串里的命令，文件名紧挨 `;`、`|`、`)` 这类分隔符时，记为未解析，不再漏掉这个文件、并到别的文件的卡上。
  - shell 命令里的反引号是命令替换，仍按词读，判定不变。
- #1513（#1506 评审 N5）：`run_code` 程序里出现含 `${…}` 的模板串后，后面的模板串不再两两配错。程序在这之后用模板串原样写出的命令，被它派出的调用碰到时记在程序那张卡上，不再各自出卡；含 `${…}` 的模板串本身照旧不算字面串，它的调用单独判定。
- #1509（#1502）：空闲卸载的成员来活时唤醒被拒（比如内存超预算），团队健康报 `member-wake-refused`，写明原因，并说明失败 10 分钟后的下一次交接会再试。成员唤醒成功、在线、退网、归档，或 20 分钟内没有再失败时，这一行消失。
- #1521、#1527（#1512、#1524）：`wakeOverLimitPolicy` 为 `skip` 或 `defer` 时，空闲卸载的成员来活，唤醒却因宿主内存超出唤醒预算挂在唤醒队列里：团队健康报 `member-wake-held`，写明原因。唤醒开始或被拒，或成员被加载后，这一行消失。提示写明内存回落后唤醒守卫会再查一次，日志太大无法回放的仍会被拒。派单行为不变：执行器仍先把活给空闲的已加载成员，没有的话等这名成员。
- #1514（#1510 第 1、2 项）：拆分失败、清理一直没完成时，父单、子单和原请求都离开状态文件后，保留轮（包括重启后的启动轮）会把还在等的子单请求记为忽略，然后释放并删掉这条清理。此前它会一直留在 `split.json` 和状态文件里，挂着的子单请求也一直等着。迟到的重试把随父单离开的子单算作已停，照常答 `part`，回复写明那张单已经结束并离开团队状态。
- #1534（#1510 第 3 项）：拆分的各子单声明的交付在结果、收件方或成员上不一致时，团队健康出一行 `deliverable-conflict`，写明各自的 result → recipient（成员），保留在运行时还写明父单约何时归档（`superagentStateKeepDays`，默认 2 天）。先告诉观察者，观察者一小时没处理再交属主卡；路由席整合后这一行消失。此前只有状态视图里的 `deliverableConflicts` 列着它，父单结束满保留期后连同子单归档，没整合的冲突跟着离开，哪里都没报过。
- #1522（#1518）：属主经发送方卡接过一次请求后，路由席拆分这条请求：子单请求不再触发发送方卡。此前它在 `botNotListed` 忽略时进了发送方挡板，属主会收到一张关于宿主自己子单的卡，这张卡还占着发送方唯一的待定卡，同一发送方的下一条请求答 `busy`。
- #1516（#1515）：拆分失败后，清理忽略或判不了的子单请求不再给原 A2A 请求方发 `rejected` 或 `failed`。子单请求是宿主克隆出来的请求，请求的正式回执只有一条，就是父单结束时的结束回执。此前请求方先收到一条 `rejected`，之后结束回执就发不出去了。
- #1517（#1506 评审 S4、S5，#1513 评审 N1）：凭据审计从引号串、模板串里读路径时：
  - 路径里有空白或分隔符（`<`、`>`、`|`、`;`、`(`、`)`、`&`、反引号），又带 `..` 时，记为未解析，按无路径的 10 分钟间隔合并。此前 `..` 会把读两个不同文件的命令折成同一个 24 小时去重键。文件工具的目标路径、shell 单词里这样的单一路径，本版也记为未解析（#1520）。
  - 整段重扫时，`<`、`>`、`&`、反引号和 `|`、`;`、`(`、`)` 一样算分隔符：文件名紧挨 `&&`、`&` 或反引号时也记为未解析，不再漏掉这个文件。
- #1531（#1529 第 1 项）：宿主的工具服务没有任何 code mode 接口（没有 `setRoot`、`setExecutor`，也不是有 `presentAs` 的旧版）时，团队预设的 code mode 入口会打一条 warn，团队健康报 `member-code-mode-off`。此前它直接返回，不留痕迹：0.8.10-hotfix.7 在 DSH 0.3.0-rc.3 上就是这样让三台节点的团队席位静默退回原生工具的。那三台换装本版（或 v0.8.10）后即恢复 code mode。
- #1526（#1519 第 1、3 项）：属主在发送方卡上接下的请求能照常拆分了：拆出的子单请求沿父单继承这次接单，各子单都开成工单，不再出发送方卡。此前子单请求换了触发号，选「接这一单」时，闸门以 `botNotListed` 拒绝它，拆分先答 `split-cleanup`，最后请求只作为一张单执行；选「接这一单，并把发送方加进名单」时，子单以 `notExplicit` 被拒。只有拆分出的副本继承接单，同一发送方之后发来的消息，照旧各自等属主的卡。子单请求不能单独重新评估（`reevaluate` 回 `splitPart`），要重新评估原请求。
- #1535、#1544（#1526 评审）：子单请求被拒绝重新判断（`splitPart`）时，报错写明它是哪个请求的副本、属于哪张父单的拆分，以及它的工作在哪张单里：拆分成功时是子单自己的单，拆分没成时是父单，清理确认后单票执行；此前它叫人改为重新评估原请求，可原请求已经开过单，引擎会直接略过，CLI 却报已排队。门面给它单独的下一步，不再说「改正后重发」。
- #1536（#1519 第 2 项）：子单请求被拆分清理忽略之后又排进评估的（#1526 之前，有人重新评估它、或属主接下它的发送方卡时会这样），拆分重试时再记一次忽略，清理照常完成，请求作为一张单执行。此前评估被清理拦着、永远不结束，拆分怎么重试都答 `split-cleanup`；升级前已经卡住的宿主，升级后重试一次即可。
- #1539、#1547（#1519 第 2 项的另一半、升级一案的另一半）：拆分清理忽略子单请求时只决定它自己：子单请求和别的消息在同一个评估里时，评估缩到只剩子单请求，别的消息回到排队、等自己的评估。此前这样的清理一直挂着，第一次忽略时还会把别的消息一起忽略，它的发送方收到带这次拆分原因的 `rejected` 回执；同一请求线程上两次拆分的清理也会互相挂住。升级前发出的子单发送方卡，升级后的第一轮就撤回，同一发送方的下一条消息照常出自己的卡。清理放开后，子单请求又被旧宿主排回评估的，每一轮和每次重试拆单都会再忽略它；拆分记录要等它决定完才删，它所在的评估也就不会作为子单候选送到总工手上。
- #1541、#1545（#1540）：`wakeExcludeSessions` 里按 8 位短 ID 列的成员，唤醒守卫现在也认：`session-` 开头的会话按去掉前缀后的前 8 位对，没有这个前缀的（如裸 UUID）按开头 8 位对，导入的会话认 `import-<8 位>` 或这 8 位本身。此前守卫把 `session-b1111111…` 算成 `sessionb`，按短 ID 列进名单的成员照样被卸载、来活照样被唤醒，团队健康却当它已排除、不报未加载。两处现在用同一份读法。
- #1548（#1510 第 3 项另一半）：拆分整合后、结果已送达的交付，父单和子单被状态保留期归档后仍留在交付表里，`resolve` 找得到，重启后也一样。此前归档后整合的见证跟着父单离开，这一行就看不到了，账本里却还留着。账本新记一张表，记下宿主在父单还在时核过、看到已送达的整合。
- #1546（#1542）：同一张子单把同一份最终交付声明报很多次时，交付账本里只占一格。见证过的较新一份代替这张单之前留下的旧份，恢复时按最新一份结算；总工整合过、尚未投影的根，仍按整合列出的那几份保留。此前每报一次就多占一格，满 100 格后别的成员报 ready 也被拒，报错只说账本不可用。现在账本满了时，报错会写明有多少份声明在等父单完成或等总工整合，以及该请总工做什么。
- #1511（#1474）：同一会话按同一来源（凭据文件和 grep 挑出的键名）读出令牌、发往同一个去处，在宿主 `bash` 工具里反复调用时，并进第一次那张卡，不再每条不同的命令各出一张；卡开着、属主本人选了「知道了」或超时自动关的这段时间都算。只认一种写法：先 `NAME=$(…)` 读一个文件，再用 `curl` 把这个变量只放在请求头里发出，后面可接只读响应的过滤。认不出的写法，比如打印、写文件、别的工具、运行时拼出的命令，照旧各自出卡。
- #1557（#1510，#1548 评审跟进）：每轮状态保留在归档之前先核一次交付账本。A2A、远端成员、GitHub 的回复在回调里才记成已送达，保留轮赶在下一次巡检之前跑时，已送达的整合行在父单归档后照样留在交付表里。核对出错时写一条 warn，照常归档。
- #1553（#1552）：唤醒排除名单的短 ID 只按插件显示的那一种取，即 `session-` 之后的前 8 个字符。前 8 个字符里有分隔符的会话只能写完整 ID，`deadbeef` 不再排除 `dead-beef-session-…`。导入会话在团队标签和工作台里显示成 `import-<8 位十六进制>`，原来是 `import-0`，现在和路由句柄、排除名单的写法一致，派单和 `move-seat` 也认这个短号。README 写明短 ID 不分大小写，短 ID 不是 8 位十六进制的会话只能写完整 ID。

### 文档与测试

- #1498：记录 v0.8.10 已发布，README 徽章改为指向 GitHub Release。
- #1530（#1510，#1514 评审）：拆分清理的收尾补了「子单请求还在排队、没进评估」时的用例；设计文档 S2a 写明保留轮（每小时一次或启动时）会收掉没人再碰得到的清理，子单停不下来时停掉它即可。
- #1533（#1527 评审的后续）：README 写全 `member-wake-held` 这一行什么时候消失，并写明单靠日志就达到唤醒预算的成员不论哪种策略都会被卸载（唤醒预算低于 `wakeMaxLogMiB` 的 8 倍时会碰到）。英文横幅说清被拒的是唤醒、要先轮转日志；中文横幅和提醒卡由测试钉成同一句话。

### 已知限制

- 升级前已经被归档掉子单的分单父单不会自动恢复，仍停在未结。被归档的子单可以在 `<team>/archive/state-<日>.jsonl` 里读回（#1505）。

- `run_code` 程序里，`${…}` 中出现反引号（嵌套模板串，或那里的字符串、正则、注释里的反引号）时，后面的模板串仍会配错；`${…}` 里写的字符串不单独读出，它拼出的调用单独出卡。两者都是多出卡的方向（#1513）。
- `wakeOverLimitPolicy: 'defer'` 或 `wakeMaxLogMiB: 0` 时，日志估算回放大小（8 倍）单独就达到唤醒预算的成员也会被卸载，之后每次交接唤醒都以 `heap-expansion` 被拒。团队健康会报 `member-wake-refused`，轮转它的日志后能唤回（#1502 第 2 项）。`skip`、`defer` 策略下，这类成员的唤醒若又被挂起，挂起期间健康只报 `member-wake-held`；内存回落、守卫再查时才再报 `heap-expansion` 拒绝（#1524）。
- 路由席到保留期满还没整合的拆分冲突，仍随父单归档离开，冲突记录不进归档；在这之前团队健康一直报着它（#1510 第 3 项，#1534）。拆分清理时子单停不下来、它的请求又已离开时，这条清理会一直留着；手动停掉那个子单，下一次归档就会收掉（#1514 评审）。
- 卸载期间到达的路由找不到这名成员。助理的 `session prompt` 对已卸载成员回「未加载」，同伴消息被拒，都不会唤醒它（#1488 已知限制）。
- `a2a-net serve` 缺运行时包时打印的安装行是 `npm i @nelsonlongxiang/dsh-open-a2a-net@0.8.11 …`，npm 上没有这个版本：把第一个包换成 Release 的 tgz 路径，其余照抄。


### 本版全部 PR（新到旧，共 37 个）

- fix(wake-guard): one short session ID everywhere, as id8 shows it (#1552) [#1553](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1553)
- fix(superagent): retention checks the delivery ledger once more before it archives (#1510) [#1557](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1557)
- fix(superagent): one credential card per source and place (#1474) [#1511](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1511)
- fix(superagent): a part's repeated declaration holds one ledger slot, and a full ledger says so (#1542) [#1546](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1546)
- fix(superagent): key old tools' host row apart from the no-API row, and ship the note the seat texts cite (#1529) [#1551](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1551)
- fix(superagent): an integrated deliverable keeps its row once its split is archived (#1510) [#1548](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1548)
- fix(superagent): decide a released split cleanup's part request queued again (review of #1539) [#1547](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1547)
- fix(superagent): a part's refusal names the part's own ticket, and the face test sees splitPart (#1519) [#1544](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1544)
- fix(wake-guard): pin an import's short id without session-, and drop a candidate that never matches (#1540) [#1545](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1545)
- fix(superagent): one host row for old tools' seats, and lead with the upgrade (#1529) [#1538](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1538)
- fix(superagent): say on team health when a split's deliverables wait for the router (#1510) [#1534](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1534)
- fix(wake-guard): answer wakeExcludeSessions short ids as the team health does (#1540) [#1541](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1541)
- fix(superagent): a split ignores each part request alone, and takes back part sender cards (#1519) [#1539](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1539)
- docs(superagent): say when a held wake's row goes; pin the held-wake texts (#1524) [#1533](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1533)
- fix(superagent): say where a split part's work is when it cannot be judged again (#1519) [#1535](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1535)
- fix(superagent): a split's retry takes back a part request queued again after its ignore (#1519) [#1536](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1536)
- feat(superagent): show a seat whose latest request had native tools (#1529) [#1532](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1532)
- fix(superagent): a split's parts inherit the owner's take of the request (#1519) [#1526](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1526)
- fix(superagent): say when the host's tools offer no code-mode API (#1529) [#1531](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1531)
- test(superagent): settle a held cleanup whose part request is still queued (#1510) [#1530](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1530)
- fix: say what happens to a held wake once memory falls (#1524) [#1527](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1527)
- fix(superagent): a split's part request raises no sender card (#1518) [#1522](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1522)
- fix(superagent): settle a failed split's leftovers once nothing reaches them (#1510) [#1514](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1514)
- fix: say in team health when an unloaded member's wake is held in the queue (#1512) [#1521](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1521)
- fix(superagent): harden reading paths out of quoted and template spans (reviews of #1506, #1513) [#1517](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1517)
- fix(superagent): tell a requester nothing about a failed split's part request (#1515) [#1516](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1516)
- fix(superagent): pair a program's template literals after one with ${…} [#1513](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1513)
- fix: say in team health when an unloaded member's wake was refused (#1502) [#1509](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1509)
- fix(superagent): read a template literal's path in program text like a quoted one's (#1500) [#1506](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1506)
- fix(superagent): let a split's parts go once nothing can reach them (#1505 follow-up) [#1508](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1508)
- fix(superagent): keep what a split still needs out of state retention (#1505) [#1507](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1507)
- fix(superagent): bound split records and per-session host maps (#990 P4, P5) [#1504](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1504)
- fix(superagent): a call a run_code program dispatches counts once with the program (#1474) [#1497](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1497)
- fix(superagent): an unreadable session tool scope raises no extraTools health problem (#1499) [#1503](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1503)
- fix(superagent): unload idle members and account for swap/heap pressure (#990) [#1488](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1488)
- docs(release): record v0.8.10 as published; README badge points at the GitHub Release [#1498](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1498)
- fix(superagent): judge a write or an edit by its target alone (#1474) [#1496](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1496)

## 0.8.10（正式版，已发布为 GitHub Release）

- 状态（2026-12-19 按标签与 GitHub Release 读回核正）：标签 `v0.8.10` 指向发版 PR #1495 的合并提交 `29607b0118cac03a5c4d16227268aac305a4231b`。[GitHub Release](https://github.com/NelsonLongxiang/dsh-open-a2a-net/releases/tag/v0.8.10) 发布于 `2026-12-19T20:27:40Z`；附件 `nelsonlongxiang-dsh-open-a2a-net-0.8.10.tgz` 3,318,477 字节，SHA-256 `9c85e64a9249dd15d44bb0d53ad0b23f44fe2093e93782de6688e1fa3d8c6010`（与 GitHub 记录的附件 `digest` 一致），SHA-1 `01b41293ffdeb22bbe49bcce2b4296b550d09d5c`。包内 667 个文件；在新目录离线安装该附件后 `a2a-net --version` 输出 `0.8.10`。npm 未发布：`latest` 仍是 0.8.9，`preview` 仍是 0.8.10-hotfix.8。
- 以下四条写于发版候选时，保留原文；「升级注意」及以下各节是本版的发布说明。
- 发布方式：属主 2026-12-19 定，本仓发版只做 GitHub Release（附注标签、说明、`npm pack` 的 tgz 附件），不发 npm；[发布闸门](release-gate.md) 中的 npm 发布流程留作历史。npm 的 `latest` 仍是 0.8.9，`preview` 仍是 0.8.10-hotfix.8。
- 截点与发布：发版 PR 以分支名 `next/0.8` 为基线；合入后以合并提交打附注标签 `v0.8.10`，在该提交的干净检出上 `npm pack`，tgz 作为 Release 附件；Release 发成正式版并标为 Latest（不加 `--prerelease`），README 里的 `releases/latest` 链接才指得到它，发布后用 `gh api repos/NelsonLongxiang/dsh-open-a2a-net/releases/latest --jq .tag_name` 读回应为 `v0.8.10`。发布后单独提交「记录已发布」，写明标签指向的提交、Release 地址、tgz 字节数、SHA-256 与 SHA-1。
- 范围：相对 `v0.8.9`（`1fa1ed41`）之后合入 `next/0.8` 的 240 个 PR，用 `git log --first-parent v0.8.9..<截点>` 逐个核对；另有一个直接提交 `ac6bdbdf`（记录 0.8.9 已发布）。0.8.10-hotfix.7 的发布源 `db968824` 在本版之内。
- 本次发布不含各节点的装版；装版前宿主一侧要准备的事项见 #1455 的「两版宿主的共同前置」一节。

### 升级注意

- **从 GitHub Release 安装，npm 上没有本版**：本版只发 GitHub Release，npm 的 `latest` 仍是 0.8.9，按包名安装拿到的是旧版；npm 上 0.8.9（`latest`）与 0.8.10-hotfix.8（`preview`）的 CLI 都不会签名，本版宿主拒绝它们的信箱读取与撤销（见下文 #1421）。从 [Release 页](https://github.com/NelsonLongxiang/dsh-open-a2a-net/releases/tag/v0.8.10) 下载附件 `nelsonlongxiang-dsh-open-a2a-net-0.8.10.tgz`，插件用 `dsh plugin --profile web add <tgz 路径>`，CLI 用 `npm i -g <tgz 路径>`；宿主与以它为 home 的 CLI（包括别的机器上的）都换成这个包。
- **冷唤醒保护默认启用（#990）**。0.8.9 的唤醒不设上限；本版新增唤醒守卫（#1407），未配置时默认启用：`wakeMaxConcurrent` 为 `1`，`wakeMaxLogMiB` 为 `50` MiB，并采用 `wakeOverLimitPolicy: queue`。超过日志上限的席位在后台排队，路由唤醒会直接拒绝并给出恢复步骤。未配置的 `wakeMemoryBudgetMiB` 取主机物理内存的 40% 与 V8 `heap_size_limit` 的 75% 中较小的一个（向下取整到 MiB，最低 1 MiB；#1471）。宿主进程 RSS 达到该上限时暂停发起新的唤醒。三个键写 `0` 都表示不设上限。
  - 显式值（包括 `0`）仍优先。只配置了一部分键的节点会采用其余键的新默认值。例如，仅配置 `wakeMaxLogMiB` 的节点仍保留自己的日志上限，但会采用并发 `1` 和上面的默认内存上限。显式设置 `wakeMaxLogMiB` 且未写 `wakeOverLimitPolicy` 时，仍按 `skip` 处理。
  - 如需像 0.8.9 那样不设上限，在插件配置中一次性设置以下三项并重新加载配置。

    ```yaml
    wakeMaxLogMiB: 0
    wakeMaxConcurrent: 0
    wakeMemoryBudgetMiB: 0
    ```

- **删除空的 `./invariant` 伴生导出（#1451）**：默认 `cordis.patch.yml` 从未挂载该空注册插件；若有自定义组合显式挂载了 `@nelsonlongxiang/dsh-open-a2a-net/invariant`，升级前请移除该挂载项，否则会报导出不存在。客户端入口类型改为窄化的本地结构，兼容 DSH `0.2.2-rc.5` 与 `0.3.0-rc.3`，不改 PTC 协议。

- **作废记录区分浏览器与代理令牌，降级会丢后者（#1210，#1212）**：`tasks.json` 里回执容量的作废记录现在如实写 `by: 'owner-browser'` 或 `by: 'owner-delegate'`（带 `delegateId`）。降级到不含本改动的旧版本后，旧版本在下次写 `tasks.json` 时会丢掉 `by: 'owner-delegate'` 的记录；属主代理审计文件不受影响。此前的记录不回填，不论当时走哪条路都写着 `owner-browser`。
- **名册队整套删除（#282）**：0.8.1-preview.27 起名册不能再新增，已有名册当时说明「本版仍然认」。现在 `a2a/teams.json` 与配置键 `teamJoinAllowlist` 不再参与任何判定。
  - **谁会受影响**：只靠共享名册互通、又没有同在一个画布团队的会话；以及只有名册队、没有画布席位的会话，它们向对端开放的 superagent 团队发请求也被拒（#1245）。
  - **会看到什么**：入站按「同队准入」拒收，`error` 里写明 `declares no team membership` 或 `shares no team with target`，`next` 指向画布团队；出站以 `team-scoped routing is on …` 拒绝。宿主启动时，只要还带着非空的 `a2a/teams.json` 或 `teamJoinAllowlist`，日志各记一条警告并给出下一步。旧配置照常加载，不报错。
  - **怎样改用画布团队**：属主在工作台 `/__dsh_a2a_nexus/` 选中这些会话卡片「建队」，或请组队顾问出蓝图。跨主机的成员按完整句柄加进画布团队。改好后删掉 `teams.json` 和 `teamJoinAllowlist` 这一行。
  - **升级前**：先把名册里的关系建成画布团队再升级，可以不中断；靠名册准入的在途任务先结清。
- **删掉的接口与字段（#282）**：
  - 路由 `/__dsh_a2a/roster-op`。
  - `/__dsh_a2a/owner-settings` 不再回也不再收 `teamJoinAllowlist`；只带这一个键的写入按「没有认得的键」拒绝。
  - `/__dsh_a2a/state`：会话行与目录行的 `teams`、`registry.teams`。
  - 名片不再发布 `teamMemberships`，收到对端发布的也忽略。能力位 `roster` 保留，对端仍按原义读它。
  - `a2a_whoami`：`teams.roster` 与 `allowlist`；`a2a_teams` 行的 `teams`。
  - 看板上的名册框与主人设置里的入网白名单编辑。
  - 包根导出的类型去掉 `A2aTeamMembership` 与 `A2aPeerCard.teamMemberships`。
- **保留的**：以 `roster:` 开头的画布队名仍不可用（旧布局按它存框）；历史记录里的准入规则名 `roster-shared` 照常读取，但不再产生。
- **团队范围只剩 `teamScope` 一个键（#1319、#1324、#1325、#1345）**：`teamScope`（默认 `true`）同时管路由与信息两半；配置里残留的 `teamScopeRouting`、`teamScopeInfo` 在启动时记一条警告后被忽略。把其中任一个写成 `false`、又没写 `teamScope` 的宿主会收紧为 `teamScope=true`；要保持开放范围，升级前改写成 `teamScope: false`，它同时放开路由与信息两半（#1319）。线上也只用 `teamScope`：`/__dsh_a2a/owner-settings` 的读回去掉 `teamScopeInfo`，只带它的写入按 `no-recognized-keys` 拒绝，`a2a_whoami` 去掉 `teamScopeRouting` 字段，看板面板只读 `teamScope`（#1324、#1325）。0.8.10-hotfix.7 一节已记 #1319，这里补给从 0.8.9 升级的节点。
- **团队状态默认按天归档（#1309、#1402）**：新键 `superagentStateKeepDays` 默认 `2`。宿主启动时和之后每小时，把结束超过 2 天的工单、触发、决策与外发行先追加到 `<team>/archive/state-<日>.jsonl`，写盘成功后再从团队 `state.json` 移出；开放、未送达、运行中、待发的行无论多旧都留在原处，无人引用的空闲一次性线程按同一保留期归档（#1402）。要保留全部历史，设 `superagentStateKeepDays: 0`；归档文件目前只增不删（#1309）。这一条取代 0.8.9「已知限制」里 #1136「没有自动触发」的说法。
- **唤醒准入另核 V8 堆（#1471）**：`heapUsed` 达到 `min(wakeMemoryBudgetMiB, heap_size_limit 的 85%)` 时暂停发起唤醒（`heap-budget`）；加上该席磁盘日志的估算展开量（日志大小 × 8）会越过这一上限时，拒绝这一席（`heap-expansion`，排队策略下也直接拒绝）。`wakeGuard` 多出 `heapUsedMiB`、`heapSizeLimitMiB`。显式 `wakeMemoryBudgetMiB: 0` 同时关闭 RSS 与堆两项检查。
- **CLI 信箱读取与撤销要句柄签名（#1421）**：`/__dsh_a2a/cli-deposit` 的 `inbox`、`revoke` 现在核验句柄的 Ed25519 签名（`ts`、`sig`，时间窗 5 分钟），新版 CLI 自动签名。旧版 CLI 的 `inbox` 按 `cli-signature-required` 拒绝并提示升级；旧版 CLI 的 `revoke` 同样被拒，但只打印 `[revoke] nothing to revoke` 并以 0 退出，户口仍在线，撤销须用新版 CLI。签名不符或时钟偏差超过 5 分钟按 `cli-signature-invalid` 拒绝。换 CLI 密钥要先用旧密钥 `a2a-net revoke`，再 `init --force`：顺序反了，`revoke` 回 `cli-signature-invalid`、`publish` 回 held by another key，只能找回旧密钥，或改用新的 `--uuid`。`revoke` 成功后，该句柄留存的信箱一并删除（#1433）。升级宿主时，把以它为 home 的 CLI（包括其他机器上的）一并升级。
- **CLI 跨 home 重发守卫（#1464）**：CLI 每次直投前把任务来源记进 `$A2A_CLI_HOME/task-origins.jsonl`（256 KiB 轮转）。带 `--task` 的发送与 `receipt` 在发包前核对：同一任务号曾由别的 home 或句柄发过时按 `cross-home-task-resend` 拒绝，来源日志读不出时也按它拒发并带 `reason: 'task-origin-journal-unreadable'`。来源日志写不进时，所有直投（`route`、`receipt`、`file send`、`tell-host`）都按 `task-origin-journal-unwritable` 拒发（0.8.9 只警告），所以 `A2A_CLI_HOME` 须可写。守卫扫描 `A2A_CLI_HOME` 与 `A2A_CLI_STANDBY_HOMES`；有备用户口的节点把备用目录写进 `A2A_CLI_STANDBY_HOMES`，`a2a-net whoami --standby` 会给出这句提示。
- **HTTP `stop` 必带 `teamId` 与 `reason`（#1346、#1332）**：`POST /__dsh_a2a/superagent` 的 `stop` 现在要求 `teamId`（空字符串选主团队，省略回 `team-required`）和非空 `reason`（缺省回 `code: 'reason'`），并接受本队内至少 8 字符的唯一前缀（多张命中回 `ambiguous-ticket`）。`retry` 不带 `teamId`、单在别的队时回 `team-required` 并给出该用的 `teamId`（原来回 `Unknown ticket`）；`stop` 不带 `teamId` 一律回不带提示的 `team-required`；带错 `teamId` 时两者仍回 `Unknown ticket`（`internal-error`）。CLI `user ticket stop` 与看板一直带这两项，自写的 HTTP 调用需要补上。
- **DSH `0.3.0-rc.3` 需用本版（#1452、#1475）**：rc.3 对没声明策略的路由默认 `required`；本版给全部 A2A 路由声明 `anonymous`，准入交回各路由自己的检查（#1452）。`a2a-net-ptc` 预设按宿主 API 选组件：rc.5 用 `setExecutor`/`@deepseek-ai/dsh-tool-executor-ptc`，rc.3 用 `setRoot`/`@deepseek-ai/dsh-tool-registry-ptc`；旧 `dsh-agent-tool-presentation` 的 `mode: ptc` 行不可直接复制到新宿主（#1475）。新增可选键 `rejectProxiedLoopbackControl`（默认 `false`），升级时保持不设；要开启时按 #1452 的 Rollout 逐节点做：先给节点配 `apiKey`、给 CLI 调用方配 `A2A_KEY`，经代理核过 publish 与 inbox 后再设 `true` 并重载配置。
- **默认多出几类健康提醒（#1444、#1368、#1443、#1448）**：新键 `sessionLogWarnMiB`（默认 `50`）、`sessionLogTotalWarnMiB`（默认 `100`）对单席日志与已加载会话日志合计报 `session-log-oversized`、`session-log-total-oversized`，设 `0` 关闭；日志超过 `wakeMaxLogMiB` 的未加载团队席位改报 `session-log-oversized`，卡上建议先原地轮换日志或新建交接会话，取代原来提示「打开这个会话即可」的 `member-not-loaded`/`router-not-loaded`（#1444）。superagent 宿主在 `originClaimUnboundWindow` 窗口内有未绑定签名命中时报 `origin-claim-unbound-window-hit` 并出提醒卡（#1368）。另有两项只读检测：全局 `@deepseek-ai/dsh` 包与运行中宿主版本不一致时报 `host-package-version-mismatch` 并附钉版回装命令（#1443），父宿主已退出的 `dsh-subprocess-*` scope 报 `orphan-subprocess-scopes`（#1448）。升级后按卡上的下一步处理。
- **观察者读队友的缺省视图改为摘要（#1300、#1323）**：`a2a_ticket_read { kind: 'context' }` 不写 `view` 时返回一屏宿主事实摘要（`view: 'summary'`，不含会话正文，至多 24 KiB）；要读轮次显式写 `view: 'turns'`（#1300）。读 restricted 席位回 `code: 'restricted'`，只给席位、角色、回合数与最近活动时间（#1323）。依赖缺省视图的观察者提示词需相应改写。
- **本机成员的工作区里新建工单目录（#1430）**：宿主在派单卡发出前为每张新工单建 `<工作区>/a2a-tickets/<yyyy-mm>/<工单号>/` 和 `ticket.json`，派单卡给出这个路径，prepare 命令多一个环境变量 `SUPERAGENT_TICKET_DIR`；读别的工单目录回 `source-ticket-mismatch`。此项默认开、没有开关；远端成员与 Windows 上的成员在卡上拿到相对路径，由成员自建。后续的退役与清理默认只报告（#1431、#1437）。
- **同宿主成员回执交总工，画布回执守在链上（#1390、#1344、#1371）**：同宿主 superagent 成员用 `a2a_route` 回给原派单会话的回执改交总工，返回 `receipt: 'router-note'`、`settled: false`，原任务保持欠账，由授权通道结清（#1390）。总工的画布回执在入站账本行彻底缺失时以退出码 4、`receipt-return-record-missing` 失败，原来会回退成 `a2a-net receipt` 的越链回执（#1344）；归档淘汰之外另保留最多 512 条、7 天的回程事实（#1371）。
- **超过 64 MiB 的会话日志改读尾窗（#1370、#1379）**：plain 与 zstd 大日志改为返回尾窗页（`tailOnly: true`，4 MiB，最多扩到 16 MiB），取代整份回 `too-large`；翻页越出窗口回新码 `window-exceeded`，`GET /__dsh_a2a/user/session` 对它回 HTTP `416` 并带 `next`；超过 256 MiB 的 zstd 日志仍整份拒读（#1379）。按 `too-large` 判断的脚本需要认新码。
- **`a2a` 与 `run_code` 不可申请，过时工具卡批准时重核（#1393）**：`a2a_tool_request` 申请根工具 `a2a` 或 `run_code` 时回 `not-grantable`；批准 `tool` 决策卡时重新核验能否授予，升级前挂着、事后才批的卡若已不可授予回 `granted: false`。凭据审计汇总卡选「禁用」回 `ambiguous-target`。这几项默认生效，与 `superagentProgressiveDisclosure` 无关。
- **代理凭证的署名记为 `delegate`（#1249、#1250、#1253）**：经属主代理凭证的作答、决卡、撤卡与附注，`decided.by`、`withdrawn.by` 出现新值 `delegate` 并附代理名，附注作者记 `delegate`、回执多出 `author`；终端里的 `a2a-net user answer`、`user decide` 总带代理凭证，也记作代理。停等单上的代理附注回执不带 `triggerId`（#1249）。团队设置 `approvers` 里的会话决外发卡时同样记 `decided.by: 'delegate'`，带它自己的显示名（#1253）。读这些字段的消费方需认新值。
- **归档会话明确拒收（#1293）**：路由到已归档会话（会话队名或画布队名）时直接回复会话已归档、请从归档恢复后重发，请求停在本节点；团队派卡与队内消息也跳过它。解除归档后，运行中的会话在下一次投递或读状态时回到网络；因归档暂停的画布成员资格由属主在看板恢复。
- **凭据「未决卡已满」汇总卡只由浏览器属主决（#1286、#1287）**：一个会话的未决凭据卡到 10 张后，之后的访问记到同一张 P0 汇总卡（`credential-full:<session>`）；这张卡只认浏览器属主：代理凭证去决按 HTTP 401/403、`code: 'owner-proof'` 拒绝（`a2a-net user decide` 遇 401 只打印钥匙提示：用已存的代理凭证时是 `it is keyed: set $A2A_KEY (or pass --key)`，设了 `A2A_KEY` 或 `--key` 时是 `the key was refused`；两者都不表示凭证失效），它也不随超时自动关闭。习惯用代理批量回「知道了」的运维需在浏览器里处理这张卡。
- **发送侧在签名前核对自家名片（#1217）**：net-doctor 链接检查会重新读自家名片地址；那里是另一个节点（公钥不同）时，本机经 OriginClaim 签名的对端请求在签名前就报名片地址冲突，原来是发出去收 401。修正地址后再跑一次链接检查即可清除判定，判定最多保持约 `cardTtlMs` 的四分之一（默认约 12 小时）。0.8.10-hotfix.7 一节已记此条。
- **名册删除后的 peer-org 准入（#1245）**：同区 peer-org 准入在不指向某个会话时，只认本机画布队名、本区名和已入网句柄；原来可借本机别的会话的名册声明放行本机没有的队名。
- **市场拒收过的决策卡会补推（#1280）**：市场以 401、403、429 拒收的决策卡，宿主每 10 分钟按卡当时的状态、带新修订号重发，直到市场收下或宿主不再持有该卡；拒收记录落盘，所以升级前已经记下的 401 卡，升级后会自动补推。
- **CLI `--json` 的失败输出变了（#1381、#1386、#1237）**：`a2a-net doctor --json` 失败时把宿主的 JSON 打到 stdout（原来是 stderr 的一行文字），仍退出 1；`a2a-net superagent request|reevaluate|state --json` 遇 HTTP 401/403/404 也改为把宿主的 JSON 打到 stdout（原来是 stderr 的一行文字；其他失败原来就打 JSON）；`superagent state --json` 在 `ok:false`、或 HTTP ≥ 400 且没有 `tickets` 时退出 1（原来只有 401/403/404 退出 1）。`a2a-net user builder inventory|list|plan` 每个节点的失败行改带宿主的拒绝码，如 `malformed-body`（原来是 `http-400`，#1237）；`user window` 的行仍是 `http-NNN`。按旧输出解析的脚本需要改。
- **默认生效、升级后会碰到的其他变化**：健康自检给没有持票席的运行中工单出 P0 卡（`结掉`/`保留`，#1353）。对外的 `POST /a2a/pair/propose` 默认挂载、没有开关，按来源地址限速（每个来源每分钟 5 次，合计每分钟 30 次），放在反向代理后时所有调用方共用一个额度（#1347）。凭据审计覆盖的读取更多（#1305、#1310–#1312、#1316），超过 16,000 字符的调用一律出卡（#1284），所以更快攒到 10 张、转成「未决卡已满」汇总卡。`ready` 可能被 `confirm-ticket` 拒绝（#1282、#1285）。新增 `<dsh-home>/a2a/tool-call-counts.json`（#1378）与 `owner-refusals-audit.jsonl`（#1235）。工单目录巡检默认只报告，启动 10 分钟后跑、之后每小时一次，会读 cron 与 systemd 单元，并在已结工单的工作树里跑 git；`superagentTicketDirRetire: off` 可关（#1431、#1437）。
- **缺 `HOME` 的节点上 ygl 工作区换了位置（#1251）**：`HOME` 与 `USERPROFILE` 都没设的节点，成员原来用相对路径 `./undefined/.ygl-trees-superagent`；升级后改用 `os.homedir()` 下的 `.ygl-trees-superagent`。旧目录里的笔记留在原处，需要时手动移过去。
- **降级前先备份（#1413、#1374、#1376、#1269、#1439）**：已入网会话超过 64 个的宿主，降级前先备份 `<dsh-home>/a2a/joined.json` 与 `canvas.json`：0.8.9 只读前 64 条，启动时把其余冷席从画布团队里永久删掉（本版把上限提到 512，#1413）。0.8.9 载入时还会丢掉 `tasks.json` 行上的交接链 `delegations`（#1374、#1376），以及 `unbind-blocked`、`stale-assignment` 两类执行记录（来自 #1269、#1439 的摘绑定与结束派单）。
- **降级与混版（#1246、#1256、#1227）**：交付台账的「不评」件（`disposition: 'skip'`）在不含它的旧版里显示为未评分；回滚期间在旧版里打了分、再升级回来时按后来的评分读取（#1256）。builder 委托的新范围 `builder.review`、`builder.withdraw` 在旧节点配对时被拒，带这两项的委托降级后按未知委托处理（#1227）。

### 能力与行为变化

- **冷唤醒保护与内存（#990）**：#1407 唤醒守卫（`wakeExcludeSessions`、`wakeMaxLogMiB` 与 `wakeOverLimitPolicy`、`wakeMaxConcurrent`、`wakeMemoryBudgetMiB`），开机预热、对账与按需路由共用一个协调器，前台路由优先，`/__dsh_a2a/state` 新增 `wakeGuard`；#1453 把安全上限设为默认，#1471 加 V8 堆检查（均见「升级注意」）；#1414 让 `wakeExcludeSessions` 里的冷席位不再报未加载，「先忽略 24 小时」写入 `health-holds.json`、重启后仍有效。有界缓存与零拷贝（默认生效，对外行为不变）：#1339 转录缓存合计 16 MiB，#1362 凭据审计去重集合，#1364 `a2a_report` 去重表，#1402 执行器缓存与死线程，#1412 大会话的回合末与观察者读只投影尾部，#1433 七处常驻结构（`revoke` 成功后删除该句柄留存的信箱，见「升级注意」），#1440 去掉残余的 `snapshotEvents()` 整段拷贝，#1480 工单目录账本的归档缓存只留最新 30 个日文件。成员会话原地重置：#1387 只读候选评估，#1389 执行（每 5 分钟最多重置 1 个空闲成员会话，重置后用 `goals/create` 重建目标并读回）；**默认关**，需同时开启 `superagentMemberSessionResetEnabled` 与 `superagentMemberSessionResetExecute`，并装 `@local/dsh-session-inplace-reset >= 0.13.8`。
- **团队状态体量（#1308）**：#1309 接上已有修剪器（`superagentStateKeepDays`，见「升级注意」）；#1342 启动时按 64 KiB 分块流式解析 `state.json`，60 MiB 样本的瞬时堆从 98 MiB 降到 53 MiB。
- **健康检查（#990、#1442、#1447）**：#1444 会话日志体积告警接入提醒卡、`TeamHealthBanner`、`a2a-net user node status`（`logs=… rss=…` 与 `[session-logs]` 行）和 `/__dsh_a2a/state` 的 `sessionLogs`；#1443 宿主包版本漂移检测，`user node status` 显示 `host <ver>`、漂移时打印 `[host-drift]`，`/__dsh_a2a/node-ops` 与 `/__dsh_a2a/state` 带 `hostPackage`；#1448 孤儿 scope 检测（`/__dsh_a2a/state` 的 `orphanSubprocess`）。告警码见「升级注意」，后两项只报告。
- **统一拒绝码与「下一步」（#282 S1/S2）**：HTTP 面补齐剩余各处，拒绝都带 `code` 与一个具体的 `next`，状态码与 `error` 文本照旧：#1208（`receipt-capacity/void`、`net-doctor`、`/a2a/link-check` 的 429）、#1211（`join`、`leave`、`canvas-layout`）、#1215（`fleet-canvas-op` 与 `cli-deposit` 发布）、#1233 与 #1234（`/__dsh_a2a/canvas` 自身与下层带回的拒绝）、#1237（控制面共用门，新码 `unauthorized`、`untrusted-origin`、`malformed-body`、`internal-error`）、#1239（`/a2a/canvas-changed`）、#1240（`owner-settings`）、#1380（内联控制路由 `/__dsh_a2a/dispatch`、`/__dsh_a2a/tasks/cancel` 与 `gateAgentLessCalls=refuse`）；#1216 在同名画布有两个属主时指向属主限定 id；#1209 让作废面的 405 文案写明真正受理的身份。CLI：#1381 在文本模式另起一行打印宿主给的 `[<verb>] next:`（走 stderr；`--json` 的变化见「升级注意」），#1456 让 `file send` 暂存被拒时先显示宿主的原因与 `next`；模型工具与 CLI 自身的拒绝由 #1469（按频次前 10 处）和 #1470（其余全部）补上 `next`，模型工具的渲染多一行 `Next:`。
- **名册退役与 teamScope 收口（#282 T1–T5）**：#1245 整套删除名册队（见「升级注意」），看板节点清单的远端视图改为一份只读列表；#1319、#1324、#1325 让 `teamScope` 成为配置、线上与面板唯一的名字（见「升级注意」）；#1345 让 `owner-settings` 的 `no-recognized-keys` 拒绝列出真正受理的 `teamScope`、`announce`、`seatNames`、`network.peers`；#1445 把宿主内部两半状态合成一个 `ownerTeamScope`；#1449 统一运维与设计文档的写法。
- **转发、账本与跨主机 CLI 直投（#57）**：发起侧 #1460 `a2a-net route --check <team>`（只读，就绪退出 0、缺前置退出 1）与宿主的 `forward-check` 动作，#1419 目标以 `remote-ref-cli` 拒收时在本地给出 `next`，#1406 可选的作用域提示 `forwardDirectScopeHint`（默认 `false`）；目标侧 #1467 `a2a-net doctor --peer` 新增 `cliChecks`（目标是否接收本机 CLI 句柄、home pin 是否一致）；主备户口 #1464 `a2a-net whoami --standby` 与跨 home 重发守卫（见「升级注意」）；对账 #1409 `a2a-net inbox --task`、#1417 `a2a-net tasks --task`、#1411 状态面 `forward.dispatched`（本机替 CLI 入账的转发数，终身计）；#1423 目标宿主定位按规范化 URL 匹配并去重，#1426 可钉 home 候选只收在线的 `http(s)` 地址，唯一在线的 home 能自动钉上；#1493 `a2a-net receipt-read <task_id> <context_id> <from>` 按任务、会话与发送方只读地取自己发出任务的回执（宿主 `/__dsh_a2a/cli-receipt-read`，句柄签名；结果回执优先，不动收件游标），账本未接受的回执行不会引发拒绝，也不会顶替别的发送方的回执，返回的行带 `settlement`，先看它再用；#1494 让 `settlementAuth: off` 的宿主不再据别的发送方或会话的行拒绝（读错时回 `receipt: null`），迟到的提问回执不盖住结果，被拒时按 `a2a-net inbox --task <task_id> --json` 找账本接受的那一行再问（#1492）。
- **任务委托与回执（#125）**：#1374 `a2a_route` 新增可选 `handoff_task_id`，把自己持有的待结画布任务显式交给同宿主、同画布的另一成员（最多 4 跳、不成环，链尾按 `delegated-member` 结清）；#1376 扩展到跨主机（对端名片需声明 `capabilities.taskHandoff: true`，被拒或对端是旧版时发起端回滚交接）；#1390、#1344、#1371 收紧回执路径（见「升级注意」）；#1220 `a2a-net tasks --readiness` 只读判断本宿主切 `enforce` 的就绪度。
- **OriginClaim 关窗计量（#64）**：#1198 入站按 `bound`、`unbound`、无信封三种形式计数（`/__dsh_a2a/state` 的 `originClaimSources`，或 `a2a-net user state --team ID --only originClaim`），并列出产生不了可验信封的主机；#1368 `originClaimUnboundWindow` 命中读数与健康提醒；#1435 让 `a2a-net user window` 按来源、近期绑定缺失与当日桶判 `UNKNOWN`/`DRAINING`；#1223 外部节点示例改签受众绑定信封；#1491 CLI 查 `/a2a/query` 结果时也带受众绑定的签名信封（`Sig3`），与直投同形。两个窗口的默认值保持原样（#1368、#1435）。
- **网络医生与跨主机配对（#838）**：#1218、#1219 一次性邀请码、待处理提议、`paired-peers.json` 记录与配对限速（纯模块）；#1347 接成默认挂载的配对面：控制面 `GET`/`POST /__dsh_a2a/pair` 只认已登录的浏览器属主，对外 `POST /a2a/pair/propose` 按来源限速、除 429 外一律回 404，两台可互达的主机零重启双边建联；#1356、#1358 接收方在 `accept` 时准入成对蓝图写明的远端成员或对端 CLI 请求方（需开启 `pairReceiverAutoAdmit`，默认 `false`）；#1365 `revoke`/`unpair` 可选 `rollbackNetwork: true` 热回滚本次配对写入的网络配置，`accept` 可选 `verifyLink: true`；#1383、#1391 工作台「主机」页签的「主机配对」面板，有待确认提议时徽章显示「待确认 N」。网络医生：#1385、#1386 在 `GET /__dsh_a2a/net-doctor`、`superagent_net_doctor` 与 `a2a-net doctor` 显示 `pairedHosts` 与 `verifiedUnadmitted`，#1388 为后者附只读的 `admissionSuggestion`。钉公钥与单跳中继拆到 #1477，本版只有设计文档（见「文档与测试」）。
- **渐进披露分派器（#909）**：#1221 把它接到配置 `superagentProgressiveDisclosure`（**默认 `false`**）之后：开启时在旧工具之后注册单入口根工具 `a2a`，被替代的旧工具说明换成一行别名；#1348、#1349、#1354、#1355、#1357、#1359、#1360、#1361 逐组登记，`A2A_TOOL_MANIFEST` 的 48 项全部登记；#1393（B2 授予守卫与凭据卡绑定）、#1394（B1 持久 `ActionJournal`）、#1395（派单卡与输入卡的指令行随会话是否持有 `a2a` 改写）、#1436（按动作 schema 校验参数，不合格回 `invalid-params`）补齐生产守卫；#1257 在真实接线上验收，并让 `a2a_whoami` 保留完整说明。默认生效的是 #1393 的授予守卫（见「升级注意」）与 #1378 的工具调用计数（`<home>/a2a/tool-call-counts.json`，14 个 UTC 日桶，`/__dsh_a2a/state` 的 `toolCallCounts`）。
- **观察者读队友（#931 R1、#1259）**：#1258 把 `context` 读取接到真实宿主，本机已加载会话可读到轮次；#1300 新增并缺省使用 `view: 'summary'`（见「升级注意」）；#1323 对 restricted 席位只回元信息；#1262 读到带外部标记席位的内容时结果带 `carries_external: true`；#1331 在 `turns` 视图里展示团队助理的话（`a2a-team-assistant`）与提案决定通知（`consent-notice`）；#1399 `kind: 'balance'` 与 #1400 `kind: 'scorecard'` 两种只读读法对观察者默认可用；#1299、#1303 在属主改判观察者的代决后，给仍开着的原单写一条 `[决策卡改判]` 备注。以上默认接上。
- **团队助理 `a2a_user` 与助理事件（#931，默认关）**：#1301 命令清单（未登记即 `admin-forbidden`），#1304 团队设置 `assistantScope`（只认浏览器属主），#1307 工具骨架与执行前审计，#1313 五条只读命令，#1318 写命令 `decide`、`answer`、`request`，#1322 `session read` 与 `session prompt`，#1397 `api`（只读调用本队 7 条 GET 路由），#1321 `GET /__dsh_a2a/superagent/assistant-calls` 与团队页「助理调用」，#1327 团队页「团队助理能做什么」设置，#1326 属主标记检查先去掉全部默认可忽略字符；属主打开 `assistantScope` 并勾选子命令后，本队观察者才看得到这个工具。助理事件需团队设置 `assistantEvents`：#1314 判定核心（`IDLE`、`FREE`、`HALT`、`QUIET`、`PILE`、`JAM`、`CARD`，边沿触发），#1315 设置，#1317 每分钟一拍的宿主接线（状态落盘 `assistant-events.json`），#1320 结算标记、`maxPerHour` 限频与一小时未结算的升级卡，#1398 团队 `goal` 与 `FOCUS`，#1399 `BALANCE`，#1400 `SELF`。
- **个人助理确认卡与角色提示（#971、#961）**：#1405 新团队设置 `assistantCardPropose`（默认关），开启后个人助理可用 `a2a_assistant_decision_propose` 发 P0–P2 确认卡（`source: 'assistant'`），属主决定后回执直接回到个人助理会话；#1427 在 `/__dsh_a2a/state` 加 `teamRolePrompt` 遥测与进程内的故障注入、回退钩子，`superagentTeamRoleInPrompt` 仍默认 `false`。
- **成员接单开关（#1472）**：#1479 按会话持久保存在 `<home>/a2a/member-accept.json`，缺省接单；属主可用成员侧栏按钮、`a2a-net user member accept on|off <session id>` 或 `POST /__dsh_a2a/user/member/accept`（委托范围 `member.accept`）切换。关闭后执行器跳过该成员，远端新派单与新输入按 `[member-accept-off]` 拒绝，属主显式点名仍可派单。
- **每张工单自己的目录（#1420）**：#1422 只读路由 `GET /__dsh_a2a/superagent/ticket-dirs`（浏览器属主）列出以工单号命名的目录；#1430 新工单默认建 `a2a-tickets/<yyyy-mm>/<id>/`（见「升级注意」）；#1431 结单满 24 小时后退役目录（`superagentTicketDirRetire`：`off`/`report`/`act`），#1437 在同一轮清掉可重建中间件与工单 `tmp/` 里的临时件（`superagentTicketDirPurge`），admin state 多出 `ticketDirs`。两步**默认 `report`，只列出待做的动作**，设为 `act` 才实际执行。
- **用户 CLI 与 `user serve`（#951、#929）**：#1367 `user serve` 新增 `GET /events` 与 `GET /nodes/<name>/events`，以 SSE（`mode=sse`，默认）或长轮询（`mode=poll`）推送各节点席位与团队的状态迁移（`seat.running`、`seat.idle`、`seat.queue-backlog`、`team.stalled`、`node.error` 等），只读会话元数据；#1366 `user session` 的 read、prompt、stop 审计补 `request_id`（可经 `X-DSH-Request-Id` 传入，缺省自动生成）与 `outcome`；#1336 `user serve` 转发只读的 `GET /nodes/<name>/session-releases`；#1193 `user serve` 的委托审计改转宿主真实路由（原来回 404），并新增 `a2a-net user delegates audit [--delegate ID] [--limit N]`；#1384 `GET /__dsh_a2a/state?audit=1&delegate=<id>` 返回该委托的近期审计（`ownerDelegateAudit`，默认 50 条、最多 200）；#1205 `/__dsh_a2a/owner-settings` 读出 `network.peers`，并经属主委托或浏览器属主逐项增删（`{ peers: { add: url } }` 或 `{ peers: { remove: url } }`，回 `restartNeeded: true`）；#1199、#1226 `user answer` 留的备注与 `user request status` 显示投递状态（`queued`/`delivered`/`read`），`user request status --team ID --ticket ID <input id>` 按输入号回读单条备注。
- **停单、结束派单与摘绑定（#1330、#1438、#1265）**：#1332、#1346 让 `stop` 按队选单并接受 8 字符前缀（见「升级注意」）；#1353 健康自检给没有持票席的 running 单出 P0 卡（`结掉`/`保留`）；#1439 新增仅属主可用的 `end-stale-assignment`（`a2a-net user ticket end-stale-assignment`），成员会话未加载、或静默超过 60 分钟且没有活动回合时，只结束这次派单、空出席位、保留工单，#1454 加 `--force` 先取消正占着的回合再结束；#1269、#1273 新动作 `unbind-blocked` 与 `a2a-net user ticket unbind-blocked`，给 `person/blocked` 的票摘掉执行绑定、票保持 blocked、席位空出。
- **构建与属主确认（#903、#967）**：#1227 代理委托新增范围 `builder.review`、`builder.withdraw`，SDK 加 `client.builder.review()`、`client.builder.withdraw()` 与 `collectBuilderPlan`；#1228 `GET /__dsh_a2a/superagent/builder?view=plan&id=<planId>` 完整列出一份计划，`a2a-net user builder plan` 优先用它；#1230 规则集历史写明来历，`user builder show` 标出 `NEEDS RECONCILIATION`；#1232 一次 P0 蓝图批准同时代替所涉团队的确认卡，执行结果为 failed/partial/refused 时卡账记 `failed`；#1236 再次评审时先撤下被取代的旧 P0 卡。#1225 把已办不成的提案的确认记录改为 `cancelled`，并带入 `GET /__dsh_a2a/state` 的 `ownerConsentWaiting` 与 `a2a-net status` 的 `consent` 行；#1334、#1465 定下 #967 的收尾裁定（见「已知限制」）。
- **交付台账「不评」（#1244）**：#1246 新处置 `disposition: 'skip'`，`a2a-net user score <number> <1-5|skip> "<reason>"`，权限与评分相同（`deliverable.score`），不评件不进派单卡的近期评分附注；#1256 兼容回滚期间旧版给不评件打的分；#1276 总帮助补上 `skip`。
- **凭据访问审计（#1241、#1296 等跟进）**：审计默认开，只记录并按规则出卡。读命令更贴近 shell：分段、引号、反斜杠转义、命令替换、包装程序的内联命令、`--flag=value` 与重定向都按 shell 的方式读（#1247、#1288、#1294、#1295、#1302、#1305、#1310、#1312），凭据文件选项、环境变量与内联加载写法也算读取，常见凭据文件名补齐（#1311、#1316）。卡更集中：团队自有 ygl-trees 库的访问只记录，同一路径 24 小时出一张（#1243）；已决「知道了」的同键访问累计到原卡（#1297）；未决卡满 10 张后汇总到一张 P0 卡并随卡保存最近 50 条（#1286、#1287，看板展示见 #1290）；带向外发送动作的访问另出一张卡（#1306）。超过 16,000 字符的调用按全类别出卡（#1284），没有目标的文本跳过切词（#1292）。未决卡在确认前后都累计同一来源的重复访问，保留最近访问记录与遮蔽预览（#1476，#1474 的记账部分）。
- **ygl（#474、#1231）**：#1328 预设 `mcp-ygl` 设了 `SUPERAGENT_YGL_MCP_URL`（可选 `SUPERAGENT_YGL_MCP_TOKEN`）即走市场 Streamable HTTP，未设时照旧走本机 stdio，URL 写错时宿主启动即报错；#1432 `GET /__dsh_a2a/state` 新增只读 `superagentYgl`；#1251 预设与宿主按同一套回退挂同一个 ygl-trees 工作区；#1254 派单卡把空 scope 说成「只查未归属笔记」。
- **DSH 0.3.0 适配（#1450）**：#1451 声明适配 DSH `0.3.0-rc.3`（含删除空的 `./invariant` 导出，见「升级注意」）；#1452 为全部 A2A 路由声明 `anonymous` 并新增可选 `rejectProxiedLoopbackControl`；#1475 `a2a-net-ptc` 预设按宿主 API 选 PTC 组件，`scripts/verify-agent-presets-runtime.mjs --ptc` 可对两版宿主跑真实宿主 smoke。
- **属主面留痕（#1213、#1210）**：#1235 把属主面的 401/403 拒绝另记到 `<dsh-home>/a2a/owner-refusals-audit.jsonl`（每 60 秒最多 30 行，1 MiB 轮转，最多两个文件），`owner-delegates-audit.jsonl` 照旧；#1212 作废记录区分浏览器与代理令牌（见「升级注意」），代理审计行带 `action: 'receipt-capacity.void'` 与 `task_ids`。

### 修复

- #1255：发给本机成员或观察者提出人的 workbench 回复，原来被误判成没投到，每轮重试都在对方队列多排一条（v0.8.8 起所有节点）；现在 `{ ok: true }` 也算投到，回复消息号由内容决定，同号已在队列时只保留一条。升级前已排进的重复条目随会话取走队列消化。
- #1263：续开工单时，正在等的消息随派单卡带走，收下即记已交付、成员认领后记已读（原来一直未读，结单后又投回同一张单）。
- #1271：一条线程订阅多张单时，属主的新消息原来投给每一张、连已结单也重开；现在首行点名某张单时只给那张，线程上有在办单时由在办单接收，只剩已结单时按原规则重开并写宿主备注。
- #1425：同一评估里的两条路由受理，各按自己的 `trigger_id` 计算申请者、授权依据、指名成员与工单来源（原来记进同一张工单，来源与范围交叉）。
- #1272：宿主重启打断在跑派单后，补派优先给原成员或 `move-seat` 接任席，原成员忙就排队等它；原成员按旧 `run` 回报会映射到新绑定，补派生效前回 `restart-pending`。
- #1340：已批准的外发被对端明确拒收时落为新终态 `refused`，释放每票 3 个名额，看板显示「对端拒收」；`wire.ts` 未捕获的 500 与 CLI 重试耗尽的 5xx `--json` 输出补 `acceptance: 'unknown'`。
- #1282、#1285：`user session prompt` 投给持单成员、内容又没点名该单时，宿主加一行说明这不是工单输入；此后成员报 `ready` 而摘要看不出与本单有关时回 `confirm-ticket`，确属本单就带 `confirm: true` 再报。
- #1275：停手注守卫与 halted 守卫放行 `run_code` 传输，由它发出的每个调用再单独过守卫（原来 code mode 成员读不到卡，形成死锁）。
- #1260：带 `scheduled` 字段的 `user` 消息按定时投递处理，既不计为属主本人输入，也不计为外部投递。
- #1343：属主授权代输入的首行改为中性来源说明 `[来源：属主授权的运维 CLI · <delegate> · <mode>]`（浏览器登录为 `[来源：属主浏览器登录 · …]`），原来的 `[属主代输入 · …]` 易被模型供方安全过滤误判为冒名；团队助理防伪造检查同时拦新旧两种前缀。
- #1463：`superagent_assign`、`superagent_route` 受理时，空或全空白的 `delivery_from` 按未填处理。
- #1413、#1429：`joined.json` 改为原子写、上限由 64 提到 512；文件损坏时保留一份 `joined.json.corrupt-<hash>`、启动告警，并在本进程内暂停画布成员清理（原来会把本机画布成员永久删掉），`/__dsh_a2a/state` 新增 `joinedStore`。在跑但没挂节点的已入网席位挂回网络，内存未命中时先重读 `joined.json`。新增可选 `superagentWakeColdMembers`（默认 `false`），开启后交接会经唤醒守卫唤醒已入网的冷席。
- #1418：回合出错或宿主异常退出后，空闲会话里的 A2A 续消息原来无人认领；现在 `/__dsh_a2a/state` 的 `parkedFollowups` 列出停放超过 `parkedFollowupGraceMs`（默认 `60000`）的条目，运维用 `POST /__dsh_a2a/followups/resume`（`{"session":"<完整会话 id>"}`）经唤醒守卫按原序唤醒。
- #1204、#1229：A 只链接画布属主主机、`route --sync` 当场拿到成员最终回复时，回答的成员随后的回执可以进 CLI 信箱，A 的行按 `target-member` 结清（原来一律拒收，B 一直欠账）；升级前已出生的行照旧按原规则处理。#1229 让准入函数自己执行同一前提。
- #1375：画布回执回程的核验改按任务号与结清时刻比对，从留存记录恢复后核验能正确通过。
- #1267：Pi 席位扩展 `pi/extension/a2a-seat.ts` 的锁文件改为原子发布，死 `.reclaim` 锁按归属核验后回收，消除并发下的 `unreadable` 与双持锁。
- #1459：`user serve` 关闭时一并关掉还没收到请求的 keep-alive 连接，原来要等约 4 秒。
- #1446：CLI 寄存存储新增 `batch()`，过期清扫一轮只落盘一次，单次调用仍即时落盘。
- #1337：OriginClaim 计量等名称排序改按 UTF-16 编码单元，结果与系统区域设置无关；凭据审计的调用摘要固定用 en-US。
- #1329：`user watch` 的空闲告警按派单区分，同一工单换了派单后再空闲会重新报 `IDLE`。
- #1209、#1212、#1217、#1225、#1251、#1254、#1256、#1257、#1280、#1293、#1303、#1309、#1323、#1326、#1332、#1339、#1344、#1345、#1346、#1353、#1362、#1364、#1370、#1379、#1390、#1402、#1412、#1414、#1423、#1426、#1433、#1440、#1453、#1454、#1456、#1471、#1480，以及凭据审计各项（#1243、#1247、#1284、#1286、#1287、#1288、#1294、#1295、#1297、#1302、#1305、#1306、#1310、#1311、#1312、#1316）：见上。

### 文档与测试

- 设计与协议文档：#1392（#838 C-min 钉公钥协议补充稿）；#1478、#1482、#1483、#1484、#1489（#1477 钉公钥与单跳中继：评审稿、现行基线、裁定记录与实现准入门、L1–L8 线上方案、3b-1a 旧记录兼容矩阵与确认来源清单，均为文档）；#1334、#1465（#967 收尾裁定与 M2 无浏览器宿主迁移定稿）；#1298（观察者代决行为）；#1449（teamScope 运维与设计说明）；#1401、#1473（#57 跨主机直投的现场验收清单与 E1/E3 证据模板）；#1457（备用 CLI home 的准备、切换与对账，另带两处 CLI 提示文案）；#1223（见上）。
- 发版记录：#1335（npm preview `0.8.10-hotfix.7`）；#1276（总帮助补 `skip`，开「下一版」一节）。
- 新增或补强的测试（不改产品行为）：#1195、#1197、#1200、#1203、#1206、#1207、#1222、#1238、#1333、#1352、#1372、#1377、#1382、#1404、#1415、#1428、#1434、#1461、#1466、#1468、#1487。其中 #1352、#1404、#1428、#1434、#1461、#1487 治理负载下的超时与端口竞争（#1350、#1403、#1481）。
- 测试附带的产品改动：#1329、#1446、#1459（见「修复」）。
- 工具：#1278 架构图重锚时同步刷新行数标注。

### 已知限制

- 渐进披露分派器默认关（`superagentProgressiveDisclosure: false`），48 项都已登记、旧工具名全部保留；默认值、首个启用版本与旧名退役窗口待属主定（#1221），#1378 的计数用来建立观察窗。开关打开时，个人助理的工具表仍列着它按角色规则调不动的网络只读工具（#1257）。
- 工单目录的退役与清理默认 `report`；能读 Linux `/proc` 并读得到调度的宿主才会实际移除或挪动，Windows 上 `act` 也只报告，清理每轮预算 20 万项（#1431、#1437）。
- 团队状态的归档文件目前只增不删，其过期清理与 `decisions.mandate`、`triggers.text` 瘦身另定（#1309）。
- 成员会话原地重置默认关，任一步失败即停在原状、记降级、不重试（#1387、#1389）。
- 大会话的内存大头在上游 DSH 全量载入日志；属主在 DSH 界面手动打开未轮换的超大会话时，插件这一侧无法根治（#1433、#1440、#1444）。日志体检每个会话目录只统计最新一个日志文件（#1444）；尾窗以外的页读不到，超过 256 MiB 的 zstd 日志整份拒读（#1370、#1379）；版本漂移与孤儿 scope 只报告，回装与清理由人执行（#1443、#1448）。
- 配对：自动准入默认关（#1356、#1358），`rollbackNetwork`、`verifyLink` 按请求选用（#1365）；邀请码、待处理提议与限速计数存在内存、重启即清，记录上限 256 条，吊销墓碑只能靠重新配对换掉（#1219）；入站 `verifyOriginClaim` 照旧（#952 P4 待属主定），第三台主机中继留给 #1477（#1347）。#1477 的钉公钥与单跳中继本版只有文档与骨架，L1–L8 已于 12-19 选定，实现在后续版本（#1483、#1489）。
- 团队助理 `a2a_user` 与助理事件默认关；写路由登记表为空，`apiWriteAllow` 一律被拒（#1304、#1397）；`assistantEvents` 与团队 `goal` 只能经设置接口开，页面上没有入口（#1317、#1398）；助理 `session prompt` 没有每小时次数上限，请求号只存在内存（#1322）；助理调用审计只有调用前一行（#1321）。未加载的会话以 `view: 'turns'` 或 `'errors'` 读 `context` 仍回 `no-log`，缺省的摘要视图可读（#1258、#1300），`a2a-relay` 要不要按作者放开待属主定（#1331）。
- `assistantCardPropose` 默认关，人设文案待属主定（#1405）；`superagentTeamRoleInPrompt` 仍默认 `false`（#1427）；远端成员的接单开关须在其所在宿主设置（#1479）。
- `originClaimUnboundWindow` 默认仍为 `true`，翻转等属主的节点清单与观察期（#1223、#1435）；入站来源计数存在内存，重启归零（#1198）。
- #282 S4 的六项过渡开关（`originClaimWindow`、`originClaimUnboundWindow`、带 body 的 Sig2、`settlementAuth`、`canvasLegacyBareMembers`、`forwardDirect`）按属主 2026-12-14 裁定暂缓、2026-12-21 后复查；旧 team-scope 键的启动警告保留到本版发布满 14 天（原定从进入 npm `latest` 起算，改为从本版 GitHub Release 起算；#1380、#1445、#1456）。
- `a2a-net serve` 缺运行时包时打印的安装行是 `npm i @nelsonlongxiang/dsh-open-a2a-net@0.8.10 …`，npm 上没有这个版本：把第一个包换成 Release 的 tgz 路径，其余照抄。
- 凭据审计只做了 #1474 的记账部分（#1476）；按来源跨调用汇总、`run_code` 内外层归并、write/edit 只按目标路径记类别，以及现场回放降卡，在后续版本。
- `settlementAuth` 默认仍为 `observe`；`a2a-net tasks --readiness` 只给 `blocked`、`unproven`、`switched` 三种判词，状态面带出构建与启动时间的一片还没做，C2 暂时给不出 PASS（#1220、#1344）。
- #57 跨主机直投的 E1/E3 现场验收仍待执行（#1401、#1473）；`forwardDirectScopeHint` 默认 `false`（#1406）。
- `superagentStructuredConsent: false` 的旧时间戳闸门继续保留：无浏览器宿主走路线 B，先交付无浏览器的属主确认入口（尚未交付）；迁移期 1 个 minor 版本，从定稿合入后的首个发布版本起算；所有宿主核收之前该分支保留（#1465）。
- `rejectProxiedLoopbackControl` 默认 `false`；装有 `webserver/authorize` 钩子的真实 rc.3 宿主对 `anonymous` 的处理、浏览器端与跨主机真实签名往返尚未实测（#1452）。
- #1418 只检测已加载的会话，续消息由运维调路由唤醒；DSH 宿主自带的 `session/prompt` 仍会把消息投给归档会话，因归档暂停的画布成员资格要属主在看板恢复（#1293）。
- #1217 只在发送侧报错，判定最多保持约 12 小时；#1280 尚未与真实市场联调。
- 本节所列行为多数只有单测与定向测试证据；凭据审计与 #931 的多片写明尚未在真实节点复验（如 #1294、#1305、#1310、#1316、#1304、#1317、#1327）。

### 本版全部 PR（新到旧，共 240 个）

- fix(cli): receipt-read follow-up — settlementAuth off, late questions, tests (#1492) [#1494](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1494)
- feat(cli): signed, read-only single-task receipt read (#1492) [#1493](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1493)
- fix(cli): /a2a/query outcome lookups carry a signed OriginClaim (#64 cleanup 3a) [#1491](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1491)
- fix(audit): retain credential repeat counts (#1474) [#1476](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1476)
- docs: #1477 3b-1a old-record compatibility matrix and confirmation-source inventory [#1489](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1489)
- test: stabilize verification under durable I/O latency (#1481) [#1487](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1487)
- docs: #1477 3a-3 L1–L8 线上细节方案 [#1484](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1484)
- docs: #1477 3a-2 协议裁定记录与实现准入门 [#1483](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1483)
- docs: #1477 3a-1 现行基线与裁定材料 [#1482](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1482)
- feat(superagent): 成员接单开关 (#1472) [#1479](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1479)
- fix(superagent): bound daily archive cache (#990 P3) [#1480](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1480)
- docs(design): draft C-min pinned-key and single-hop relay protocol for review (#1477) [#1478](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1478)
- fix(ptc): support DSH 0.3.0 registry roots (#1450) [#1475](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1475)
- fix(wake): clamp wake memory budget to V8 heap_size_limit and check projected heap expansion (#990 P1) [#1471](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1471)
- docs(a2a): add E1/E3 field evidence template (#57 S4) [#1473](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1473)
- feat(refusal): add actionable next steps to remaining #282 model tool and CLI refusals [#1470](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1470)
- feat(refusal): add actionable next steps to top 10 model tool and CLI refusals (#282) [#1469](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1469)
- feat(doctor): add read-only target-host CLI admission and home-pin checks (#57 S3) [#1467](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1467)
- test(superagent): close remaining #1420 coverage gaps after #1466 [#1468](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1468)
- test(superagent): cover repeated ticket directory retirement passes (#1420) [#1466](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1466)
- feat(cli): add cross-home --task resend guard and whoami --standby patrol (#57 S2) [#1464](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1464)
- test(mesh): eliminate reservePort EADDRINUSE races in gh311 and tests/ via port-0 bind [#1461](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1461)
- docs(superagent): finalize #967 M2 browserless-host migration decision [#1465](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1465)
- feat(direct-forward): add read-only preflightDirectForward and route --check (#57) [#1460](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1460)
- fix(superagent): treat blank delivery_from as omitted [#1463](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1463)
- test(verify): harden 3 5s-timeout specs and fix user-serve pre-request socket close (#1458) [#1459](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1459)
- docs(test): exercise explicit standby CLI home (#57) [#1457](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1457)
- fix(cli): preserve file staging refusal guidance (#282) [#1456](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1456)
- fix(a2a): restore route admission on DSH rc.3 [#1452](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1452)
- fix(superagent): let owner end an active-turn assignment with force (#1438) [#1454](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1454)
- fix(wake): queue cold wakes behind safe defaults (#990) [#1453](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1453)
- Adapt a2a-net declarations to DSH 0.3.0-rc.3 [#1451](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1451)
- feat(health): report dsh subprocess scopes whose parent host is gone (#1447) [#1448](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1448)
- refactor(#282 T4): 收口残留的 ownerTeamScopeInfo / ownerTeamScopeRouting 双半内部状态为单一 ownerTeamScope [#1445](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1445)
- docs(a2a): #282 T5 收口 teamScope 运维与设计说明 [#1449](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1449)
- feat(health): #990 插件侧会话大日志体积健康告警与防误导唤醒缓解 [#1444](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1444)
- fix(a2a): #1403 eliminate unloaded timeout in CLI deposit batch and release fixture [#1446](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1446)
- feat(health): detect global @deepseek-ai/dsh host package version drift (#1442) [#1443](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1443)
- fix(a2a): #990 eliminate remaining snapshotEvents() reads and make /state teamRolePrompt incremental [#1440](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1440)
- feat(superagent): add owner-only end-stale-assignment action (#1438) [#1439](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1439)
- feat(superagent): purge middleware and tmp scratch from ended ticket dirs (#1420 slice 2c) [#1437](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1437)
- feat(superagent): #909 统一入口 a2a 动作参数校验与帮助 schema 对齐 [#1436](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1436)
- feat(a2a): #64 关窗核对门禁接入 originClaimSources、boundMissRecent 与今日桶 [#1435](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1435)
- test: stabilize outbound reminder eviction under load (#1403) [#1434](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1434)
- fix(a2a): #990 bound remaining unbounded plugin maps and orphaned CLI mailboxes [#1433](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1433)
- feat(superagent): retire ticket directories after their tickets end (#1420 B) [#1431](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1431)
- feat(superagent): expose read-only ygl preset and router inspection on GET /__dsh_a2a/state (wm#474) [#1432](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1432)
- test(superagent): stabilize decision book host lifecycle tests [#1415](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1415)
- feat(superagent): give each new ticket its own a2a-tickets/<month>/<id> directory (#1420 A) [#1430](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1430)
- fix(a2a): #1408 reload joined.json on miss in local dispatch, owner face and handover wake [#1429](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1429)
- feat(ledger): count CLI forwards when booked (#57) [#1411](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1411)
- fix(superagent): bind routed accepts to their own trigger [#1425](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1425)
- test(mesh): eliminate EADDRINUSE port reservation races in harness, gh317 and gh334 (#1403) [#1428](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1428)
- Stabilize assistant scope and member delivery tests under load [#1404](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1404)
- feat(superagent): add #961 S2a team-role prompt telemetry and fault-fallback hooks [#1427](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1427)
- fix(cli-home): exclude offline tombstones and non-HTTP(S) candidate URLs (#57) [#1426](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1426)
- feat(superagent): read-only view of per-ticket work directories (#1420 slice 1) [#1422](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1422)
- fix(forward): canonicalize and deduplicate peer URLs in #57 team locator [#1423](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1423)
- fix(cli-deposit): cli-deposit inbox/revoke require handle signature [#1421](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1421)
- feat(forward): surface local next guidance on remote-ref-cli refusals (#57) [#1419](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1419)
- feat(cli): filter retained ledger rows by task ID in a2a-net tasks --task (#57) [#1417](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1417)
- fix(a2a): #1416 report parked follow-ups and wake their session on request [#1418](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1418)
- fix(a2a): #1408 keep joined seats on the network across restarts [#1413](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1413)
- fix(superagent): suppress not-loaded health alerts for wake-excluded seats and persist health ignore holds (#1410) [#1414](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1414)
- fix(a2a): add opt-in home CLI scope refusal guidance (#57) [#1406](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1406)
- fix(memory): bound turn-end and observer history scans on large sessions (#990) [#1412](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1412)
- feat(a2a): #990 wake admission guards, concurrency=1 serializer, and RSS memory budget [#1407](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1407)
- feat(cli): look up retained inbox mail by task ID (#57) [#1409](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1409)
- feat(superagent): #931 R3e J 7-layer assistant self-scorecard (kind=scorecard) and SELF event [#1400](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1400)
- fix(superagent): #990 bound executor caches, dead threads retention, and host sets [#1402](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1402)
- feat(superagent): #971 default-off personal-assistant confirmation-card tool and source=assistant lifecycle [#1405](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1405)
- docs: add opt-in field acceptance for cross-host direct delivery (#57) [#1401](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1401)
- feat(superagent): #931 R3d G8 team balance read (kind=balance) and BALANCE event [#1399](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1399)
- fix(a2a): route local member receipts through the team router (#125) [#1390](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1390)
- feat(superagent): #909 S4p structural conditional card rendering and native/PTC SDK dual-surface convergence [#1395](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1395)
- feat(superagent): #931 R3c team goal setting and FOCUS event with optional ygl evidence probe [#1398](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1398)
- feat(superagent): #931 5e team-scoped a2a_user api allowlist and write gate [#1397](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1397)
- feat(superagent): #909 S4a B1 durable ActionJournal wiring, a2aActionRef meta, and sessionSource reconciliation [#1394](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1394)
- feat(superagent): #909 S4b B2 credential-card binding and root-bundle grant/block guards [#1393](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1393)
- feat(superagent): #990 Slice 2 opt-in in-place member session reset execution and goal recreation [#1389](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1389)
- docs(protocol): #838 Slice 3a C-min pinned-key protocol addendum & refresh 838 remaining status [#1392](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1392)
- feat(nexus): #838 S2e-2 wire browser-owner host-pairings panel into workbench hosts tab [#1391](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1391)
- feat(net-doctor): #838 S2g read-only admission blueprint suggestion for team builder [#1388](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1388)
- feat(cli): #838 S2f render read-only pairedHosts and verifiedUnadmitted in a2a doctor [#1386](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1386)
- feat(superagent): #990 Slice 1 read-only member session reset candidate evaluation on state face [#1387](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1387)
- feat(nexus): #838 S2e browser-owner host-pairings panel component and DOM tests [#1383](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1383)
- feat(#282): S1 print host refusal next step across CLI commands [#1381](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1381)
- feat(net-doctor): #838 S2f expose verified-unadmitted caller facts and read-only pairedHosts summary [#1385](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1385)
- feat(a2a): expose filtered owner-delegate audit on state [#1384](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1384)
- test(superagent): verify the credential path churn uses in-memory decision writes [#1382](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1382)
- feat(#282): S1 inline host control routes (/dispatch, /tasks/cancel) and gateAgentLessCalls=refuse carry code and next [#1380](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1380)
- test(superagent): eliminate fsync storm in credential-dedup-bound via test-only fs shim [#1377](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1377)
- fix(session-log): print tailOnly notice in CLI text mode and state zstd tail-seek reason over 256 MiB [#1379](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1379)
- feat(a2a): persist daily tool call counts (#909) [#1378](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1378)
- feat(task-delegation): cross-host explicit canvas handoff and remote delegated-member settlement (#125 P2b) [#1376](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1376)
- fix: cover canvas receipt return contracts [#1375](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1375)
- feat(task-delegation): bounded same-host canvas handoff chain and delegated-member settlement (#125 P2a) [#1374](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1374)
- feat(cli): add multi-node SSE and long-poll event stream to user serve (#951 S5) [#1367](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1367)
- test(builder): verify CLI aggregation across three hosts [#1372](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1372)
- fix: retain canvas receipt routing beyond archive cap [#1371](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1371)
- fix(session-log): read bounded trailing window for >64 MiB plain and zstd logs with window-exceeded paging [#1370](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1370)
- feat(origin-claim): add originClaimUnboundWindow hit counter and health reading (#64) [#1368](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1368)
- fix(tools): bound a2a_report in-memory dedup maps (#990) [#1364](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1364)
- feat(user-sessions): complete audit fields for read/prompt/stop (#951 S3) [#1366](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1366)
- feat(pair): #838 S2d opt-in network rollback on unpair/revoke and bilateral link-check verification (Refs #838) [#1365](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1365)
- fix(superagent): bound in-memory credential-audit dedup collections (#990) [#1362](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1362)
- feat(pair): #838 S2c opt-in receiver auto-admission for paired host superagent CLI requesters (Refs #838) [#1358](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1358)
- feat(superagent): enroll network/route and file/send on progressive dispatcher (#909 S3h) [#1360](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1360)
- feat(superagent): enroll decision/* and outbound/request on progressive dispatcher (#909 S3i) [#1361](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1361)
- feat(superagent): enroll team/peer-message on progressive dispatcher (#909 S3g) [#1359](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1359)
- feat(superagent): #909 S3f enroll remaining s3-core actions and wire S3c file actions (Refs #909) [#1357](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1357)
- feat(pair): #838 S2b opt-in receiver auto-admission of paired blueprint named host member (Refs #838) [#1356](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1356)
- feat(superagent): #909 S3e enroll router team and tool/request actions on progressive-disclosure dispatcher (Refs #909) [#1355](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1355)
- fix(superagent): let owners stop orphaned running tickets [#1353](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1353)
- feat(superagent): #909 S3d enroll member and card domain actions on progressive-disclosure dispatcher (Refs #909) [#1354](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1354)
- fix(superagent): prevent canvas receipts from falling back to off-chain CLI transport (Refs #125) [#1344](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1344)
- test: stabilize three timeout-prone cases under load [#1352](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1352)
- feat(pair): #838 S2a-4 wire paired blueprint, invite/pending intake, and paired-peers faces (Refs #838) [#1347](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1347)
- feat(superagent): #909 S3c file domain s3-core progressive-disclosure dispatcher module (Refs #909) [#1349](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1349)
- feat(superagent): #909 S3b enroll read-only builder actions on progressive-disclosure dispatcher (Refs #909) [#1348](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1348)
- fix(superagent): support team-scoped ticket stop prefixes (#1330) [#1346](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1346)
- fix: make name ordering independent of the system locale [#1337](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1337)
- fix(owner-settings): stop suggesting retired teamJoinAllowlist and align #282 T1 scope guidance (Refs #282) [#1345](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1345)
- perf(superagent): stream-parse state.json in 64 KiB chunks at startup (#1308) [#1342](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1342)
- fix(user-sessions): use neutral provenance prefix for owner-authorized prompts (#1341) [#1343](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1343)
- fix(superagent): mark peer-refused outbound requests as terminal refused and free ticket quota (#1338) [#1340](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1340)
- fix(session): cap total decoded bytes in the transcript cache (#990) [#1339](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1339)
- feat(cli): user serve 转发只读的 session release 列表（Refs #951 S1b） [#1336](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1336)
- docs(release): 记录 npm preview 0.8.10-hotfix.7 [#1335](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1335)
- docs(superagent): propose closure decisions for #967 [#1334](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1334)
- test(superagent): verify default owner consent across four tools (#967) [#1333](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1333)
- fix(superagent): #1330 停单缺 teamId 时回 team-required；总帮助列出 user ticket stop [#1332](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1332)
- feat(#474): optional market (Streamable HTTP) route for the presets ygl MCP server [#1328](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1328)
- feat(superagent): #1259 观察者能看到宿主可证明作者的输入（团队助理的话、提案决定通知） [#1331](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1331)
- test(#924): cover user watch NDJSON against host idleSweep [#1329](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1329)
- feat(#931): 5f 属主在团队设置里设定团队助理能做什么 [#1327](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1327)
- feat(#282 T2): retire legacy team-scope API shapes — teamScope is the only name on the wire [#1324](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1324)
- feat(#282 T3): the nexus panel reads only teamScope — the retired teamScopeInfo fallback is dropped [#1325](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1325)
- fix(#931): 属主标记检查去掉所有默认可忽略字符 [#1326](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1326)
- fix(#931): context 读取遵循 restricted 席位的不复述规则 [#1323](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1323)
- feat(#931): 5d a2a_user 的 session read 与 session prompt [#1322](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1322)
- feat(#931): R2c 团队页列出本队助理的 a2a_user 调用 [#1321](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1321)
- feat(#282 T1): remove deprecated teamScopeRouting/teamScopeInfo config keys [#1319](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1319)
- feat(#931): a2a_user 写命令——decide、answer、request，走观察者自己的门（5c） [#1318](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1318)
- feat(#931): R3b 事件的结算标记、每小时限频与一小时升级 [#1320](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1320)
- fix(audit): 凭据文件选项、环境变量与内联程序文本里的读取也算（凭据审计跟进） [#1316](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1316)
- feat(#931): R3a-2b 助理事件的宿主接线——每分钟一拍、一条消息、状态落盘（叠在 #1315 上） [#1317](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1317)
- feat(#931): R3a-2a assistantEvents 团队设置——默认关，只认浏览器属主；HALT 恢复只认席位在工作 [#1315](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1315)
- fix(audit): 前缀赋值带命令替换时分词不再拆开替换（凭据审计跟进） [#1312](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1312)
- feat(#931): R3a-1 助理事件的判定核心——七种事件、边沿触发、首拍采纳 [#1314](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1314)
- fix(audit): 受保护文件名补上常见的凭据文件 [#1311](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1311)
- feat(#931): a2a_user 五条只读命令——teams、state、decisions、sessions、request status（5b-2） [#1313](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1313)
- fix(superagent): 团队 state.json 有上限——接上已有修剪器，先归档后删（#1308） [#1309](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1309)
- fix(audit): 语句切分按反斜杠转义读（凭据审计跟进） [#1310](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1310)
- feat(#931): a2a_user 工具骨架——help 与 context，范围开着才可见（5b） [#1307](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1307)
- fix(audit): 带向外发送动作的访问另出一张卡（凭据审计跟进） [#1306](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1306)
- fix(audit): 命令分词按引号分段（凭据审计跟进） [#1305](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1305)
- feat(#931): assistantScope 设置，默认关，只认浏览器属主（5a） [#1304](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1304)
- fix(#931): 改判备注标明被截断的选项，唤醒落空时记日志；观察者一节补改判告知 [#1303](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1303)
- fix(audit): 同键凭据访问合并到已决卡（#1296） [#1297](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1297)
- fix(audit): 语句遮蔽两处跟进（#1294 评审建议） [#1302](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1302)
- fix(audit): 包装程序内联命令解析 [#1295](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1295)
- feat(#931): a2a user 命令清单，未登记即禁止（R2a） [#1301](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1301)
- feat(#931): 观察者读队友默认给一屏摘要（R1e） [#1300](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1300)
- feat(#931): 属主改判代决后告知持单者 [#1299](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1299)
- docs(#931): 观察者一节写明现行代决行为 [#1298](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1298)
- fix(audit): 凭据遮蔽按语句收口、决策簿合并写 [#1294](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1294)
- fix(#1291): 归档会话不再收件；解除归档后回到网络 [#1293](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1293)
- perf(superagent): 访问审计不再为没有目标的文本切词（#1283 的超时用例） [#1292](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1292)
- feat(nexus): 未决卡已满汇总卡展示最近 50 条访问记录 [#1290](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1290)
- fix(superagent): 访问审计的分段与参数解析补全 [#1288](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1288)
- fix(audit): 凭据审计遮蔽与汇总卡跟进 [#1287](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1287)
- fix(superagent): 代输入带别的号时仍记标记；补停单守卫放行 run_code 的用例 [#1285](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1285)
- fix(audit): 凭据审计预览与未决卡上限加固 [#1286](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1286)
- fix(audit): 审计分析加长度上限 [#1284](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1284)
- fix(superagent): 代输入标明不属于工单，对不上票面的 ready 先确认（#1281） [#1282](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1282)
- fix(superagent): prefer original member on hostRestarted re-dispatch (#1268) [#1272](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1272)
- fix(superagent): 访问审计的命令分段与参数解析补全 [#1247](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1247)
- feat(#903): scoped builder review/withdraw, checked on the body action; SDK review, withdraw, collectBuilderPlan [#1227](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1227)
- chore(#282): remove roster teams (rosterOp and the whole compatibility layer) [#1245](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1245)
- fix(a2a): #1214 refuse an origin-claim caller that differs from the served card team [#1217](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1217)
- fix(superagent): 可消失原因拒收的决策卡过后重发（#1279） [#1280](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1280)
- fix(arch): reanchor also refreshes the diagram line-count labels [#1278](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1278)
- feat(builder): #903 Slice 5 — GET ?view=plan&id=<planId> without 20-item truncation + legacy fallback [#1228](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1228)
- feat(cli): user ticket unbind-blocked，打印执行前后的状态（#1265） [#1273](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1273)
- superagent：等人的 blocked 单可只摘执行绑定、票保持 blocked（#1265） [#1269](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1269)
- fix(superagent): 定时投递的提示不计为属主本人输入 [#1260](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1260)
- fix(pi-seat): #1266 atomic lock publish, stale reclaim handoff, and barriered concurrency test [#1267](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1267)
- fix(#1241): exempt own team ygl-trees from credential cards and dedup per path for 24h [#1243](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1243)
- docs(cli): 总帮助的 user score 补 skip，发版说明记 #1210 降级注意 [#1276](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1276)
- feat(#903): one P0 blueprint approval also confirms the touched teams [#1232](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1232)
- feat(#282): S1 R6 — a refused canvas-changed ping carries a code and one next step [#1239](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1239)
- fix(superagent): #1231 the preset and the host must mount one ygl-trees workspace [#1251](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1251)
- fix(superagent): #1261 续开工单时等着的消息随派单卡带走并记已读 [#1263](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1263)
- fix(superagent): 停手注与 halted 守卫放行 run_code 传输（#1274） [#1275](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1275)
- feat(owner-proof): #1213 keep the owner surface's 401/403 refusals in a bounded trace [#1235](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1235)
- fix(superagent): 代理撤卡与审批人决定记成代理（叠在 #1250 上） [#1253](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1253)
- fix(superagent): 共用线程的新消息落到在办或点名的单，不再重开已结单（#1270） [#1271](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1271)
- feat(builder): #903 Slice 4 — B7 ruleset history attribution & P0 card terminal/uncertain reconciliation state [#1230](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1230)
- feat(superagent): #931 工单读取结果带出来源标记（叠在 #1258 上） [#1262](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1262)
- feat(superagent): #931 R1d the observer context read gets the loaded session's turns [#1258](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1258)
- fix(superagent): a2a_whoami keeps its full text; progressive-disclosure acceptance on real wiring (#909) [#1257](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1257)
- fix(deliverables): 回滚后给「不评」件打过分，升级仍能读台账（叠在 #1246 上） [#1256](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1256)
- fix(superagent): #1231 name the empty kb scope for what it is on the member card [#1254](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1254)
- fix(superagent): 代理凭证的答复与决卡记成代理（叠在 #1249 上） [#1250](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1250)
- feat(deliverables): #1244 为交付台账立「不评」处置契约（disposition: skip，关联 dsh-prompt-templates#140） [#1246](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1246)
- fix(superagent): 属主通道附注按验过的凭证记发送者 [#1249](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1249)
- feat(#282): next step for the owner-settings refusals (R2e, stacked on #1205) [#1240](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1240)
- fix(superagent): #1252 workbench 回复只排进提出人队列一次 [#1255](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1255)
- feat(#282): next step for the refusals the canvas route hands back (R2d) [#1234](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1234)
- feat(#282): next step for the canvas route's own refusals (R2c) [#1233](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1233)
- feat(owner-settings): #951 S4 read and single-item add/remove network.peers via owner delegate [#1205](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1205)
- feat(#282): next step for the shared control gate's refusals (R5) [#1237](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1237)
- feat(superagent): #903 gap 2 — a new review takes the card it supersedes off the owner desk [#1236](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1236)
- fix(#967): close the consent record of a proposal that is over (stacked on #1224) [#1225](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1225)
- feat(#64): count inbound OriginClaim forms by source; list hosts no count can see [#1198](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1198)
- fix(#1201): a followed receiptless row that names no member takes no receipt [#1229](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1229)
- feat(superagent): #909 S4w — wire the progressive-disclosure dispatcher behind superagentProgressiveDisclosure (default off) [#1221](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1221)
- test(superagent): #1202 normalize tmpdir paths with realpathSync on macOS [#1203](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1203)
- test(wire): single-flight wake test waits for the wake, not a fixed 30 ms [#1238](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1238)
- feat(superagent): #929 gap 2 leftover — user request status reads one input by ticket and input id [#1226](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1226)
- test(#57): pin the forward counters on two real hosts [#1200](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1200)
- test(superagent): #1213 pin that owner-proof refusals currently leave no audit line [#1222](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1222)
- docs(#64): external-node example signs the audience-bound envelope (S-a) [#1223](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1223)
- feat(#125): read-only enforce readiness for one host (a2a-net tasks --readiness) [#1220](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1220)
- feat(#282): one next step when a canvas name has two owners [#1216](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1216)
- feat(#838): keep paired hosts on disk and limit the pairing request rate (S2a-3) [#1219](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1219)
- feat(#838): invite and pending-proposal state machines for cross-host pairing (S2a-2) [#1218](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1218)
- fix(#1210): a void record says whether the browser or a delegate token took it [#1212](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1212)
- fix(#282): say who the receipt-capacity void face really admits [#1209](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1209)
- test: no test starts the machine's ygl-trees unless it opts out [#1197](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1197)
- feat(#282): next step for doctor and receipt-capacity refusals (R1) [#1208](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1208)
- test(superagent): #1183 follow-up — pin caller-signal forwarding and listener detach (kills O5/O7) (draft) [#1195](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1195)
- feat(#282): next step for fleet-canvas-op and cli-publish refusals (R2b) [#1215](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1215)
- test(#57): forward counters when the target host refuses or declines [#1207](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1207)
- test(superagent): harden #1191 bare-save counter-example against guard-position mutant (G2) [#1206](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1206)
- fix(cli): #951 — user serve reads the delegate audit from the host's real route; add user delegates audit [#1193](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1193)
- feat(#282): next step for join, leave, roster-op and canvas-layout refusals (R2a) [#1211](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1211)
- fix(#1201): take the receipt of a sync-answered forward from the member that answered [#1204](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1204)
- feat(superagent): #929 gap 2 — user answer's note and user request status say where the note stands (draft) [#1199](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1199)

## 0.8.10-hotfix.7（已发布到 npm 的 `preview` 标签）

- 发布源为 `next/0.8@db968824dad0e9d2e6080dbe6f949b9df270497d`。以该提交构建，打包前仅将 `package.json` 的版本设为 `0.8.10-hotfix.7`。
- **升级注意（[#1319](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1319)）**。旧 `teamScopeInfo` 和 `teamScopeRouting` 已移除，宿主启动时提示并忽略旧键。原先只设 `teamScopeInfo:false`、未显式设置 `teamScope` 的配置会收紧为缺省 `teamScope=true`。现在信息可见性与任务路由使用同一个开关。如需保留开放信息范围，可显式设 `teamScope:false`，它同时关闭路由范围限制。
- **市场卡片推送（[#1217](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1217)）**。共享的 OriginClaim 签名路径在近期自查确认默认 `callerUrl` 返回其他节点公钥时，会在签名前报出名片地址冲突。`net doctor` 的链接检查会重新读取自家名片，可在修正地址后确认。该改动覆盖经此签名路径发送的市场卡片推送。接收端仍按名片公钥与 `card.team === caller` 验证。
- [#1328](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1328) 给预设的 ygl MCP 增加可选市场 Streamable HTTP 通道。
- [#1331](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1331) 让观察者看到宿主可验证作者的助理输入与提案决定通知。
- [#1332](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1332) 让停单缺 `teamId` 时提示 `team-required`，并在总帮助列出 `user ticket stop`。
- [#1333](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1333) 补齐未配置时四个执行入口默认要求属主明确同意的验收用例与文档。

- 构建和打包自检通过。核验了 30 个包入口、601 个文件的摘要和包内 CLI 版本。Windows 定向回归 69 项通过，1 项在 POSIX 文件权限断言失败。原生 Linux 复跑该测试文件 16 项通过。完整 `pnpm verify` 未跑。

- npmjs 于 `2026-12-13T06:32:31.334Z` 记录发布，`preview=0.8.10-hotfix.7`，`latest=0.8.9`。发布机环境为 Windows、Node 24.12.0、pnpm 11.28.5。压缩包共 2,989,657 字节，SHA-256 为 `7076718c3aac65a6d24899f2ef0e470e59c7f0852ba6ea49d334e2641200c1b7`，SHA-1 为 `748535de321fa4b1b52865f63c315cd700a1a934`。公网下载包与本地发布包逐字节一致，npm 元数据的 `dist.integrity` 为 `sha512-yERRjbgCjfBSXAmSQAOLZN2Q0PosOa45Awp53Nex7xgDd+Y9JBONTb5M+9j5VH/GOe/HGmItzZNViCKGwLAWBg==`。[npm 版本](https://www.npmjs.com/package/@nelsonlongxiang/dsh-open-a2a-net/v/0.8.10-hotfix.7)

## 0.8.9（正式版，已发布到 npm 的 `latest` 标签）

- 状态（2026-12-07 按标签与 npmjs 读回核正）：标签 `v0.8.9` 指向发布提交 `1fa1ed4175abc2b4b393ca3642dce2f5fb942ad1`（父为属主钉定的截点 `next/0.8@2a9b983b`，#1192 的合并提交；发布提交快进推到 `next/0.8`）。npmjs 发布时间 `2026-12-07T22:39:20.306Z`；`dist.shasum=3f0ed3eecfbb664cdd5108171e06109b9684be8e`，`dist.integrity=sha512-2a3wUjKtlhuooBXeG6+0d1bA0Gvw7xE0D6VZryjlvxegNX86Vq7odLEIYA9cnaj+H22dEb0N9FS5Q6zNJcLoYA==`。包 `nelsonlongxiang-dsh-open-a2a-net-0.8.9.tgz`：2,839,785 字节，560 个文件，sha256 `9ccdc4ed3b3b77d0485b9794088ff570efd1a80d70049d24f428da7ec412f327`；从 npmjs 下载后重算 sha1、sha256 与本地打包一致，全新目录安装后 `a2a-net --version` 输出 `0.8.9`。打包环境：Windows、Node v24.12.0、pnpm 11.28.5。发布命令按[发布闸门](release-gate.md)第 3 条带 `--@nelsonlongxiang:registry=https://registry.npmjs.org/`（只带 `--registry` 会被作用域配置改投内网源）。GitHub 上没有对应的 Release 条目。

- 原候选记录（保留作历史）：2026-12-07 起草。截点取起草时 `next/0.8` 的最新头 `31a2024dbfef95600b026626091a59adb683f80b`（2026-12-07T20:30:04+01:00，#1185 的合并提交）；发版 PR 以分支名 `next/0.8` 为基线，起草期间基线若再前进，差异记在发版 PR，截点不变。本节只记变更说明；`package.json` 版本号、发布前合成树上的完整 `pnpm verify` 与发布清单随发版 PR 办理，通过后按[发布闸门](release-gate.md)发布，npm 读回后把本节改为「已发布」。
- 相对 `v0.8.8`（标签指向 `4b4a203ccd0c61faa642bf2340df2e10a98a9bb8`，即 #1108 的 0.8.8 回并提交）之后合入 `next/0.8` 的 75 个 PR（截点 `31a2024d`）：用 `git log --first-parent --merges v0.8.8..31a2024d` 逐个核对，没有直接提交；起草之后又合入 2 个并已补入：#1183（`2715ac3a`，2026-12-07T20:44+01:00）与 #1182（`5d008ddf`，2026-12-07T21:00+01:00），共 77 个，完整列表见本节末尾。#1185、#1187 在截点之内，本来就在 75 个里。
- **未收进本节**：#1191（#1169 合并后的两处缺口）仍是 Draft，合入后在「修复」补一行（已留占位）。

### 升级注意

- **结构化同意默认开（#967 S1，#1139）**：`superagentStructuredConsent` 默认值由 `false` 改为 `true`，配置接线由 `=== true` 改为 `!== false`。未写该项的宿主升级后，`superagent_blueprint_apply`、`superagent_issue_file`、`superagent_rules_apply`、`a2a_member_rules_apply` 四个入口只认浏览器属主在 `/__dsh_a2a/superagent/consent` 上的点击，普通对话回复不再放行；升级前已在等待的提案，在提出会话再次调用执行（会被拒为 `not-confirmed`）后出现在确认面上，属主确认后即可执行。确认记录落盘在 `<dsh-home>/a2a/superagent/consent.json`，重启后仍在；重启时正在执行的记录恢复为“结果不明”，不会重放。**没有浏览器属主入口的宿主**（例如只经 CLI/委托操作）须在配置里显式写 `superagentStructuredConsent: false` 回退到旧的时间戳闸门；旧路径保留一个版本，之后再定。**更正**：这一条原先写在 0.8.8 一节里，但 `v0.8.8` 标签上该默认值仍是 `false`（#1139 在标签之后才合入），所以它属于本版，已从 0.8.8 一节移到这里。
- **CLI `report` 别名退役（#282，#1167）**：`a2a-net report` 不再执行，改回提示「retired command "report": use "a2a tell-host <message…>"」；`tell-host` 的线格式和行为不变。依赖旧别名的脚本需改用 `tell-host`。
- **成员停手注闸（#1125，#1126、#1170）**：成员持有的开放工单上若有尚未确认、仍可读的宿主 `[决策卡停手注]`，宿主在其工具调用前拒绝非豁免的执行/写入类工具（成员与它的子代理都一样），并附原文提示；`a2a_ticket_read`、`a2a_ticket_report`、`a2a_ticket_ack`、`a2a_ticket_handback`、`a2a_whoami` 仍可调用。成员用 `a2a_ticket_read`（`kind: 'card'`，带 `card_id`）读到对应卡后才算确认；也可以改用 `a2a_ticket_report` 报 `dropped`、`blocked` 或 `failed`（该工具在豁免清单内；报 `ready` 仍会被拒，错误码 `card-notice-unread`）。
- **派单卡多一段「近期评分」（#1168）**：成员下一张派单卡会附它自己最近 3 件已评分交付的分数、评分人类别、返工次数和理由（理由截到 120 字，整段不超过 600 字，不显示队分与权重），末尾逐字附属主定的评分口径。内容中英混排，会进成员的提示词。
- **origin-claim 对非 ASCII 的宿主队名在签名处就拒绝（#64，#1158）**：此前 `X-A2A-Caller` 放进请求头时 `fetch` 抛 `TypeError`，请求发不出去且看不出原因；现在签名时带码拒绝（`ORIGIN_CLAIM_CALLER_NOT_ASCII`）。**没有放宽**形状正则，也没有改线上编码；中文队名的支持另开设计票。
- **开发环境钉 Node 24.22.1（#1140）**：仓库新增 `.node-version`，并更新了仓库布局检查，没有改运行时代码，只影响本仓开发与 CI。
- **常驻团队角色提示段的准入收紧（#961 S2，#1107）**：仅在 `superagentTeamRoleInPrompt: true` 时有效。此前派单卡凭这一个开关就去掉角色/规则/调度行；现在只对宿主此刻能渲染出常驻段的会话去掉，渲染不出来（开关关、没有团队、没有该角色、渲染抛错）时仍保留。默认关闭的宿主不受影响。

### 能力与行为变化

- **统一拒绝码与「下一步」（#282 S1/S2）**：HTTP 面的每个拒绝都带 `code` 和一个具体的 `next`，不含令牌、路径或主机。本版补齐 wire（#1104）、superagent（#1119）、consent（#1130）、node-ops（#1149）、session-log（#1161）、request-recovery（#1172）六个面；#1166 在 `whoami` 与失败诊断里带出 `<zone>/canvas/<name>@<fp8>` 这种属主限定的画布 id；#1141 把回执 outbox 的 `teamScope` 读取统一到热更新的 `ownerTeamScopeRouting`；#1132、#1110 钉住拒绝码契约与热网络键的读取方式。
- **网络医生（#838、#952）**：#1103 单受众 `network.audience.add/remove` 与蓝图 `targetHost`；#1133 由已验证的发现生成建议蓝图片段；#1138 补上凭据 URL、重复写法与 32 个操作上限的缺口；#1146 在向对端下发网络变更之前读它的卡，判断对端会不会热加载、会不会拒绝指向别台主机的蓝图（旧于 0.8.5 的对端只在启动时读网络键，不再被报成「已生效」）；#1150 新增只读命令 `a2a-net doctor [--peer <url>] [--json]`；#1106 在 `GET /__dsh_a2a/net-doctor` 加 `pairing` 段，只读盘点手写 peer 链接；#1165 是已签名的成对蓝图对象（签名、验证、本机那一半），**纯函数，未接任何入口**。
- **渐进披露分派器（#909）**：#1129 S1 `blueprint` 试点适配层与 21 个 staffing op 的逐项帮助；#1137 S2 `ticket` 六个动作；#1162 S3a 只读的 `self`/`network` 动作。**都未接线、默认不改变现有工具注册、描述与行为**。
- **构建与属主确认（#903、#852）**：#1105 SDK 的 `builder.read` / `builder.request`；#1113 `a2a-net user builder plan <planId>`，只读汇总一份计划在各节点的蓝图；#1116 P0 编制卡（只有浏览器属主能批、批准后只执行一次），#1121 钉住真实节点上的撤回联动、规则修订与过期接线；#1109 为 builder 蓝图的常设授权做只读预览；#1115 同一提案会话的待确认项合成一组、逐项同意；#1118 属主决定后向提案会话追加一条宿主标记的提示（只是通知，不是同意）。
- **用户 CLI（#951、#929、#924、#64）**：#1131 `user session state` 与 `user session prompt --wake`；#1159 `user session release arm / withdraw / list`；#1157 `user answer` 在问题需要填写选项时把选项列出来；#1124 `user watch` 显示 `idleSweep` 状态（`NOTE idle-sweep-off/on`）并重试瞬时读失败；#1120 只读的 `a2a user window`，对每个节点各发一次 GET 并按设计页判据给出整舰队的 originClaim 关窗判定，不改任何默认值。
- **观察者读队友近况（#931）**：#1111 转录读面的受限投影（轮次号、消息来源、工具错误，失败即拒）；#1135 观察者上下文读核心；#1173 把它接到 `a2a_ticket_read` 的 `kind: 'context'`，只有本宿主的观察者能读本宿主 router 或成员的近期轮次。
- **决策卡状态与推送（#1125、#1147）**：#1126 成员只读的决策卡状态（`kind: 'card'`），卡新增 `supersededBy`、`supersedes`、`relatedTicketId`；#1170 决策卡搜索与 `cardNotices` 视图；#1148 助理席位提的卡也走决策推送，信封多可选字段 `proposer_kind` 与 `seat_id`（没有就与此前逐键相同）；#1182（#1125 S3）让派单可以用结构化字段绑定决策卡：`superagent_route`（`accept`/`attach`）与 `superagent_split`（`parts[].decision_cards`）接受可选的 `decision_cards`（1 到 16 个已有的团队决策卡 id，不合格的以 `code: 'decision_cards'` 拒绝），绑定持久化在 `executor.json`、工单结束后自动清理；停手注除按 `relatedTicketId` 与工单正文里的卡号匹配外，也按绑定的卡及其取代链投递，所以工单正文不写卡号也收得到。派单卡、`a2a_ticket_read`（`mine`/`ticket`）与 `superagent_read`（`ticket`）在非空时显示 `decisionCards`，为空时输出与此前相同；技能参考 `superagent.md` 补了 `kind=card`、`decision_cards`、`cardNotices`、豁免工具清单与 `card-notice-unread` 的说明。
- **团队状态体量（#990、#1088、#1164）**：#1122 `summary=1` 紧凑工单、`user serve` 转发裁剪与 SDK 团队查询；#1136 状态保留策略：只删能证明已死的 ticket、trigger、decision、outbox 行，一次原子写，**不自动运行**；#1169 `pass()` 热路径不再克隆整个存储，存储只在有变化时才落盘；#1184 给存储克隆、写盘与 `pass()` 耗时加计量（`a2a-net user state --team ID --only storeMeter`），不改行为。
- **转发与账本（#57）**：#1160 转发失败的报错写出目标队所在主机与下一跳（只读，用本机已持有的卡判断，不投递）；#1171 状态面带终身转发行数与 `forwardDirect`。
- **排队与评分（#1142、#965）**：#1144 同一工单在成员队列里只留一张未取走的 Input 卡，取走时合成一张；#1168 见「升级注意」。

### 修复

- #1177：`stop()` 中止 `a2a-net init` 子进程，宿主 dispose 后不会再把 `team-cli` 建回来（此前使完整 `pnpm verify` 偶发 temp-clean 残留）。
- #1183：#1177 只覆盖 `start()`；外发 sender 与 review 路径调 `ensureIdentity()` 不带信号，宿主在首次建身份时被 dispose，`init` 子进程仍会活过 `stop()`。现在 `ensureIdentity` 给每次 `init` 建自己的中止控制器并登记（同时转发调用方的信号），`stop()` 一并中止；两个调用点不用改。不改 `runCli`：`init` 不处理 SIGTERM，收到信号即被终止，不等 `close`。
- #1187：助理席位提卡后换了 preset，卡的后续事件（`decided`、`dropped`）仍照发，沿用提卡时记下的席位标识（此前整条不发，市场那边这张卡会一直停在待办）。
- #1138、#1157、#1158、#1141、#1144：见上。
- #1191：`superagent` 宿主状态存储在 #1164 之后有两处缺口。`outbox.send`/`withdraw` 走的是 `atomic()` 之外的裸 `save`，而 #1164 把落盘改成「只在有变更的 `atomic()` 结束时」，裸 `save` 从此不落盘，崩溃后外发消息会丢；现在裸 `save` 自己落盘，并在状态文件读不出（`loadError`）时先拒绝，不用空数据覆盖待修复的文件。`tickets.forEach()` 把存储内部引用直接交给回调；按属主裁决 `forEach` 保持零拷贝，另加 `forEachCloned()` 给需要隔离的调用方。[#1191](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1191)（合入提交 `dc2a21b6`，在截点之内）

### 文档与测试

- 设计页：#1114、#1117（#64 关窗证据包与翻转流程；#961 S2a 对比窗口、样本数与可接受差异）。
- 新增或补强的测试（不改产品行为）：#1112、#1123、#1127、#1128、#1134、#1143、#1145、#1151、#1152、#1153、#1154、#1155、#1163、#1174、#1175、#1176、#1178、#1179、#1180、#1185。其中 #1180 让六组指定测试在 Windows 上也能跑。
- 其他：#1167（见上）、#1184（见上）。

### 已知限制

- 渐进披露分派器（#909）、成对蓝图对象（#1165）本版只落地代码，未接入默认工具注册或入口。
- 状态保留（#1136）只提供规划与一次原子清理，没有自动触发；是否定期运行另行决定。
- `superagentStructuredConsent` 的旧路径只保留一个版本；之后是否去掉另行决定。
- 本节所列行为多数只有单测与定向测试证据；#965 的现场验收（真实宿主 + HTTP + CLI，18 步）见 issue 评论，成员席位是桩，不含进程级重启。

### 本版全部 PR（新到旧，共 77 个）

- feat(superagent): #1125 S3 structured decision_cards binding and skill docs [#1182](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1182)
- fix(superagent): stop() also aborts init runs started without a signal (outbound sender, review route) [#1183](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1183)
- test(a2a): #1048 gap 2 — a pending row counts once with two same-team sessions (test only) [#1185](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1185)
- fix(superagent): #1147 — a card keeps the assistant seat id it was raised under [#1187](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1187)
- feat(superagent): #1164 slice 1 — meter store clones, writes and pass() time (no behaviour change) [#1184](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1184)
- test: Windows fixture compatibility for six directed suites (#6676b2f0) [#1180](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1180)
- test(superagent): #1173 follow-up — remote-member session not-team, audit at, comment back on toolRoleOf [#1178](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1178)
- fix(superagent): stop() aborts the a2a-net init child so a disposed host cannot recreate team-cli [#1177](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1177)
- test(cli): #1175 follow-up — pin that release withdraw never prints the wake text [#1179](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1179)
- test(cli,ledger): #1171 follow-up — pin the forward block output and forward-count rollback; move forwardTotals above the S4 comment [#1176](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1176)
- feat(superagent): #909 S3a self and read-only network actions on the progressive-disclosure dispatcher [#1162](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1162)
- test(cli): #1159 follow-up — pin that release list never prints the wake text (M8, draft) [#1175](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1175)
- feat(forward): #57 read-only probe — name the target team's host and the next hop in the forward error [#1160](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1160)
- test(superagent): #1169 follow-up — pin outbox-only prune persistence and the end-notice grace window [#1174](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1174)
- feat(superagent): #931 R1c the observer reads a teammate's recent turns through a2a_ticket_read kind context [#1173](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1173)
- feat(ledger): #57 forward probe — lifetime forwarded-row counts and forwardDirect on the state face [#1171](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1171)
- feat(faces): #282 S1 request-recovery face gives each refusal it issues one next step [#1172](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1172)
- feat(superagent): #1125 S2 host stop-hand guard before tool calls & ready reports, cardNotices view, and decision search [#1170](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1170)
- feat(cli): #951 S1b user session release arm, withdraw and list [#1159](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1159)
- feat(net-doctor): #838 Slice 1 T3 — read a peer's live-network and target-host capability from its card [#1146](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1146)
- perf(superagent): #1164 zero-clone pass() hot path and dirty-only store persistence [#1169](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1169)
- feat(canvas): #282 S2 surface @fp8 owner-qualified canvas ids in whoami and failure diagnostics [#1166](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1166)
- chore(cli): #282 retire deprecated 'report' alias in favor of 'tell-host' [#1167](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1167)
- feat(superagent): a member's own recent scores ride on its next assignment card (dsh-prompt-templates#140, draft) [#1168](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1168)
- test(superagent): #967 S1 — a rules proposal without a consent record is registered on apply and runs once confirmed [#1163](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1163)
- feat(pair): #838 Slice 2a — the signed paired-blueprint object (sign, verify, this host's half); pure, wired to nothing [#1165](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1165)
- feat(faces): #282 S1 session-log face gives every refusal a code and one next step [#1161](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1161)
- fix(origin-claim): #64 prerequisite — refuse a host team that cannot be an HTTP header when signing, with a code [#1158](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1158)
- feat(cli): #838 a2a-net doctor — the read-only network doctor on the command line [#1150](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1150)
- fix(cli): #929 user answer lists the options when a question needs input [#1157](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1157)
- test(superagent): observer-context — an answer of exactly CAP bytes is sent whole [#1155](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1155)
- test(superagent): pin redeliver — an Input held while paused goes out once the team resumes [#1153](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1153)
- test(mesh): #125 S7 prep — tests that relied on the observe default now say so [#1154](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1154)
- feat(superagent): #967 S1 structured consent on by default, explicit false keeps the old gate [#1139](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1139)
- test(mesh): #125 S7 prep — a receipt refused on the reconcile query is blocked, never reposted or requeried [#1145](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1145)
- feat(superagent): #1147 decision-push — an assistant seat's card goes too, with the seat's stable id [#1148](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1148)
- feat(faces): #282 S1 node-ops face gives every refusal one next step [#1149](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1149)
- test(superagent): #931 R1b B4 — an answer of exactly CAP + 1 bytes is cut and marked truncated [#1152](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1152)
- test(superagent): #1142 pin the claim-time flush and a held Input across a quiet turn end [#1151](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1151)
- test(mesh): #125 S7 prep — a settlement-refused original receipt is blocked and never resent [#1143](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1143)
- feat(superagent): #931 R1b observer context read core [#1135](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1135)
- fix(scope): unify receipt outbox teamScope reads (#282 S4-T0) [#1141](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1141)
- fix(superagent): #1142 one untaken Input card per ticket in a member's queue [#1144](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1144)
- feat(superagent): #909 S2 ticket pilot on the progressive-disclosure dispatcher [#1137](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1137)
- feat(superagent): #990 team state retention plan and prune [#1136](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1136)
- test(mesh): #125 S7 prep — rows enforce left owed, after rolling back to observe [#1134](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1134)
- feat(faces): #282 S1 consent face gives every refusal one next step [#1130](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1130)
- chore: pin Node 24.22.1 in .node-version [#1140](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1140)
- fix(net-doctor): #838 close #1133's known gaps — credential URLs, repeated spellings, 32-op limit [#1138](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1138)
- feat(cli): #951 S1 — user session state and prompt --wake [#1131](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1131)
- feat(net-doctor): #838 Slice 1 T1+T2 — suggested blueprint fragment from verified findings, wrong-host and doctor→fix regressions [#1133](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1133)
- test(282): guard both halves of the refusal-code contract, not just the literal one [#1132](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1132)
- feat(cli): surface idleSweep status and retry transient user watch reads (#924 S2) [#1124](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1124)
- feat(superagent): #909 S1 blueprint pilot progressive-disclosure adapter & L3 21-op help [#1129](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1129)
- feat(faces): #282 S1 superagent face gives every refusal one next step [#1119](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1119)
- feat(superagent): #1088 Slice 2 — summary=1 compact tickets, user serve trimming & SDK team query [#1122](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1122)
- test(superagent): #965 T08 Acceptance 3 — rework resume & non-wake invariants on parked tickets [#1128](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1128)
- test(host-quiet): pin answered/acknowledged ledger exclusions on empty-inbox sessions (#1048 follow-up) [#1127](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1127)
- feat(superagent): member read-only decision card status & holder stop-hand notices (#1125) [#1126](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1126)
- feat(superagent): #903 P1 blueprint card on a real node — withdraw linkage, rule-revision and expiry wiring pinned [#1121](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1121)
- feat(cli): #64 S1 — a2a user window: read-only fleet evidence pack [#1120](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1120)
- test(superagent): #929 answer() refusals — no-question, ended ticket, over-long text [#1123](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1123)
- feat(superagent): #903 P0 blueprint card — browser owner only, executed once [#1116](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1116)
- feat(superagent): #852 option D-2 — tell the proposing session what the owner decided (a note, not consent) [#1118](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1118)
- feat(client): #852 方案 D-1 — 同一会话的待确认项合组、逐项同意 [#1115](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1115)
- docs(design): #961 S2a proposal — comparison window, sample counts, acceptable differences [#1117](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1117)
- feat(wire): add an actionable next step to peer wire-face refusals (Refs #282) [#1104](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1104)
- feat(superagent): #852 B0 — read-only preview of a standing authorization for a builder blueprint [#1109](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1109)
- feat(superagent): #961 S2 — ticket cards keep role and rule lines unless the resident section can be rendered [#1107](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1107)
- feat(cli): #903 user builder plan — read-only roll-up of one plan across nodes [#1113](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1113)
- test(838): guard against destructuring or capturing the hot network keys from config [#1110](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1110)
- docs(design): #64 OriginClaim unbound-window close — evidence pack and flip procedure [#1114](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1114)
- feat(net-doctor): #952 stage 0 — read-only pre-migration inventory of hand-written peer links [#1106](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1106)
- test(952): outbound cards when the team names no approvers (P2) [#1112](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1112)
- feat(transcript): project turn, origin and tool-error provenance (#931 R1a) [#1111](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1111)
- feat(sdk): #903 S1 — scoped builder read and request methods (builder.read / builder.request) [#1105](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1105)
- feat(superagent): #838 slice 1 — single-audience ops, blueprint targetHost, honest hot-load wording [#1103](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1103)

## 0.8.8（发版候选，尚未发布）

- 状态：2026-12-06 切出候选。截点取起草时 `next/0.8` 的最新头 `924009482662bf9f1d28a49542cf9acacd40149d`（2026-12-05T23:41:35Z，#1098 的合并提交）；发版 PR 以分支名 `next/0.8` 为基线，起草期间基线若再前进，差异记在发版 PR，截点不变。发布前在发版 PR 的合成树上完整跑一次 `pnpm verify`，原生退出码与汇总见发版 PR；通过后按[发布闸门](release-gate.md)由 .156 单机打包并发布，npm 读回后把本节改为「已发布」。
- 相对已发布的 `v0.8.7`（`e7c8a85ee9e83f9248cecbed79d50d60fde8e085`）之后合入 `next/0.8` 的 60 个 PR（按祖先关系逐个核对；另有 #1046 把已发布的 0.8.7 `master` 同步回 `next/0.8`，不带来新内容）：#1098、#1095、#1097、#1092、#1089、#1090、#1066、#1087、#1086、#1085、#1084、#1083、#1067、#1043、#1062、#804、#1082、#1081、#1078、#1077、#1068、#1074、#1080、#1050、#1079、#1076、#1075、#1073、#1004、#1072、#1070、#1071、#1069、#1054、#1065、#1064、#1040、#1059、#1058、#1057、#1063、#1053、#1056、#1061、#1055、#1052、#1060、#1047、#1045、#1037、#1036、#1041、#1002、#1039、#1042、#1016、#1018、#1027、#991、#1034。下列条目取 PR 标题原文。

### 能力与行为变化

0.8.8 收进 12-03 晚至 12-05 合入的团队编排、属主确认、用户 CLI、审计留存与诊断改动。其中市场 ygl 试接（#1016）、常驻团队角色提示段（#1041）与结构化确认闸门（#1043）均为显式开启；个人助理预设（#1036）不进团队派单流。

- feat(audit): retention for owner-delegates-audit.jsonl — roll at 50 MiB or 30 days, archive segments [#1095](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1095)
- feat(user): a2aOwnerDelegate service and lessons route for per-seat lesson counts (#951 S6) [#1092](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1092)
- feat(#1088): trim the team state on the host — user state --only / --open-only / --summary-max [#1089](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1089)
- feat(#929): user CLI decide/answer with file inputs and owner card withdrawal (Refs #951) [#1067](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1067)
- feat(superagent): 可选的绑定内容哈希属主结构化确认闸门 [#1043](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1043)
- feat(cli): local loopback a2a-net user serve daemon for registered user nodes (#951 S2) [#1062](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1062)
- feat(presets): ship general a2a-net-ptc collaboration preset [#804](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/804)
- feat(nodes): add refusal code and actionable next guidance on /__dsh_a2a/nodes [#1082](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1082)
- feat(faces/user-sessions): include actionable next on all HTTP refusals (Refs #282) [#1081](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1081)
- feat(superagent): implement #909 S0 progressive-disclosure manifest, ActionIdentity/Journal, and closed dispatcher [#1077](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1077)
- feat(superagent): T08 verifiable delivery slot release, stale-run isolation, and authorized supersede [#1068](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1068)
- feat(builder): add actionable next step to builder-face refusals (Refs #282) [#1080](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1080)
- feat(tools): add member-readable read-only a2a_host_quiet check [#1050](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1050)
- feat(files): add actionable next step to file-channel refusals [#1079](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1079)
- feat(cli): watch team idle and free-seat changes [#1004](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1004)
- perf(superagent): filter before structuredClone on hot JsonRepositories paths [#1072](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1072)
- feat(superagent): add canvas.requester.add and canvas.requester.remove blueprint ops [#1054](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1054)
- feat(builder): expose read-only inventory fields and current values in blueprintDiff [#1040](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1040)
- feat(superagent): 工单 note 加作者字段，executor 按作者渲染 [#1052](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1052)
- feat(owner-delegate): S3 委托审计补动作/目标席位/调用方字段与按委托查询 [#1037](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1037)
- feat(presets): 新增个人助理角色预设 personal-assistant [#1036](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1036)
- feat(superagent): opt-in resident team-role system-prompt section (#961 S1) [#1041](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1041)
- feat(superagent): scope #983 local ticket artifact handoff [#1002](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1002)
- feat(builder): user 范畴蓝图差异读取、哈希绑定评审与撤回 (#903 S3) [#1042](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1042)
- feat(superagent): add opt-in market ygl pilot [#1016](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1016)
- feat(superagent): auditable ticket priority queue, qualified seat designation, and user ticket priority CLI (#965, #929) [#1027](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1027)
- Add owner aggregate diagnostics (#990, 0.8.6) [#991](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/991)
- feat(builder): user-scope builder request, thread, and answer (#903 S2) [#1034](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1034)

### 修复

- fix(audit): never rename a live file over an existing archive segment (#1093 follow-up) [#1098](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1098)
- fix(#990): stream zstd frame headers via fd on large session.v4.jsonl.zstd instead of full-file readFileSync [#1066](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1066)
- fix(superagent): read append-only audit and node-ops JSONL logs via bounded reverse tail [#1074](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1074)
- fix(superagent): wake blocked/failed ticket holder on owner answer note [#1076](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1076)
- fix(superagent): bound A2aReceipts caches and eliminate steady-state clone scans [#1075](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1075)
- fix(superagent): reconcile orphaned running assignments after restart for report and retry [#1070](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1070)
- fix(superagent): unify ticket card matching and clear orphaned needsInput/attention states [#1071](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1071)
- fix(superagent): a member acknowledges a parked ticket by its own trigger, on that ticket [#1060](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1060)
- fix(superagent): bound large session-log tail reads and avoid full-history memory spikes [#1039](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1039)
- fix: retire ticket decision cards and sync owner views [#1018](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1018)

### 文档与设计

- docs(skill): sync the a2a-network reference with a2a_host_quiet and the T08 owner actions [#1090](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1090)
- docs(design): refresh #838 design page status table and baseline [#1087](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1087)
- docs(design): #903 设计提案——问题、方案比较、推荐与待属主决定 [#1086](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1086)
- docs(design): #961 设计提案——问题、方案比较、推荐与待属主决定 [#1085](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1085)
- docs(design): #852 设计提案——问题、方案比较、推荐与待属主决定 [#1084](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1084)
- docs: propose S2 admission for resident team roles [#1069](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1069)
- docs(design): #931 观察者改为团队助理——已合核对与剩余切片设计（含人设提案） [#1064](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1064)
- docs(design): #838 跨主机建联剩余缺口与分片建议（热加载/体检/成对蓝图/自动准入/中继） [#1059](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1059)
- docs(design): A2A 工具面渐进式披露 ADR（单入口、角色 help、兼容与收敛指标） [#1058](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1058)
- docs(builder): 组队顾问属主常设授权设计 (Refs #852) [#1057](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1057)
- docs(design): #952 跨节点配对迁移步骤、已配对免 OriginClaim 取卡条件与 #64 关窗关系 [#1063](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1063)
- docs(design): #57 跨主机直投三方案比较（A 已选，附证据与未收齐的验收） [#1053](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1053)
- docs(design): SDK/user access to node team advisers [#1056](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1056)
- docs(superagent): deliverable.result 写可直接打开的链接或结果要点 [#1055](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1055)

### 测试与验证

- test(cli): make cli-user-state-trim and cli-user-watch run in a fresh checkout [#1097](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1097)
- test(decisions): pin the question generation recorded on withdrawal, incl. the archive copy (Refs #1067) [#1083](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1083)
- test(mesh): add #57 E2 shipped-CLI cross-host direct delivery acceptance suite [#1078](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1078)
- chore(#282): remove retired referralTeamResolution transition switch (S4) [#1073](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1073)
- test(#1044): stabilize remaining 4 timing-sensitive specs under load [#1065](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1065)
- test(superagent): #1013 acceptance — a ticket at person/answer always has a way to be answered (covered by #1018) [#1061](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1061)
- test(#1044): 稳定高负载 verify 下 6 处偶发时序用例（与 #1045 独立无重叠） [#1047](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1047)
- test(#1044): 稳定 gh334 刷盘超时与 superagent-host 同端口重启 ECONNRESET 偶发失败 [#1045](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1045)

### 已知限制

- 多项新能力以显式配置或属主授权为前提（#1016、#1041、#1043），默认行为不变。
- 本版不宣称真实 GUI、跨机现场或生产部署已验证；正式发行与各节点实际部署是两件事，以批准的制品和加载回执为准。

### 发布清单（合入 master 并获批准后）

1. 按[发布闸门](release-gate.md)的现行做法，由 .156（13080 基础设施组）普通 fetch，核对 `origin/master` 和干净检出的 HEAD 等于发布单记录的合并提交。
2. 用 pnpm 11.28.5 安装锁定的开发依赖：`pnpm install --frozen-lockfile`。作用域源配置由发布席在检出内管理。
3. 在同一检出用 `npm pack` 打包，再把刚打出的 tgz 发布至 npmjs 的 `latest`。记录源码提交、环境、文件字节数、SHA-256、SHA-1 和 SRI；按批准的口径处理 Git tag。
4. 公开读回 `latest=0.8.8` 和具体版本的 `dist.shasum`、`dist.integrity`，下载比对该 tgz。核对结果写入单独的「记录已发布」提交。


## 0.8.5（正式版，已发布到 npm 的 `latest` 标签）

- 状态（2026-12-06 按标签与 npmjs 读回核正，改写原「候选」状态）：标签 `v0.8.5` 指向 `e2323e3750e231f66dccc35c5c203adeb8597182`（发版 PR #1015 合入 `master`），打标签时间 `2026-12-03T13:17:57+08:00`。npmjs 发布时间 `2026-12-03T05:23:35.037Z`；`dist.shasum=f41b977a7c27cda72e1305c861dd2a25e5943c81`。GitHub 上没有对应的 Release 条目。原候选说明：切出后对最终候选树完整跑 `pnpm verify:core`（本机评审线），按[发布闸门](release-gate.md)由 .156 单机打包发布。
- 冻结源：功能冻结 `c5bee1953b0d052f5fa620b01892ad47792f99df`；集成为 `next/0.8` 的 `7716ce49738ad8acc9d67c7ac180c9d645f8e12c`（#1009 验证夹具已含）。发布候选把该提交合到 `master`（0.8.4 的 `bf292ddeefa2ff3fddde4765f6c129da1d22dae3`），保留 0.8.3／0.8.4 的正式版文案和历史记录，再改版本号与说明。
- 相对 0.8.4 截点 `7229b9d6` 的 20 个合入 PR：#940、#981、#985、#986、#988、#992、#993、#994、#995、#996、#997、#998、#999、#1000、#1001、#1003、#1005、#1006、#1008、#1009。#1007、#1010、#1011、#991、#1012 与健康提醒退避归 0.8.6，不在本版。

### 能力与行为变化

0.8.5 聚焦团队通信、审批与派工：让收件、拒收和审批状态更清晰，并在拆单失败或回执发送失败时避免重复执行或频繁重发。

### 新增

- 路由器可对无需建票的请求直接回「已完成」及理由；明确忽略仍回拒绝。出站审批可选择已通过链接和准入校验的远端 CLI 收件人。[#981](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/981)
- 经有权人员审批，可向获准队友发起绑定工单、限期七天的定向通信。授权不是通用跨队访问，也不支持远端共享文件。[#986](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/986)
- 出站审批卡可附工作区文件，展示文件名、大小和摘要。审批前不把文件授予对端；拒绝、暂存过期或授权失败时，不发送该请求的内容。[#992](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/992)
- 支持指定网络配置热加载，并提供只读网络诊断与双边链路核对。仅交付 #838 第一批 H＋A，不是全量热加载。[#995](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/995)
- 工单提问卡可按现有规则纳入自动审批。默认仍关闭、来源列表为空；必须显式选择工单来源并启用。[#998](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/998)
- 用户范围 CLI 增加带理由停止工单的入口，沿用宿主已有权限与持久化。[#1001](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1001)
- 观察席提案绑定服务端回执与具名本地审批人，排除本人或同席审批；能力默认关闭，仍需配置等级上限及满足原有约束。[#1005](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1005)

### 修复

- 为失败的待发回执增加可跨重启保存的重试退避，避免每轮频繁发送；保留原回执与最终终止规则。[#940](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/940)
- 远端团队出站请求的确认和结果按原任务关联回程；链路失效或发生变化时保留待回执状态。[#985](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/985)
- 开工前收到的补充消息随派工卡送达，记录送达与阅读时间；工单被停后限制该执行者继续调用业务工具，保留回报和确认入口。[#993](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/993)
- 根工单准入动作执行前须通过浏览器属主身份校验，与其他仅属主操作一致。[#996](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/996)
- 减少普通网页搜索触发凭据访问告警的误报；敏感目标保护不变。[#997](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/997)
- 保存团队附加工具配置时，列出未注册或成员不可用的工具并给出建议；状态与健康面显示有效项和未解析项，不会因此授予额外权限。[#999](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/999)
- 有权审批的用户若选错团队，仍待决定的卡会提示所属团队，不再误显示过期；仅提示，不替用户执行决定。[#1000](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1000)
- 本队接单、拆单和分派可用能唯一识别成员的合法本地句柄；不扩大成员池、观察席或对端权限。[#1003](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1003)
- 发送方卡解释加入名单的实际后果，区分限额与名单相关拒收提示。不改变 observe／auto 策略，也不放宽限额。[#1006](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1006)
- 拆单中途失败会保存清理进度。确认子票及已接收触发项完成清理，并保存解除留置记录后，才回退到父票单独执行；清理结果不明则继续留置，避免父子重复派工。[#1008](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1008)

### 文档／验证

- 同步简化方案文档状态：S1–S3 已交，S4 仍有前提，不是新增运行时能力。[#994](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/994)
- 调整 Linux 超大请求测试夹具，避免进程参数长度限制抢先失败；不改产品体积门，Windows 原跳过项不变。[#988](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/988)
- 修复 Windows 链接工作树布局测试夹具。仅验证基础设施，不是 #936 的产品修复，也不是 Windows 节点安装已通过。[#1009](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1009)

### 已知限制

- 自动审批和观察席裁决不默认开启。具名审批约束绑定的是系统身份，不能据此证明两个会话背后一定是两个不同的人；不改变已有审批、限额和准入规则。
- 拆单清理状态不明时保留留置，不强制启动父票；先沿原工单核清实际状态。这不是任意存储损坏恢复保证。
- 本版不宣称真实 GUI、Windows 节点安装、真实属主配置或跨机现场已验证。正式发行与各节点实际部署是两件事；发布后以批准的制品和加载回执为准。

### 发布清单（合入 master 并获批准后）

1. 按[发布闸门](release-gate.md)的现行做法，由 .156（13080 基础设施组）普通 fetch，核对 `origin/master` 和干净检出的 HEAD 等于发布单记录的合并提交。
2. 用 pnpm 11.28.5 安装锁定的开发依赖：`pnpm install --frozen-lockfile`。当前包无运行时 dependencies。作用域源配置由发布席在检出内管理。
3. 在同一检出用 `npm pack` 打包，再把刚打出的 tgz 发布至 npmjs 的 `latest`。记录源码提交、环境、文件字节数、SHA-256、SHA-1 和 SRI；按批准的口径处理 Git tag。
4. 公开读回 `latest=0.8.5` 和具体版本的 `dist.shasum`、`dist.integrity`，下载比对该 tgz。核对结果写入单独的「记录已发布」提交。

## 0.8.4（正式版，已发布到 npm 的 `latest` 标签）

- 状态（2026-11-27）：标签 `v0.8.4` 指向发布合并提交 `bf292ddeefa2ff3fddde4765f6c129da1d22dae3`（发版 PR #989）。npmjs 发布时间 `2026-11-27T22:03:19Z`，`dist-tags.latest=0.8.4`；`dist.shasum=65612ddde9a24077b9e530ec1a11859cb0dfa752`。GitHub 上只有标签，没有对应的 Release 条目。原发布回执（KB 074431950c）记录：468 个文件，2,457,303 字节，SHA-256 `5a9f3a1c93c352c11bcc16768e535b56c8065105c7b076d9c91badde4d662732`，SRI `sha512-okLx7/ga3djvdoBWm6ga4iZJDSEoot+KWgwrvGQlHjc+0xcBi/b4QD0A3UK7sXTfPiD27rLbvSeyXzrFBW6//A==`，公网 tgz 与本地产物逐字节一致。准备 0.8.5 时未重新下载该制品。
- 相对 0.8.3 截点 `1ace0a76` 的 13 个合入 PR：#958、#959、#957、#964、#966、#963、#962、#974、#975、#977、#979、#970、#982。发版整体验收检查冻结边界、实际合成树、完整 `pnpm verify` 和包入口。

### 能力与行为变化

- **市场侧委托与 SDK（#962、#977、#982）**：属主委托可限定方法与路径，代表某人的声明用于审计和提示来源。委托停单针对当前运行回合，保留待处理队列。发布包提供 `sdk/user` 与 `sdk/wire`，供集成方读取和调用支持相应接口的宿主。
- **会话状态与提示（#963）**：新增会话状态、触发输入、按空闲或时间释放，以及待释放条目查询和撤回。已授权的模型设置入口目前返回 `501 no-model-api`，实际选模延期。
- **观察者决卡（#970，#931 A）**：在属主启用并配置范围后，观察者可按等级、额度和允许的卡片类型作出决定。每次决定留存回执，属主纠正记录不会再次执行原决定。
- **办公室团队和工作量（#957、#974、#975、#979）**：更新总工与观察者提示词，增加办公室成员预设，名册报告 blocked 与 waiting 数量。
- **队伍显示名（#958、#966）**：可设置画布队伍显示名并在名册中返回，路由地址沿用原队名。
- **回归覆盖（#959、#964）**：补实会话接口与转录边界的测试，修复测试中画布显示名通知的防抖收尾。

### 发布清单（合入 master 并获批准后）

1. 按 [发布闸门](release-gate.md) 的现行做法，由 .156（13080 基础设施组）普通 fetch，核对 `origin/master` 和干净检出的 HEAD 等于发布单记录的合并提交。
2. 用 pnpm 11.28.5 安装锁定的开发依赖：`pnpm install --frozen-lockfile`。当前包无运行时 dependencies，有 35 个 devDependencies。发布窗口受 minimum-release-age 限制时，按本文对应章节执行。作用域源配置由发布席在检出内管理。
3. 在同一检出用 `npm pack` 打包，经批准后将该 tgz 发布至 npmjs 的 `latest`。按批准的口径处理 Git tag。记录源码提交、环境、文件字节数、SHA-256、SHA-1 和 SRI。
4. 公开读回 `latest=0.8.4` 和具体版本的 `dist.shasum`、`dist.integrity`，下载比对该 tgz，安装核对 `sdk/user` 的运行时入口与类型声明。核对结果写入单独的「记录已发布」PR，再更新中英文 README 的已发布版本表述。

## 0.8.3（正式版候选，未发布、未打标签）

- 状态（2026-11-26，候选）：发版 PR 待非作者整体验收与合入；合入并由 13080 基础设施组发布到 npm 的 `latest` 后，另起一次「记录已发布」提交（版本、发布时间、40 位提交、shasum、integrity、sha256、字节数与读回结果），不在本节提前写成已发布。发布按[发布闸门](release-gate.md)「现行做法」：由 .156 核对 `origin/master` 等于合并提交，在同一干净检出上打包并发布刚打的 tgz；别处不打发布用的包，不传 tgz。
- 基线（截点）：master `5e550134`（0.8.2，#928 记录已发布的合并提交）合入 next/0.8 `1ace0a76`（#955 的合并提交，开工时 next/0.8 的头）。相对 0.8.2 的截点 next/0.8 `9468e4a2` 合入 17 个 PR：#926、#927、#930、#937、#938、#939、#935、#941、#944、#946、#943、#948、#949、#947、#950、#954、#955。
- **本版不含 #957（人设少一步）与 #958（画布显示名）**：属主定 18:00Z 前获非作者评审 PASS 并合入 next/0.8 才带上，否则留给 0.8.4；写本节时两者都还没有评审结论、未合入。若截点前有变化，发版 PR 会重新合入 next/0.8 并改写本条与基线，不带未评审的内容。
- 评审：上面 17 个 PR 各有非作者在其**合入头**上的 PASS，PASS 只适用这个头。其中 #937（`fbb4c130`）、#938（`05b30f31`）、#935（`73ed89c5`）、#944（`ad143b26`）、#943（`f8424212`）、#947（`4a3156ba`）经过较早头的 FAIL 后修复并复评通过；较早头的 FAIL 记录不改。其余 11 个（#926 `69f611bb`、#927 `0369a424`、#930 `9104ab92`、#939 `93856c06`、#941 `2e246e11`、#946 `53091ff4`、#948 `5133d301`、#949 `82df2cf7`、#950 `e60a045e`、#954 `31a8669d`、#955 `4d3bcc6f`）一次通过。没有豁免评审的 PR。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)。本版新增的宿主记录（终端配对的待处理记录、`user sessions` 的审计行与幂等记忆等）回退到 0.8.2 时如何处理，没有单独验证。
- **行为变化，升级时先看**：（1）凭据审计卡只对实际读取、送出、复制受保护凭据文件，带 Authorization 或 x-api-key 的实际请求，以及读取其他会话的凭据出卡，其余只记录不出卡（#947、#955）；（2）`a2a-net user sessions / session read / session prompt` 三条新路由需要控制密钥加属主证明，控制密钥单独 401（#954）；对在线已加入会话的插话以 `a2a-owner-proxy` 来源送入，该会话里 `node_update_self` 进复核队列而不直接生效；（3）决策卡的选项有稳定的编号，可按文字、编号 `o2` 或序号决定（#935）；（4）`user answer` 答复回报卡号并支持 `--option`（#946）。

### 新功能

- **终端配对属主代理凭证（#939，#933）**：`a2a-net user pair` 设备码式配对，批准后才签发，令牌只在领取时给一次。
- **user 范畴的会话读与插话（#954，#951 S1）**：`user sessions` 列会话（已加入、在线、归档、角色、状态、排队条数）、`user session read` 分页读转录、`user session prompt` 对在线已加入会话 steer 或排队一行；先审计后投递，审计写不进去不投递；请求带 `--request-id` 可安全重试。
- **决策卡选项的稳定编号（#935，#923）**；**`user answer` 带填写项的问题卡可答、回报卡号（#946，#929 缺口 1）**；**`user request status <trigger>` 只读看一个请求变成了什么（#949，#929 缺口 2）**。
- **凭据审计收窄（#947，#895）及后续（#955）**：只对实际读取、送出、复制出卡；命令替换里带引号的右括号不再提前结束扫描，备注类工具的 `files` 里的受保护路径按实际送出出卡。
- **文件通道只认授权（#926，#849 在 next/0.8 上的重做）与拒绝分级的授权一致性（#927，#855）**。

### 修复

- **角色制团队的拆单不再被父单的 member 校验拒绝（#930，#921）**：拆单的协调父单跳过受理时的成员守卫（另见 issue #956）。
- **节点升级与回退保持 profile 的依赖声明与锁文件同步（#937，#936）**。
- **对已不在待决的卡做决定，回答它去了哪里（#938，#934）**。
- **Windows 上隐藏控制台子进程（#948，#942）**。

### 文档与测试

- 技能与参考：观察者卡片组与节点运维声明同步（#944）；区分已发布的 user 命令与 next 上的命令（#943）；终端配对注释说明代理在领取时签发（#941）。
- 测试：user request status 的规格真写回报并比对前后宿主状态（#950）。

### 已知限制（本版不含修复）

- #954 评审记下的 6 条非阻断：防路径穿越读路由、request_id 边界、列表上限等测试缺口与两处小修，另有 PR 跟进，未在本版。
- #955 评审记下的 4 条非阻断：三处测试缺口；命令替换里 case 语句 pattern 的右括号与四层以上嵌套仍可能漏卡（与 0.8.2 相同，不是回退）；备注工具 files 字段按文本规则匹配，示例文件与公钥证书名可能出卡（保守方向）；命令替换内的反引号与 # 注释不识别。
- 节点装机后的两条真实调用验证（只读查看含令牌的工作树文件只记录不出卡；带 Authorization 的 curl 出卡）、跨主机的 user sessions 实测与座席界面对 `a2a-owner-proxy` 来源的渲染，都还没做。

### 发布清单（交 13080 基础设施组，合入 master 后）

1. 发布单写明合并提交；.156 核 `git rev-parse origin/master` 等于它，干净检出后 `git rev-parse HEAD` 一致、工作树干净，否则停下回报。
2. **干净检出所需的依赖是冻结的开发依赖**：本包 `dependencies` 为空，35 个 `devDependencies` 全由 `pnpm-lock.yaml` 冻结。用 pnpm@11.28.5 执行 `pnpm install --frozen-lockfile`，**不带位置参数**（不写包名，不 `pnpm add`），再 `npm pack`；窗口期内被 minimum-release-age 拦时带 `--config.minimum-release-age=0`，见本文「minimumReleaseAge × 锁重生成发布窗口」。
3. **带作用域的包源用项目级 `.npmrc`**（检出根目录里的那一份，已被 `.gitignore` 忽略，不提交；不要靠用户级配置）。该文件里的源地址与凭据由 13080 自己持有，不在本 PR 里：UNKNOWN，待 .156 核对。
4. 在同一检出上发布刚打的 tgz（文件，不是目录）到 `latest`，发布后读回 `dist.shasum`、`dist.integrity`，与刚打的 tgz 比对，另起「记录已发布」提交。目标：2026-11-26 当天发到 npm `latest`，11-27 上午装到各节点。

## 0.8.2（正式版，已发布到 npm 的 latest 标签）

- 状态（2026-11-25，记录已发布）：2026-11-25T17:03:07.230Z 发布到 npmjs，dist-tag 为 `latest`（`preview` 仍是 0.8.1-preview.29）。发版 PR #919 于 2026-11-25T15:36:15Z 合入 master，合并提交 `5465acecb8312f5c38c2bf80fd82a9110df0879e`（父提交 `41517214`、`aaa1d623`，树与受评头 `aaa1d623` 相同），按[发布闸门](release-gate.md)「现行做法」（#915）由 .156（13080 基础设施组）在合入后独立打包发布。未打标签。
- registry 读回（2026-11-25）：shasum `b8e07bce431cbbf27130d997d93769b7101d0f65`，integrity `sha512-aZHYVYSY5dPmV1mhasP4hd1/mZ6cUmlzPL/TwRh2ABFgwxFsZBGnN+qpI0MMJY50TNAYM/TfVVTOs/GapC6oxg==`，445 个文件，解包后 6,153,023 字节。从 registry 下载的 tgz 为 2,373,642 字节，sha256 `f81a873d81ee242e40109f15ee2e9fd464dd1b2803b83507abc8bd832e6ee2f1`，sha1 与上面的 shasum 一致。
- **UNKNOWN，待 .156 发布记录补上**：npm 元数据不带 `gitHead`，registry 本身证明不了包打自哪个提交；.156 核对的 `origin/master` 提交、刚打 tgz 的 sha256 与字节数、node 与 pnpm 版本、操作系统，以及发布前后与刚打 tgz 的比对结果，本记录写时尚未收到。
- 原候选状态（保留作记录）：候选，未发布、未打标签。属主 2026-11-25 定：发版后装到 10088 采集队，再打开空闲巡查与观察者投卡。发布按[发布闸门](release-gate.md)「现行做法」（#915）：发版 PR 合入 master 后，由 .156（13080 基础设施组）核对 `origin/master` 等于合并提交，在同一干净检出上 `npm pack` 并发布刚打的 tgz 到 `latest`，发布后单独提交「记录已发布」。别处不打发布用的包，不传 tgz。
- 基线（截点）：master `679bd2f9`（0.8.1，#912 的合并提交）合入 next/0.8 `9468e4a2`（#917 的合并提交）。相对 0.8.1 的截点 next/0.8 `0e8fca4a` 合入 12 个 PR：#904、#905、#906、#907、#908、#910、#911（随 #913 合入）、#913、#914、#915、#916、#917。#914 已随 0.8.1 发布（#912 纳入），这里只是 next/0.8 上的同一修复。
- 评审：#904、#905、#914、#916、#917 各有非作者在其合入头上的 PASS。#906、#907、#908、#910 原合入提交（`cbbcf483`、`ddcb49b4`、`881fd3f5`、`f578d26b`）的发版前补评审为 FAIL，记录不改；相关问题由 #913（含 #911）的前向修复逐项闭合，最终组合头 `73f91ad6` 经非作者复评 PASS，该 PASS 只适用这个组合头。#915 只把属主对发版流程的原话写进发布闸门，属主决策卡豁免补评审。
- **空闲巡查（`idleSweep`）与观察者投卡（`observerCast`）默认关闭。** 两项都是团队设置，不打开时行为与 0.8.1 相同；由属主在各队设置里按需打开（规则改动，需属主证明）。
- **观察者投卡的排队、触发与释放依赖 dsh-prompt-templates 的新版本。** queue、trigger、release 需要插件声明对应能力并带 origin 与按会话日志确认送达（dsh-prompt-templates #86–#89，#89 合入其 master `8e34eb40`）。准备本版时 npm 上该插件的 `latest` 是 0.24.0，发布于 #89 合入之前。配旧插件时只有直接插入（insert）可用，queue、trigger、release 会被拒绝，不报成功。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)。本版新增的宿主记录（投卡队列与释放状态、定制卡登记）在回退到 0.8.1 时如何处理，没有单独验证。

### 新功能

- **观察者投卡必带依据，`a2a_card_queue` 查看与撤回，库卡与工坊卡分开（#907，#902 S1）。**
- **观察者定制卡 `a2a_card_draft` 与按 `for` 名单投卡（#908，#902 S2）。**
- **投卡的触发与释放（#910，#902 S3）**：工单阶段、空闲时长、定时三种条件，过期与上限，每分钟检查一次。
- **属主面板「待投卡」与按成员停用投卡（#911，#902 S4，随 #913 合入）。**
- **user 范畴只读直达组队顾问（#906，#903 S1）**：`/__dsh_a2a/superagent/builder` 的清单与组队顾问会话，`a2a-net user builder`。

### 修复

- **#902、#906 发版前补评审阻断项的前向修复（#913）**：依据只认本队工单或本队触发记录，未知事件拒绝；队列行带 origin 归属，无 origin 与外队的行在团队面不列、不撤；定制卡记录绑定作者，跨存储写入先落 pending、可恢复；旧插件未声明 queue 时拒绝新方式；挂起与撤回检查写盘，释放按 origin 精确对账，只有明确查无才投，不确定的不重投；跨节点清单逐节点报原因，未加载的组队顾问照样列出；停用回执列出撤回数与未撤回的行。属主设置与撤回接受有效的属主代理并逐次审计（属主「代理也可以」）。

### 文档与测试

- README 中英文写明节点卡有效期上下限与启动拒绝（#904）。
- 发布闸门「现行做法」：.156 独立构建打包发布，只核远程主分支 git hash（#915）。
- superagent 四角色人设改为先写动作和可走的路，边界原样保留（#917）。
- 测试：变异运行器退出时的超时清理（#905）；同版本同毫秒两次替换保留两份备份（#916）。

## 0.8.1（正式版，已发布到 npm 的 latest 标签）

- 状态（2026-11-25，记录已发布）：2026-11-25T10:46:28.829Z 发布到 npmjs，dist-tag 为 `latest`（`preview` 仍是 0.8.1-preview.29）。发版 PR #912 于 2026-11-25T10:25:12Z 合入 master，合并提交 `679bd2f9768929bb376e736368b25ca0b27937b6`（父提交 `5e2ab4ab`、`95915c35`），按[发布闸门](release-gate.md)「现行做法」（#915）由 .156（13080 基础设施组）在合入后独立打包发布。未打标签。
- registry 读回（2026-11-25）：shasum `f341a5e41517f0daf0530257aaffa38ce751c5ac`，integrity `sha512-/8RwWnmelmVM3dVUdlxC14f5gMeVmzjAJNdDcmn1pNlBJJR0e39kv9EFGYuhGvRJAXjdRycj5do86+NBhSTUzQ==`，441 个文件，解包后 6,059,638 字节。
- **UNKNOWN，待 .156 发布记录补上**：npm 元数据不带 `gitHead`，registry 本身证明不了包打自哪个提交；.156 核对的 `origin/master` 提交、刚打 tgz 的 sha256 与字节数、node 与 pnpm 版本、操作系统，以及发布前后与刚打 tgz 的比对结果，本记录写时尚未收到。按现行做法，别处打的包（含发版评审时的参考包）字节与发布件不同属预期，不拿来比对。
- 原候选状态（保留作记录）：发版 PR 准备时为候选，未发布、未打标签；属主 2026-11-25 定发布到 `latest`。
- **0.8.1-preview.30 没有发布**：属主 2026-11-24 定，不再单独发 preview.30，统一收口后直接发 0.8.1 正式版。下面 preview.30 一节的内容全部包含在本版里，那一节保留作记录。
- 基线（截点）：master `5e2ab4ab`（preview.30 候选 #867 的合并提交）合入 next/0.8 `0e8fca4a`（#897 的合并提交，开工时 next/0.8 的头）。相对 preview.30 的基线 next/0.8 `1dead7d2` 合入 30 个 PR（131 个提交，含合并提交）：#807、#811、#865、#866、#868、#869、#870、#871、#872、#873、#875、#876、#878、#879、#880、#882、#883、#884、#885、#887、#889、#891、#892、#893、#894、#896、#897、#898、#899、#901。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md) 的「0.8.1 补充」。

### 新功能

- **决策卡的选项级必填输入（#892，#888 v3 第一阶段）**：选项可以要求属主填写文字或附文件后才算决定；未填齐的回答被拒，问题保留。
- **总工与观察者决策卡的自动采纳（#894，#888 v3 D5a），默认关闭**：属主在设置里打开后，宿主按等级、来源、等待时间与每小时上限自动采纳推荐项，并写明不是属主本人。成员在工单里的提问不在本版（D5b 待后续）。
- **ygl-trees 单一工具 `mcp__ygl__trees`（#897）**：每个角色都有 `trees`；总工的 `trees` 调用只放 `help` 与旧 `mcp__ygl__read` 的读路由，成员与观察者不收窄；旧的四个工具名保留一版。派单卡在会话有 `trees` 时按它写步骤，否则不变。需要含 `trees` 的 ygl-trees（ygl-trees PR #311 之后）；未装新版时一切照旧。
- **出站结果闭环与审计（#882、#889、#891，#881 v2 两片）**：出站请求只认终态回执，并在工单写备注；记录已验证的出站结果，按角色给 `outbound_result` 状态；默认拒绝策略下先审计再投递，受限会话与转述、`/a2a/log` 出口封堵。
- **评审请求的任务号与路由（#885，issue #877）**：评审请求在发送前落任务号，并用团队身份经 `--task` 路由。
- **评审结论只认结构化行（#876，#874 第一阶段）**：回执正文里一行 `verdict: PASS|FAIL head: <完整提交>` 才算结论，绑定完整头；发送前先落记录，重启不重派。已知限制见设计文档 D6（#878）。
- **组队顾问蓝图的 `session.title.set`（#880、#883）**：只改宿主会话列表的显示标题。
- **组队顾问的只读 skill 入口（#896，#83 后续）**。
- **节点运维（#898、#899）**：`/__dsh_a2a/node-ops` 与 `a2a-net user node`，凭属主代理凭证在节点上升级本插件、回滚、重启。发版前补评审在 #898 复现两项 P1，已按属主决定 A 由 #914 修复并经非作者复评 PASS 后合入本发版分支：解包前逐条检查 tarball 条目（只许 package/ 下的普通文件与目录，拒符号链接与硬链接），`version` 只许一个安全段，备份目录不会落到 backups/ 之外，同毫秒两次替换保留两份备份。

### 修复

- **Windows 上 ygl MCP 不再为每个团队会话弹 cmd 窗口（#901，修 #900）**：宿主解析到 ygl-trees 入口脚本时用 node 直接启动；解析不到时照旧走 cmd。
- **回执行带台账的正向结论（#884）**：被拒或未结清的回执不再签为已结清。
- **节点卡拉取遇陈旧连接重试一次（#887，#362）**。
- **凭据卡停单只停该会话实际持有的工作（#865）**；拆单指名被排除成员时不记成员并报告（#870、#875）。
- **布局检查只接受 Git 校验过的工作树指针（#873、#879）**。
- 文档与隐私：发布文件中的示例地址改为 RFC 5737 文档地址（#871）；当前文档中的主机标签与本机账号路径换成占位符（#869）；编制设计状态（#807、#872）。
- 测试：#811、#866、#868、#875、#879、#893、#899（补评审留下的测试缺口）。

## 0.8.1-preview.30（预览版，候选，未发布）

- 状态（2026-11-23）：候选，未发布、未打标签。候选提交与包的 sha256／sha1 在发版 PR 中钉定；合入 master、打标签 `v0.8.1-preview.30` 与发布到 npm 的 `preview` 标签各需属主另行决定，本席不做。发布时按 [发布闸门](release-gate.md)（#840）直接发布钉定的 tgz 文件本身，不在本地重新打包；发布后按本文开头（#569）的规定单独提交「记录已发布」。
- 本版由观察者 2026-11-23 发起准备：只发布到 npm 的 `preview` 标签，`latest` 保持 0.7.0。发版与本机、13080 升级插件并重启是两件事，后者由属主指定的观察者核对状态面。
- 基线（截点，按观察者裁定写定后冻结）：master `b4ae39d7`（preview.29 之后合入的 #847）合入 next/0.8 `1dead7d23b6606e0bec3adf5c9fe357bbe269031`（#864 的合并提交，开工时 next/0.8 的头）。相对 preview.29 的标签提交 `71cc5fcf` 合入 24 个 PR（98 个提交，含合并提交）：#806、#815、#831、#834、#835、#836、#839、#840、#841、#842、#845、#846、#848、#850、#851、#853、#857、#858、#859、#860、#861、#862、#863、#864。截点之后才合入 next/0.8 的提交一律不收，留给 preview.31（截点时仍在评审的 #865 凭据卡停单按实际绑定、#866 回执放行接线测试即属此类）。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md) 的「preview.30 补充」。

### 新功能

#### 已准入任务的回执免发送方 team-scope（#853，上限 #859）

- CLI 身份的 home 宿主转发回执时，若同时满足：消息解析为回执；本宿主台账有这张任务的入账行且仍欠着；欠它的正是发送方；发往入账行记录的回执目标（含 `@<fp8>` 精确比对）；消息只含回执本身（至多两行、无附件）；传输编号与回执相符——就不再由发送方的 team-scope 重判。其余一切照旧由 team-scope 判（默认拒）。
- 上限：确认一次；每个欠单的不同 attention 问题至多 `receiptBypassAttentionMax` 个（默认 20，#859）；进度至多 `receiptBypassProgressMax` 条（默认 20），两条间隔不短于 `receiptBypassProgressIntervalMs`（默认 60000）。已放行的同一条回执重发是同一条回执。超出的按 team-scope 判并记告警。三个键各自独立：`receiptBypassProgressMax` 为 `0` 时进度回执一条都不免检，`receiptBypassAttentionMax` 为 `0` 时 attention 回执一条都不免检；`receiptBypassProgressIntervalMs` 为 `0` 时取消间隔限制（条数仍限），取极大值则首条之后的进度都不再免检。只有非有限或负值回落默认；两个上限取极大的有限值等于不限。把两个上限设为 `0` 只收回进度与 attention 的免检，确认与结果回执仍按上述条件放行，不是关闭整个放行。

#### 总工与组队顾问可以闭合自己的体会与自查轮次（#864）

- `lesson_write`、`lesson_none`、`lesson_keep`、`lesson_timeline`、`lesson_type_propose`、`selfcheck_write`、`selfcheck_conclude` 进入总工与组队顾问的工具名单。七个工具都只作用于调用会话本身（会话号取自调用方，不接受会话号、路径或命令），新体会类型只到待批。不算团队专属工具，非团队会话与成员、观察者照旧。工具本身由 dsh-prompt-templates 提供，没有它就没有这些工具。

#### 其他

- **变异运行器（#857、#863）**：`scripts/mutation-run.mjs`（`pnpm mutate`）及其测试与说明，评审用；不在发布包内。

### 修复

- **转发的回执只在确实发出后才结清（#853）**：此前转发失败也可能提前结清欠单。没发出去时会释放这条回执的传输编号，重试不再被当成已失败的重放丢掉；发送回执失败时立即报健康错误并保留重试，重试成功后告警清除，24 小时规则不变。
- **结清证明跨归档轮转保留（#806，修 #805）**：已结清的任务被挤出 64 条归档后，不再被当成未跟踪的新投递；此前 64 次归档轮转后，新出站活会在发出前被拒。重放与重新跟踪被拒（`terminal; no replay`）。
- **恢复许可的到期取同一次时钟（#815，修 #782 的一个确定成因）**：许可的签发与到期各取一次时钟时，差 1 ms 就签出 3600001 ms 的许可，被读取侧判为损坏，`/a2a/query` 答 unknown-task。
- **节点卡有效期无效值拒绝启动（#839）与上限（#850）**：见下「行为变化」。
- **成员名显示（#846、#851、#861）**：健康提示与团队横幅写成员的席位名或会话标题，不只是短 id；所有显示成员名的地方统一清洗（换行、制表符变空格，去掉控制符、双向控制符与零宽字符，至多 120 字符），清洗后为空就显示 id；去重键仍是 session id。
- 文档：发布闸门写明直接发布钉定 tgz、不在本地重打包（#840）。
- **发布包里的示例地址（发版评审 R4，属主决定）**：`nexus-stage/scripts/mockhost.py` 的演示数据与两处注释（`nexus-stage/src/planning-card-text.ts`、`src/config.ts` 进入 `lib/types/config.d.ts`）原用私网地址形式的字符串，本版改为 RFC 5737 文档保留地址（192.0.2.x、198.51.100.x）；这是发版分支上的改动，同样的改动另行回灌 next/0.8。
- 测试：#831、#834、#835、#836、#841、#842、#845、#848、#858、#860、#862（补评审留下的测试缺口；#835 去掉全量 verify 里的 TimeoutNaNWarning）。

### 行为变化与升级注意

- **节点卡有效期 `cardTtlMs` 越界时 a2a 插件拒绝启动（#839、#850）**：只接受 100 至 8_589_934_591 ms（约 99.4 天）之间的整数毫秒。缺失、非数字、小数、0、负数、小于 100，或大于 8_589_934_591（此时每 TTL/4 一次的重签定时器会溢出成每毫秒一次）时，启动报错并点名该键，不截短、不回落 48 小时。走配置 schema 取默认 172800000 的宿主不受影响；手写了这个值的部署升级前先核对。
- **CLI 身份发来的、属于已准入任务的回执更多直接放行（#853、#859）**：上限与开关见上；要让进度与 attention 回执都交回 team-scope，把 `receiptBypassProgressMax` 与 `receiptBypassAttentionMax` 设为 `0`（确认仍放行一次）。超出上限时日志多一条告警。
- **总工与组队顾问多出七个工具（#864）**：要配合含这些工具的 dsh-prompt-templates 才实际可用。
- **按名字指名成员（#861）**：路由与派单也接受清洗后的显示名；两个成员清洗后同名时按名字指名返回「无匹配」，须改用 id，成员列表里会在重名者名字后附 id。
- **持久化（#806）**：台账的投递记录新增可选的终态证明。回退到 preview.29 时旧代码不保留它，已挤出归档的已结清任务可能重新被算进回执保护名额（#806 写明的兼容说明）。升级只防止新的误计数，不会补造升级前没有留下的终态证明：已经卡在回执保护名额里的旧记录不保证随升级或重启自动清掉。

### 本版已披露限制

- **凭据访问审计卡「停掉这个会话的工单」的缺陷在本版仍在**：属主对同一会话第二次选这一项时，可能按指名记录停掉已交给别的成员的工单。修复（#865）在截点之后，留 preview.31。
- 回执放行在 `src/index.ts` 里的审计、告警与配置接线没有行为测试钉住（去掉接线的变异存活，#859 已披露）；补测试的 #866 在截点之后。
- 回执放行的计数在内存里，重启清零；每个欠单各自计数，一个身份欠着 N 个任务时最多放行 20×N 个 attention 问题（#859 评审记下）。
- README 中节点卡有效期的配置行尚未写上下限（已另提）。
- 真实宿主验收未跑（NOT_RUN）：两台宿主间的回执放行与告警、#806 在 13080 上的效果、总工与组队顾问升级后实际调用七个工具。

## 0.8.1-preview.29（预览版，已发布到 npm 的 preview 标签）

- 状态（2026-11-23）：2026-11-23T01:03:53.448Z 由属主发布到 npmjs，dist-tag 为 `preview`，`latest` 仍是 0.7.0。标签 `v0.8.1-preview.29`（注释标签对象 `8eae1514`）指向 `71cc5fcf90d3487f0f08822e3114a20d4b5e0df7`：钉定候选的打包源头，与发版 PR #832 合入 master 的合并提交 `fd04580c` 是同一棵树。标签在发布与读回核对之前打下（按属主裁定保留，不移动、不另打）。
- **读回与钉定值不一致**（按属主裁定如实记录）：registry 读回 shasum `fcaa0800826ea58cdf423e40b79a4706fea14650`、integrity `sha512-AUVNlascNlSElF+wjPunz1KPdo65X+VtPk3kcC/08hjkeOJn0i9wdih7JmhspGy9goTbtgkzqwbhzcZR/whknQ==`、429 个文件；发版 PR #832 钉定的候选 tgz 为 sha1 `7b9a6fbe8c22913341546971f24fa05ff0c4c568`、sha256 `34d09d6c4db5885bb25a970fdfeabc1cafccdcfeb388cde89bdb4f4828e3a259`、integrity `sha512-jP2GrXQFVGlySMZQcz3Y0DH9p4EvgZ/xS1TeOQ3iowV1U1898mRzMs1xpCkwF2zoY6FFGTprwjbDcMYrutqMfQ==`。即发布的不是钉定的那一个文件，没有满足「同一 tgz 先审后发」（[release-gate](release-gate.md)）。
- 内容等价证据（事后补的，不是事前候选审计）：下载已发布的 tgz（sha256 `5c4d6f8fdb820a50ee9e5ae5af0ba28d82491ac1a9ad17443f0039dc709fe004`）与钉定候选分别解包，逐文件比 sha256：429 对 429，差异 0；归档内文件时间戳与 gzip 头也相同。唯一的条目元数据差异是 `cli/a2a.mjs` 的权限：已发布包里为 `0644`，钉定候选里为 `0755`（#833 评审逐项比对 tar 发现）。该文件是包的 `bin.a2a-net`，安装时由包管理器设可执行位，实测不影响使用：从 npm 安装 preview.29，用 npm 11.20.0 本地安装与全局安装、用 pnpm 11.28.5 安装（本机三个 profile），该文件都是 `0755`，`a2a-net version` 都正常输出 `0.8.1-preview.29`（均在 macOS；其他平台、其他包管理器版本、直接解包使用未测）。包本身没有改动，这不是修复。除此之外只有归档字节不同。原因待查：像是发布时重新打了包（例如按目录发布），未确认。按属主裁定不撤回该包（npm 同一版本号不能覆盖重发），照常升级。
- 本版按属主 2026-11-23 决策卡（观察者提出）准备：只发布到 npm 的 `preview` 标签，`latest` 保持 0.7.0。发版与本机、13080 升级插件并重启是两件事，后者由属主指定的观察者核对状态面。
- 基线：master `12eb960a`（preview.28 发版 PR #798 合入）合入 next/0.8 `e1a93c16`。相对 preview.28 的标签提交 `2d5788eb` 合入 17 个 PR（66 个提交，含合并提交）。PR #831（测试补丁）发版时仍在评审，未收入。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md) 的「preview.29 补充」。

### 新功能

#### 组队顾问蓝图（#808 四部分，#801）

- **画布（#809）**：`canvas.create`、`canvas.member.add`（本机会话、带区域的远端会话或 CLI 句柄）、`canvas.member.remove`。加成员与画布路由共用同一套检查（`src/canvas-member-write.ts`）；差异文字写明远端成员会打开跨主机的门。
- **本机网络设置（#817）**：`network.set`（`announce`、`teamScope`、`originClaimUrl`、`originClaimAudiences`）、`network.peer.add/remove`、`network.originClaimByPeer.set`；需重启生效。凭据（`apiKey`、`linkKeys`）与准入（`teamJoinAllowlist`）永不进蓝图。
- **出站审批人、加入本机会话、席位名（#820）**：`team.approvers.set`、`session.join`、`session.seatName.set`。
- **团队的 A2A 设置（#827）**：`team.settings.set` 只接 `sources.a2a`、`progressOff`、`decisionPush`、`reviewer`；其余团队设置（含 `prepare`、`extraTools`、`mcp`）按属主裁定留在工作台 GUI。
- **团队的 GitHub 来源（#801）**：`team.github.set`。
- 以上都只在本机属主（owner-local）下可用、一律等属主确认（`confirm`），市场来源为 `off`；失败时按逆序撤销。

#### 凭据访问审计卡（#823、#825、#828）

- **超时自动「知道了」（#823）**：团队设置 `credentialAckMinutes`（默认 15，`0` 关闭，最多 1440，属规则字段、只能由属主浏览器改）。到时只把凭据访问审计卡记为「知道了」，卡上留审计；DSH 右栏保留 24 小时，属主可改选。
- **另两个选项真执行（#825）**：属主亲手选「停掉这个会话的工单」时，停掉该会话手上开着的工单并以新请求交还总工，该请求（含拆分出的子工单）永不再派给这个会话；选「在团队设置里禁用这个工具」时把触发的工具加进 `blockedTools`。超时与任何 agent（含审批人）都不会触发。
- **可派成员全被排除时的提示（#828）**：排队原因 `all-excluded`，健康提醒与团队横幅（中英）写明请加成员或手动处理；`superagent_assign` 点名被排除的会话改为拒绝（`excluded`）。

#### 其他

- **`a2a-net version` 与全局安装说明（#799）**。

### 修复

- **回执保护容量（#824）**：一天内结清超过 64 个任务后，被挤出归档的已结清任务的投递被算成孤儿、占「回执保护」名额，结清满 128 个即拒收一切新活。现已修：挤出归档时其投递不再计入（映射保留防重）。状态面新增 `receiptCapacity`（计数与占名额清单），`a2a_status` 给计数；拒收文案写明是这一关及其计数（保留原前缀）；新增只认浏览器属主、留审计的 `POST /__dsh_a2a/receipt-capacity/void`，用于作废真正的孤儿投递。
- **属主设置首次写入不再遮住下层 a2a 配置（#813）**：home 层新建 a2a `config` 块时先带上 profile 层已有的键。
- **工作台下拉框不再被状态轮询收起（#803）**。
- 文档：home 层 a2a 覆盖的诊断与恢复（#818）。
- 测试：#822（决策推送随机卡号含 4242 的偶发失败）、#826、#829、#830（补评审留下的测试缺口）。

### 行为变化与升级注意

- **`blockedTools` 现在也封成员的工作工具（#825）**：此前团队设置里写了 `bash`、`edit`、`read` 等成员自带工具时实际不生效；升级后会真的对成员与观察者拒绝并隐藏。团队工具（报告、工单、定时、自身 ygl）与 `run_code` 永不可封，总工不受影响。升级前请检查各团队的 `blockedTools`。
- **凭据访问审计卡 15 分钟后自动「知道了」（#823）**：不想要时把 `credentialAckMinutes` 设为 `0`。
- **`superagent_assign` 对被排除的会话返回 `excluded`（#828）**，不再是 `ok: true`。
- **拒收文案变长（#824）**：以 `receipt-protected capacity is full` 开头的匹配不受影响。

### 本版已披露限制

- **13080 上已有的孤儿投递不会因升级自动释放**（#824 的修复是前瞻性的）：要立即解封，须在 13080 的浏览器里经新入口作废，一次至多 64 个，且须先经属主决策卡；否则等 24 小时保留期逐条释放。
- 被排除的会话没有属主可解除的入口（#828 评审记下，已另提请求）。
- 本版检查期间 `tests/mesh/request-recovery.spec.ts` 有一次负载下的间歇失败（单跑 3/3 通过，重跑全量通过），已另提稳定化请求。
- 真实宿主验收未跑（NOT_RUN）：组队顾问各蓝图操作端到端、凭据卡两选项与排除、13080 的容量作废、#813 在真实 home 层上写入。团队横幅的界面渲染未看。

## 0.8.1-preview.28（预览版，已发布到 npm 的 preview 标签）

- 状态（2026-11-22）：2026-11-22T06:43:09.229Z 由属主发布到 npmjs，dist-tag 为 `preview`，`latest` 仍是 0.7.0。shasum `75ee0813036ca62f269651b549dcb9d9e4bb9bd8`，integrity `sha512-JX1gvu/UK/I6ZaXRkLtevCPkBGK7ZSEQ49Sz5oWKpJmswMwWi323JptIhs/zTFLl26sFaFkYhqscyWjHufeY+Q==`。回读：已发布 tgz 的 425 个文件与 next/0.8 `2d5788ebf7`（发布时的 next/0.8 头，#797 于 06:12:07Z 合入）逐文件 sha256 一致；与本发版 PR 的 master 合并树相比只差 `README.md`、`README_zh.md`（master 上 #768 的版本边界说明未进包）。标签 `v0.8.1-preview.28` 因此指向 `2d5788eb`，不是 master 合并提交。
- 与往常的出入：本版先发布、后补发版 PR 与记录，没有走「同一 tgz 先审后发」的候选流程（[release-provenance](release-provenance.md)）；上面的逐文件回读是事后补的等价性证据，不是事前候选审计。
- 基线：相对已发布的 0.8.1-preview.27（next/0.8 合并基点 `a9cc84fa`）合入 36 个 PR，包括 preview.27 特意未带的 #709。代码门禁：next/0.8 `7e338170` 的树与在 macOS 完整 `pnpm verify` rc=0 的 `8b4ae610` 相同（root 3191 过 / 4 跳，build-layout 4，nexus 610，临时根残留 0）；其后 #797 只改测试。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)；本版的升级注意见下文「行为变化与升级注意」。

### 修复与改进

#### 控制面与宿主

- **反向代理后的浏览器主人（#784，#783）**：未配 `apiKey` 时，经宿主 Connection `admit` 认定的浏览器主人也可访问控制路由，DSH Web 放在 Tailscale Serve、Caddy、nginx 之后可用。插件自身不信任任何代理头，跨站否决照旧，宿主缺该服务时拒绝。
- **配了 `apiKey` 的宿主，侧栏入口恢复（#795，#790）**：浏览器面板的同源请求不带 key，以前被 401，侧栏入口因此静默不出现。现在 `apiKey` 已配时，宿主认定的浏览器主人同样放行；CLI、API 与对端仍须带 key，仅凭 loopback 不够。同时从 `dsh.client.inject` 去掉宿主已删的 `@deepseek-ai/dsh-client-runtime`。
- **Windows 上 a2a 目录只属本人（#786，#731）**：回执日志等敏感文件所在目录设置仅属主可访问的 ACL；状态里新增 `filePrivacy`。
- **宿主同步抛错的唤醒面不再拖垮宿主（#777，#756）**。

#### A2A 投递

- **按对端选择 OriginClaim 声明地址（#789，#787）**：新配置 `originClaimByPeer`，局域网节点与 Tailscale 云中心可同时联通；匹配精确，同一对端的冲突配置整组丢弃，不影响其他对端。
- **未消费的对账提醒按会话设上限（#709）**。
- **CLI `inbox --wait` 等宿主重启或代理 5xx，不再直接退出（#788）**。

#### superagent 团队

- **派单卡投递期间的回合结束不再丢（#755，#751）**：发送前先占位并持久化，异常保留为 `unknown`，重启不重发。
- **成员与观察者默认代码模式（#748）**：宿主提供兼容的 PTC runtime 时走 `run_code`；旧工具接口、不兼容 runtime 或未装执行器时保留原生工具。`programFormat` 只要求非空字符串，兼容 DSH 主干新增的 `scoped-repl`（#796）。
- **组队顾问只读自查与经属主提 issue（#792，#791）**：新增 `a2a_status`/`a2a_tasks`/`a2a_teams` 只读工具；`superagent_issue_propose` 起草，属主在会话里回复后才由宿主用运营者的 `gh` 提交。仍无 shell、无写、无 A2A 发送。
- **派单卡的 ygl 步骤补上技能命中与任务留痕（#794）**。
- **观察者（#753、#754、#759、#761～#767、#779）**：观察者不接工单；健康问题和成员提问先到观察者；观察者可读提示词模板库、向本队会话投卡、做会话空闲巡检；总工与观察者的决策卡推送到市场；异常时的健康回退在重启后保留观察者期限。
- **作业列表读失败时保留回合结束（#752）**。

#### 工作台与文件

- **决策卡进工作台，市场深链落到卡片（#769、#770、#771）**，属主的文件随决策卡一起。
- **文件暂存（#773～#776）**：属主文件留在宿主；重试复用暂存副本，接近 24 小时过期时不复用；去重不再合并不同文件。
- **团队框拖拽走已检查的 root 加入路径（#781，#735）**。

#### 测试

- #780、#785、#793、#797：门禁夹具确定化（不放宽预算），#782 失败时打印阶段、耗时与恢复日志，Windows 满载下的测试稳定。

### 行为变化与升级注意

- **派单卡发送异常不再自动重试（#755）**：异常保留为 `unknown`，需人工核对后显式重试。远程成员的一次网络抖动也会变成需要人处理的失败。`unknown`/`sending` 期间该成员整体被占用（容量大于 1 时也是），是否有意待原作者确认。
- **配了 `apiKey` 时浏览器主人可免 key（#795）**：这是属主 2026-11-21 对控制面契约的裁定，升级后浏览器面板在带 key 的宿主上可用。
- **成员与观察者改用代码模式（#748）**：宿主装有兼容的 PTC 执行器时自动生效，随包 `cordis.patch.yml` 的成员与观察者预设新增挂载。
- **新配置 `originClaimByPeer`（#789）**：默认 `{}`，不配则行为不变。

### 本版已披露限制

- 以下真实环境验收未跑（NOT_RUN），需升级宿主插件后由属主安排：#783 经 Tailscale Serve 从其他设备打开面板；#731 远程 Windows 按 PR #786 的 4 步验收；#790 真实 0.2.2-rc.x 宿主配 `apiKey` 后侧栏入口出现；#791 组队顾问端到端提 issue；#787 Linux 上「第二回环地址」测试分支与真实云中心联调；#796 要等 DSH 发出含 `scoped-repl` 的版本。
- Windows 完整工程门禁本版未跑；#782 偶发仍开着，等带诊断的下一次红跑。
- #752～#781 由此前的会话合入，本次没有逐个复核，只随整树通过上述完整门禁。

## 0.8.1-preview.27（预览版，已发布到 npm 的 preview 标签）

- 状态（2026-11-20）：标签 `v0.8.1-preview.27` 指向 0c4579c（发版 PR #750）。2026-11-20T05:11:57Z 发布到 npmjs，dist-tag 为 `preview`，`latest` 仍是 0.7.0。shasum `68c0853a824c6750e8e658d6c7db7f492fc9dc42`，integrity `sha512-idegAfchHix8FJv8sfOwiQ5PmKEamgYw7aNOZmRFU2yQPchFmHt6uqoVo+Szw2DlX4nPxgrS0kGMNxFPqOB4Gg==`。从 npmjs 回读的包与审计过的包逐字节相同（sha256 `2badf0733309d4d669440f3a61c6b5b384c1e2649882dbb563a48393513380c5`）。GitHub Release 为 prerelease。未发布到 Gitea。

- 本版按属主 2026-11-19「Release without #709」准备。只发布到 npm 的 `preview` 标签，`latest` 保持 0.7.0；发版与节点安装/激活是两回事，本席不部署生产实例。
- 基线：master 合入 next/0.8 `a9cc84fa5e124c0a8f870642e1fd827c4995a422`（候选提交在发版 PR 里写明）。相对已发布的 0.8.1-preview.26 只有下列改动。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md) 的「preview.27 补充」。本版改了 `originClaimWindow` 的默认值，把两个团队范围开关合成一个，并新增几处持久化；升级前先看下面「行为变化与升级注意」。

### 修复与改进

#### A2A 投递与回执

- **已写好的回执不会因投递失败而丢失（#708）**：
  - 会话写出的终态回执连同原投递 ID，先存进本机账本，再去投递。
  - 投递结果不明时，只按原传输查询对账；不新发一次 POST，不换 ID 重发，不重做原业务。
  - 投进 CLI 信箱的回执先写一条预写记录；写失败或重启后，只补完那一次结算，不再插入第二份。
  - 已经答复、但回执还没确认交付的任务，与「还没做完」的催办分开处理。接收会话空闲时收到一次 `[A2A receipt delivery blocked]` 提示，每条只发一次，不需要回执。
  - `a2a_tasks` 的行多出 `receiptRecovery`，取值为 `retained`、`blocked`、`legacy-unknown`、`corrupt`。旧版本留下的、没有保存回执原文的行显示 `legacy-unknown`，不会按摘要重造回执。
- **投递对应窗口满了能看到（#746、#747，#713 阶段 A）**：
  - 每台宿主保留的任务投递对应记录上限是 512 条、保留 24 小时。窗口满时的拒收文案不变，另带 `code: 'correspondence-capacity'`，拒收发生在任何入队之前。
  - `a2a_status` 新增一行 `Delivery correspondence`：已占用数与上限、任务占用数、已过期未清数、最早可能到期时间，窗口满时标 `FULL`。宿主状态面新增 `deliveryCapacity`。两处都只有计数，不含任务、会话或消息 ID。
  - 这个拒收从本机同步/异步投递、线上同步/异步响应、客户端解码，一直到多宿主汇总，全程以 `refusal` 字段带着（`notSent: true`）。提示写明这次什么都没发出、最早可能到期时间不保证有空位，也不要靠取消任务、换 ID 或改投别的席位腾位置。
  - 汇总多个候选宿主时，只有这是唯一一个失败才带 `refusal`；否则只给 `capacityRefusals` 计数。
- **`a2a_probe` 给出四值判定（#729）**：
  - 每个实际探测过的行新增 `verdict`，取值为 `reachable`、`slow`、`rejected`、`unreachable`。
  - 新增可选参数 `maxLatencyMs`，默认 2000，上限 60000。`slow` 表示对方应答了但超时，这种行仍是 `reachable: true`。
  - 被团队范围拒绝、没有实际探测的地址不给 `verdict`。
  - 同时关闭 #61、#63，各项最终结论写进协议文档。
- **同机画布队友可以按句柄互发（#741）**：出站范围检查以前只把远端画布成员映射成句柄，本机成员仍按会话 id 比对，所以同机两个画布队友按句柄互发会被拒，以前要靠共享名册才能通过。现在与入站准入一致，两种写法都认。
- **OriginClaim 关窗度量，重启后也不清零（#727，#64 第二步）**：
  - 三个计数 `legacy`、`unbound`、`boundMiss` 按 UTC 日写进 `<a2a home>/origin-claim-window.json`，保留 30 天。
  - 宿主状态面新增 `originClaimWindow { since, zeroStreakDays, days }`；`a2a-net status` 在 `claims` 下新增 `window` 行。
  - 宿主没运行的日子会中断连续天数，每次重启也都会中断。

#### superagent 团队

- **已批准、但没发出去的外发请求可以找回（#705）**：
  - 团队页把「核对原外发」「恢复原批准外发」与工单重派分开。两个操作只有浏览器属主能做，只接受原卡片和原 task，不能换目标、原文或发送身份。
  - 新提出的外发请求会保存原批准信息（批准时间、团队、原文）和每次发送尝试。恢复前重新核对：原批准、提议人、原目标与原文、工单仍开着、A2A 来源开着且没暂停。
  - 只有在任何转发之前就失败、能证明「没发出」的尝试，才允许再发。结果未知、记录缺失或已过期，都不算可以再发；账本里还有这条请求的行时也不再发。
  - 没有原批准信息的旧失败记录不能自动恢复。这类记录另有一条单次恢复通路：发送方属主先核账，接收方属主再确认，许可最长 1 小时、只能用一次，不建立长期链接或成员关系。
  - A2A 来源关着或暂停时，批准会在保存决定之前就被拒，原卡片保留，重新打开来源后可以再批。
- **排队的工单说明在等什么（#744）**：
  - 状态的 `executor.queued`、`superagent_read` 和 `a2a_ticket_read` 给出每张排队工单的原因：`member-busy`、`member-absent`、`no-repo-member`、`repo-busy`、`all-busy`、`at-cap`、`delivery-refused`、`launch-stalled`、`paused`。
  - 排队超过安静时限的工单进入健康检查，按成员或仓库合并成一条 `tickets-queued`，附数量和最早一张；团队页和右栏横幅同步显示。
  - `superagent_assign` 的说明改为：还没开工的工单随时可以改派给任何成员。行为本身没变。
- **投递途中结束的安静回合不再丢（#745，#742）**：成员的输入还在投递时结束回合，这个回合结束以前会被丢掉，`maxConcurrent=1` 时成员闲着却一直占着团队唯一的执行槽。现在投递完成后，若投递没失败、绑定没变、没有未送达的输入，并且那个回合确实已读到这次输入，就补结算这个回合；否则由输入唤醒的新回合自己结算。
- **普通成员可以提议新需求（#718，#717）**：`a2a_ticket_request` 加入成员工具，提议只进总工候选，接不接、派给谁仍由总工决定。提议不会结束、停止或改派提议人手上的工单；每个提议人最多 5 条未结。远端成员经已有的签名转发通道提议；Pi 席位不能提议。
- **总工能读文件，成员预设补上 goal 与 present（#736）**：
  - 总工的工具白名单加入 `read`、`glob`、`grep`、`skill`。预设补挂 `dsh-tool-fs-search`，去掉原来挂着却从来调不了的 bash、pwsh、jobs；写文件、编辑和执行命令仍然全部拒绝。
  - 成员和观察者预设补挂 `dsh-command-goal`、`dsh-tool-goal`、`dsh-tool-present`。
- **总工人设写进沟通渠道规则（#707）**：总工预设人设里直接写明普通 A2A 请求、同队远端成员、经批准的外发求助、已登记的子团队各走哪条路，不再依赖总工默认读不到的技能参考。三个角色的人设都追加了同一段说明：团队的 CLI 信箱只是已批准团队传输的实现，不能拿来绕开角色、批准或接收方准入。新增技能参考 `superagent-communication.md`。
- **ygl-trees 按已装版本出卡，各团队有自己的 kb scope（#739）**：
  - 宿主启动时读取 `ygl-trees --version`，结果放进团队状态的 `ygl`。0.123.0 起派单卡去掉 `project use` 一步；低于 0.123.0 或读不到版本时，卡片和以前逐字相同；低于 0.126.0 时记一条警告。
  - 0.126.0 起，团队的 kb scope 是 `bench:team-<画布名>`。成员写笔记时带上 scope，搜索时先搜本团队，再搜划分 scope 之前的旧笔记；旧笔记不迁移。
  - 团队项目已存在时不再重复执行 `project new`；成员和观察者人设去掉「没有合适的项目就自己建」。
- **两处启动和调度故障（#740）**：成员结束回合时，读作业列表不再因丢失接收对象而抛错，持有的等待中工单能正常挂起，下一张工单可以拿到执行槽。卡片缓存提前到恢复已加载会话的角色之前初始化，堵住 #617/#628 同类启动故障的另一个入口。
- **按宿主时钟计时（#721、#723）**：决策卡记录按宿主时钟修剪已决卡片（保留 30 天），`health()` 默认也用宿主时钟。生产里宿主时钟就是真实时间，行为不变；注入时钟的宿主和测试从此一致。
- **团队回执以本机账本为准（#741）**：每个请求在本机账本里都有 inbound 行。已确认或已结清的不再重发，重启后也一样；仍欠着的不管过了多久都补发，不再依赖 8 天期限。账本里没有这一行时，退回原来的内存记录和期限。
- **组队顾问可以请成员离开（#741）**：staffing 新增 `member.retire {team, seatId}`。只接受组队顾问的蓝图，默认需要确认，可以撤回；不动总工、远端成员和正在做工单的成员。market 来源仍然拒绝。

#### 工作台与画布

- **在板面上把多个团队组成 root 团队（#716、#734，#650）**：
  - 多选团队框后按 G 或点工具栏「建队」，依次执行：新建画布 → 设为 root → 加入总工 → 登记 superagent 团队 → 逐个加子团队。
  - 每一步都用服务端回读的状态核对；遇到拒绝、超时或「答应了但看不到效果」就停下，已完成的步骤保留，不回删、不整串重放，原因写在对话框和对应的框上。
  - 框菜单新增「加入 root「R」」，作为拖进 root 的键盘操作。子团队卡片的样式选择器改正，以前一直没有生效。
  - 服务端：画布 `create` 支持 `requireNew`，同名已存在时拒绝，回复新增 `created`。`/__dsh_a2a/state` 的 `canvas.teams[]` 新增 `superagentTeam`，`peerOrg[].org[]` 带上对端的 `superagentTeam` 和 `root` 标记，本机会话行新增 `preset`。
- **工作台加成员不再被轮询打断（#737）**：
  - 加入子菜单、成员表单的草稿、焦点和进行中状态，在状态轮询后都保留；重复点击只发一次请求。
  - 失败原因以文本显示在表单里；只有明确收到 `{ok:true}` 才算成功。
  - 不同主机上同名的会话不再被合成一行；提交前重新核对来源，来源已离网或变了就不发请求，请你重新选择。
  - 本机下拉框只列已入网的会话。新建团队对话框只建画布团队，不再提供名册选项。

#### 文档、测试与工具

- 文档：技能参考五份核对改正（#515、#520、#541、#546、#547），CLI 收件钩子示例（#728），12 份设计稿加实现核对说明（#730），修正指向已搬走文件的路径（#726），两处发布记录措辞更正（#743、#749），README 加 Superagent 原创示意插图（#704）。
- 测试与工具：测试不再留下临时目录（#712），补两组单测（#720、#738），验证采集器的溯源与归档绑定（#732），仓库目录规范与 `verify:layout`（#699）。

### 行为变化与升级注意

- **`originClaimWindow` 默认改为 `false`（#725，#64 第一步）**：不带 OriginClaim 信封的投递和日志请求现在以 `untrusted-origin` 拒收，与签名失败同一个码。配置里没写这个键也按关闭处理。需要临时放开就写 `originClaimWindow: true`，不用改代码。带签名的请求不受影响；`originClaimUnboundWindow` 不变，要等 #727 的度量在所有宿主上连续 7 天为零才关。
- **团队范围合成一个开关 `teamScope`（#741）**：
  - 路由和信息面的团队范围由同一个 `teamScope` 管，属主面板改动后两半同时生效，`whoami` 报告 `teamScope`。**在面板上关掉它，会同时放开路由**。
  - `teamScopeRouting`、`teamScopeInfo` 已弃用，只在没写 `teamScope` 时读，各管各的一半，现有配置的含义不变。其中任一个写成 `false` 而没有 `teamScope` 时，启动时记一条弃用警告。
  - 属主面板现在写 `teamScope`；home 层 `cordis.patch.yml` 里原有的 `teamScopeInfo` 行保留不动，但写了 `teamScope` 后就不再读它。控制接口仍接受旧字段 `teamScopeInfo`，按 `teamScope` 处理。
- **名册自入队退役（#741）**：删除工具 `a2a_team_join`、`a2a_team_leave`；看板只建画布团队；`roster-op` 拒绝 `create` 和 `add-member`，只保留缩减和解散。已有名册本版仍然认，名册数据、`teamJoinAllowlist` 和面板里的名单编辑计划在下一个版本删除。
- **删除的接口（#741）**：分组 `/__dsh_a2a/groups` 和会话的 group 字段删除（0.6.6 起已弃用）。superagent 控制接口删除三个只回一句提示的动作：`add-remote-member`、`remove-remote-member`、`serve-team`。`a2a_tool_request` 只给总工用，从成员工具中移除。
- **CLI `report` 改名 `tell-host`（#741）**：旧名本版仍可用，会提示已弃用。
- **JPFILE-PART 分件一律拒收（#733，#91）**：只要消息含 `[JPFILE-PART`，投递进会话之前就拒，返回 `-32008`，原因 `file-channel-required`，响应带 `advice.reason: use-file-channel`。被拒的分件不占发送方限流名额。原来的 `file-parts-exceeded`、`file-part-invalid`、`file-part-duplicate` 三个原因码删除。文件请改走文件通道。
- **线上响应新增 `refusal`（#747）**：投递对应窗口满时，异步响应、同步失败投影和汇总结果多出 `refusal` 或 `capacityRefusals` 字段。数值协议码不变（仍是 -32000 / -32004），重试和故障转移顺序不变。
- **账本新增回执保护（#708）**：
  - 账本 `tasks.json` 新增顶层字段 `receiptOutbox`、`dispatchReservations`；CLI 信箱 `cli-deposits.json` 新增 `receiptCommits`，现在改为原子写入、权限 0600。
  - 保存着回执原文的行不会被挤出欠账簿；欠账簿（64 行）被这类行和发出前预留的位置占满时，新工作以 `receipt-protected task capacity full; no new work admitted` 拒收。
  - CLI 信箱的回执预写记录最多 64 条，记满待处理记录时，回执投递以 `receipt mailbox journal capacity full` 拒收。
  - 存储损坏时拒绝自动重放回执（`RECEIPT_STORAGE_CORRUPT`），不按空处理。
- **外发恢复的持久化（#705）**：团队的 `outbound.json` 记录新增原批准信息和发送尝试；新增 `<a2a home>/request-recovery.json`（最多 128 条，旁边会有一个短时的 `.lock`）；幂等记录新增 `delivery: 'not-sent'` 和 `receiptDelivery` 证据字段。新增属主控制路由 `/__dsh_a2a/request-recovery`。用原 task 锚定的已批准发送，不会换成新 task 再悄悄路由；反向评审者的准入不再被当作外发授权。
- **团队预设变化（#707、#718、#736、#739）**：随包的 `cordis.patch.yml` 改了总工、成员、观察者的人设和挂载的插件，详见上文。

### 本版已披露限制

- 0.8.1-preview.26 一节列出的限制仍然适用。
- 不含 #709（按会话限制未消费的对账提醒）和 #748（成员和观察者默认 code 模式），两者仍未合入。
- #713 阶段 B（窗口确实满了以后怎么处理）仍待属主决定；本版只让满窗口看得见、拒收带类型，上限和保留时长没变。
- 只在项目测试里验证过、没有在真实宿主上验收的：#708 的回执保存与补送、#746/#747 的容量拒收（mesh 测试每台主机只有一个会话，本机异步那条分支只有单测覆盖）、#725/#727 的关窗与度量、#733 的分件拒收、#744/#745 的队列原因和回合结算、#718 的成员提议、#741 的整批改动、#729 的四值探测。#736 没有在真实 DSH 会话里确认 goal/present 出现在成员工具列表中。#716 的截图来自静态演示页，不是现场验收。#91 关单前还差一次跨主机的 `file send` / `file fetch` 现场验收。
- #705 的候选 `eb3f7dea` 在一次受控部署上完成过限定范围的原请求恢复验收；此后合入前又追加了提交，合入头本身没有再做现场验收。这不是全量、RC 或运维验收。
- #708 合入头的非作者结论是限定范围的代码复审 PASS，不是完整默认测试、RC 或运维验收；作者在早一些的候选上跑完整默认测试时仍有失败记录（24 个超时、1 个 Windows 权限断言）。Windows 上回执日志文件的权限读到的是 666 而不是 0600，隐私契约未定（#731）。
- 旧版本留下的、已答复但没保存回执原文的行不能自动补送，只能按原 task 人工核账。
- 没有原批准信息的旧外发失败记录不能自动恢复。

## 0.8.1-preview.26（预览版，已发布到 npm 的 preview 标签）

- 状态（2026-11-17 记录）：标签 `v0.8.1-preview.26` 指向发布合并提交 `e28eba14fa4c472702be7c9e03734bc08f281a6d`（发版 PR #706，与评审头 `f0a3c60e` 同树 `1bb2dbff`）。2026-11-14T18:52:25Z 由开发席发布到 npmjs，dist-tag 为 `preview`，`latest` 仍是 0.7.0。shasum `3670596fa8be6391118204966214e77ac4266b06`，integrity `sha512-RId0pgdkRDILM7wzBkur2pJ8YPAiPh5CrE02x3Xd/eUOMBUNtCXmOTwfl8ku+qYJyiPc7SoiRe2K7Ot+vaia8Q==`。从 npmjs 回读的包与审计过的包逐字节相同。GitHub Release 为 prerelease。未发布到 Gitea。按 #569 本应发布后立即记录，本次延后到 11-17 补记。

- 本版按属主 2026-11-14「Yes, publish」准备。只发布到 npm 的 `preview` 标签，`latest` 保持 0.7.0；发版与节点安装/激活是两回事，本席不部署生产实例。
- 基线：master 合入 next/0.8 `a680279c24e468c253a64341bc6297f1a5811caa`（候选提交在发版 PR 里写明）。相对已发布的 0.8.1-preview.25 只有下列改动。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)。升级后只需重启，不用改配置。

### 修复与改进

- **能路由的协作者，目录里也看得到（#703）**：对端宿主自己的画布里，若某个会话与本机已入网的会话同组，`a2a_teams` 现在列出它并标 `[shared via <画布>]`，`a2a_status` 保留它的路由记录。只认该会话所在宿主自己的画布，比路由准入更严；只放宽信息面，路由准入不变。
- **范围拒绝说清缺哪一侧（#703）**：`a2a_probe` 被拒和 `a2a_teams` 隐藏条目时，提示刚重启的宿主可能还没读到对端名片，否则双方都没声明对方，并说明要由任一侧属主在工作台画布里把双方放进同一团队。
- **工作台「协作提示」（#703）**：宿主状态新增 `scopeHints`，列出对端画布里与本机会话同组、但本机尚未声明的远端会话；工作台工具栏「未入网」旁出现「协作提示(N)」，每条提供「加入本机「<画布>」」（以带密钥指纹的引用，走既有画布添加成员与校验）或「先让 <会话> 入网」。只是建议，每次点击都是属主自己的写入。

### 本版已披露限制

- 0.8.1-preview.25 一节列出的限制仍然适用。
- #703 的非作者评审是静态代码评审（精确头 PASS）；测试证据来自作者侧 gate。真实两宿主上的提示与一键加入还没验收。

## 0.8.7（正式版，已发布到 npm 的 `latest` 标签）

- 状态（2026-12-06 按标签与 npmjs 读回核正）：标签 `v0.8.7` 指向 `e7c8a85ee9e83f9248cecbed79d50d60fde8e085`（发版 PR #1038 合入 `master`），打标签时间 `2026-12-04T09:33:40+08:00`。npmjs 发布时间 `2026-12-04T01:31:43.381Z`；`dist.shasum=a5b15256563fbf9d7b55cfcf97819430757f1f99`。GitHub 上没有对应的 Release 条目。

相对已发布的 `v0.8.6`（`bf91ffecad68452548fac7f0caa4a9a6615f24f3`），取固定切点 [next/0.8@770319e6](https://github.com/NelsonLongxiang/dsh-open-a2a-net/commit/770319e677fe41090a571878d66a0dd5a560a6f0)（树 `7c53431a2e90ebbbacf06d86016282633ee354ab`）。

### 新增

- [#1032](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1032)：增加轻量成员读取接口，成员标记不必再读取整个团队状态。
- [#1021](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1021)：同一宿主的文件可通过路径与 SHA-256 引用，不重复复制字节，也不新增访问授权。

### 修复与文档

- [#1011](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1011)：节点 CLI 保留声明更新与漂移状态，未知值不再误报为布尔结论。
- [#1023](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1023)：相同的未结回执健康告警不再周期性重复占用总工队列。
- [#1017](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1017)：将宿主转发配置说明与现行准入、回执规则对齐。
- [#1028](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1028)：收窄凭据文件审计对测试、源码读取及选项参数的误报，保留敏感目标保护。
- [#1025](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1025)：会话读取按请求范围解码较长的日志尾部，避免整段缓冲区超限。

固定切点另含 [#1029](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1029) 的 Nexus 评分测试清理修正；这是测试维护，不是用户功能变更。

## 0.8.6（正式版，已发布到 npm 的 `latest` 标签）

- 状态（2026-12-06 按标签与 npmjs 读回核正）：标签 `v0.8.6` 指向 `bf91ffecad68452548fac7f0caa4a9a6615f24f3`，打标签时间 `2026-12-03T21:23:31+08:00`。npmjs 发布时间 `2026-12-03T13:32:58.857Z`；`dist.shasum=755a5744eeff451e431c972164c6fed23a12afe5`。GitHub 上没有对应的 Release 条目。

基于固定切点 [next/0.8@13450701](https://github.com/NelsonLongxiang/dsh-open-a2a-net/commit/13450701b007d351ad2143cac52e490169d228a2)，树 40c887b00da16aff3b1a1fa71d3c12d1d50da128。以下是该切点的变更范围；发布状态以上面的读回为准，部署以各节点实际加载回执为准。

### 新增

- [#1012](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1012)：按团队记录显式声明的最终交付与返工，支持台账查询和属主评分。评分须由浏览器属主或显式授权的代理发起，写分前记录审计意图。多成员拆分归属仍有限制；不把代码纳入当作节点或页面验收。

### 修复

- [#1007](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1007)：减少凭据审计中无关同名文本造成的误报，保持原有审计边界。
- [#1010](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1010)：统一额外工具注册表不可用时的诊断，区分注册表不可用与确实缺少工具。
- [#1026](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1026)：配置控制密钥的宿主对被拒的跨站浏览器控制请求恢复返回 HTTP 403；影响控制路由，不只评分入口。
- [#1020](https://github.com/NelsonLongxiang/dsh-open-a2a-net/pull/1020)（切点既有祖先，非另行加项）：工作台回复送回提出请求的成员或观察席会话。

#1016、#1017 不在本切点。完整门与最终发版候选待核收。

## 0.8.1-preview.25（预览版，已发布到 npm 的 preview 标签）

- 状态（2026-11-14）：标签 `v0.8.1-preview.25` 指向发布合并提交 `6ca847560f9bc90c17be64e9558f830a4abf5113`（发版 PR #702）；干净双构建候选 `0b3ffbb4560927d6150fd138b4412810d8ac316c` 与最终文件树相同。npmjs 发布时间 `2026-11-14T12:58:55.681Z`，`dist-tags.preview=0.8.1-preview.25`，`latest` 仍是 0.7.0。包为 375 文件／1,390,758 字节；shasum `251057c09af331db663ae54d16ba7a4eb9bd86b3`，SHA256 `caff9b4e8412a7307e1b4e1081745490e09fda8fa7cd6226f9751e7f6bd68768`，integrity `sha512-0Of8Ydd8uEZShdJIGl+3ABoyrmNmp7xs5ZPWPpL63+8Z0RBlJ6JSySTgCgKD47m4tlH2rWtp4JqQjHbfTGArtQ==`。公共 npm 下载回读与审计原始 tgz 逐字节一致；GitHub prerelease 附同一原包且服务端摘要相同。发布后元数据和 tgz 曾短暂返回 404，已等待至可见，未重复 publish。未发布到 Gitea，未安装或激活任何节点。

- 本版按属主 2026-11-14「继续合并发布新的预览版，我安排远程进行测试」指令准备。只发布到 npm 的 `preview` 标签，`latest` 保持 0.7.0；发版与节点安装/激活是两回事，本席不部署生产实例。
- 基线：master `e470262e6f97fd06eee7889a3f95ea6c26713865` 合入 next/0.8 `53463095d2f4a78e0283ceba982516b8340f4ab9`；后者已合入 owner-proof PR #691。发布合并提交、原始 tgz 和完整性信息在发版 PR 中钉定。
- 升级、回退及远程验收照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)。真实远程浏览器验收由属主另行安排，不能把以下本机夹具检查当成远程通过。

### 修复与改进

- **域名／转发端口下浏览器主人误拒（#691）**：把原始请求交给 DSH Host Connection `admit`，只接受宿主浏览器主人 Peer；不再把 Cookie 重放到 loopback。Host/Origin 与 Cookie 验签仍由宿主负责；匿名、伪造、过期、错端口与 API 身份不替代浏览器主人。缺少该宿主能力时明确以 503 / `owner-auth-unavailable` 拒绝，不回退无登录放行。决策、决策附件、规则保存、GitHub 名单同步和编制操作共用这个门。
- **全量目录含不可达缓存行时的输出校验（#700）**：`a2a_teams` 声明 `unreachable` 字段，只投影已声明的公开字段，并显示 `[unreachable: last card]`。对端恢复后一次列表成功不能替代失联缓存行回归。
- **按任务冻结 intake 来源（#697）**：来源首次按任务保存 caller、团队、主机和 key；后续同句柄主机不能复活旧任务准入。Source 的 admission 查询携带并签入 task id，无任务、未知任务或出生链接已撤销时拒绝该 intake 复核。
- **CLI report 不接收回执正文（#701）**：拒绝把 `[A2A receipt]` 误发到 report 包装通道，提示使用正式 `receipt` 入口。本改动不清理或伪造已存在的旧账本行。

### 检查与已披露限制

- #691 集成头 `6b403aefb8aa44f356ad81a28b7dd827ff52d751`：类型/文档/构建/架构检查 rc=0；95 项专项通过；真实 DSH 0.2.2-rc.1 Host Connection 的本机 HTTP/HTTPS 两场景通过（证书校验开启，仅内存合成凭据），不是生产域名验收。
- 完整 Windows 工程门禁仍 rc=1（2534 通过 / 23 失败 / 8 跳过）；原失败集串行复跑后 230 通过 / 1 失败 / 1 跳过，另有 shadow 清理 EPERM。Windows 文件模式 0666 与 0600 断言、旧 Vitest ygl 临时残留未豁免；构建布局 3 项通过、nexus 410 项通过。发布树的构建及包检查另在发版 PR 留证，不能沿用源头数字冒称全量绿。
- 后续评审结论：`direct-2bffca4c` 已归档，非作者 `dsh/446ce672` 对 #691 精确头 `6b403aefb8aa44f356ad81a28b7dd827ff52d751`／tree `bb20b458f01427e3060ed6fdc058ae3b2a7d05bb` 给出增量静态代码评审 PASS，未发现新增阻断项。该结论在属主指令合并源 PR 后收到；不等于评审方跑过测试、发版候选或包独立复核，也不是 RC/spec-validator、远程浏览器或运维验收 PASS。原包内的候选时说明未回改、包未重建，本记录单独记后续事实。
- 生产团队配置下的热重载初始化异常尚未由此修复；远程激活前先安排一致性备份及可恢复方式。建议先用已确认不存在的 `diagnostic-nonexistent-<uuid>` 决策 ID 验证：原生域名登录有效后，决策接口返回 HTTP 200 / `stale` 表示通过鉴权且未确认真实卡片；无效凭据、外来来源仍须拒绝。

## 0.8.1-preview.24（预览版，已发布到 npm 的 preview 标签）

- 状态（2026-11-14）：标签 `v0.8.1-preview.24` 指向 0b3b922（发版 PR #695）。2026-11-14T06:44:26Z 发布到 npmjs，dist-tag 为 `preview`，`latest` 仍是 0.7.0。shasum `f89f50fce4ac476435f5380f92ecaa589dcdbd14`，integrity `sha512-PJb5aeo9synSjWjj9vT+5cZH03NnIqs8fosvIFOXh8sQMyfumKf7XfhnEN+/wgnkmh/VNzfZQh9Xkd3iLaofiA==`。从 npmjs 回读的包与审计过的包逐字节相同。GitHub Release 为 prerelease。未发布到 Gitea。

- 基线：next/0.8 合入 master 后的合并提交（候选提交在发版 PR 里写明）。相对已发布的 0.8.1-preview.23 有下列改动。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)。升级后只需重启，不用改配置。

### 新功能

- **文件通道授权可列出、可撤回（#692）**：
  - 新工具 `a2a_file_grants {}` 列出本会话自己发出、仍有效的授权，以及暂存区占用和上限；`a2a_file_revoke { sha256, to }` 撤回其中一条。某个文件不再有任何授权时立即删除、腾出空间。
  - 只能撤自己发出的授权：撤别人的授权和撤不存在的授权，回答都是 `not-found`。
  - 授权上记下所属任务，以及对方取件的次数和首次取件时间；`a2a_file_send` 新增可选 `task_id`。
  - CLI：`a2a-net file grants [--json]`、`a2a-net file revoke <sha256> <to>`；请求须带与请求体绑定的 CLI 身份签名，未签名返回 403。
- **入站任务正文可读回（#693）**：
  - 投递给会话的任务原文在本机保存一份（单条最多 64 KiB，最多 512 条，保留 72 小时，文件权限 0600）。
  - 新工具 `a2a_task_read { task_id }`：接收会话可读回原文，读后账本记为已消费；其他会话读取时与查无此任务的回答相同。
  - 以插话方式投递、却一直没被会话读进去的任务，会在会话空闲时以原发送方身份补送一次；已经在宿主队列里的任务不补送。
- **Pi 席位一侧（pi platform PR-C，#688）**：
  - `a2a-net publish --pi-seat` 在身份自己签名的名片上声明 `piSeat`；`a2a-net ticket report|ack|handback|idle|read|error` 以该身份向主机报告工单进展。
  - `a2a-net pi install` 把随包附带的 Pi 扩展 `a2a-seat` 装进 `~/.pi/agent/extensions/`。扩展轮询席位邮箱，把团队派的活交给 Pi 会话，并回报已读、空闲和出错；加入团队仍由主人在画布上添加。
- **成员用席位令牌调用市场 MCP（#690）**：
  - 主机用节点密钥签名，按成员席位向市场换取一小时的令牌，只存在内存里，快到期时重新换取。
  - 市场的工具以 `team__<server>__<tool>` 作为成员工具，由主机以调用成员自己的席位令牌调用；属主手填的长期令牌已移除，换不到令牌时调用失败并说明原因，不会退回长期令牌。

### 本版已披露限制

- 0.8.1-preview.23 一节列出的限制仍然适用，但「Pi 席位暂时不能真正接单」一条由 #688 取代。
- Pi 扩展还没有在真实 Pi 运行时里验证过；主目录在另一台主机上的 Pi 席位仍不支持。
- 席位令牌需要市场第七阶段的换取接口；在市场一侧上线、并在市场登记本主机之前，团队 MCP 工具会报 `token-unavailable`。与真实市场接口的联调还没做。

## 0.8.1-preview.23（预览版，已发布到 npm 的 preview 标签）

- 状态（2026-11-13）：标签 `v0.8.1-preview.23` 指向 3f5ab61（发版 PR #687）。2026-11-13T12:00:54Z 发布到 npmjs，dist-tag 为 `preview`，`latest` 仍是 0.7.0。shasum `0872e7565582ffe4d5b659870f00b4e3edf2cd47`，integrity `sha512-srcHlqJLuiRECQhhXf7Nk6ty6WxqKAHSAELufELHHpH4yfYCR14S99XGIKc6Y9DBcLr91o4Cc86d2lT6Suj6pw==`。从 npmjs 回读的包与审计过的包逐字节相同。GitHub Release 为 prerelease。未发布到 Gitea。

- 基线：next/0.8 合入 master 后的合并提交（候选提交在发版 PR 里写明）。相对已发布的 0.8.1-preview.22 有下列改动。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)。升级后只需重启，不用改配置。

### 新功能

- **Pi 席位可以成为团队成员（主机侧，pi platform PR-B，#685）**：
  - 自己签名的名片上声明了 `capabilities.piSeat`、并寄存在本机的 CLI 身份，可以加入团队画布；其他 CLI 身份仍按请求方拒绝，拒绝原因写明是本机没有寄存，还是没有 `piSeat` 声明。
  - 加入时钉住该席位寄存名片的公钥；再次加入不会替换已钉住的公钥，移除席位时一并忘掉。
  - 派单送进该席位的 CLI 邮箱；寄存过期或换了公钥，就按原有的「投递失败」处理。
  - 团队接口只认该席位钉住公钥签名、且与请求体绑定的 CLI 声明。Pi 席位不能代表主人发起规则变更；席位被移除后，在途工单的停止指令只按当初派单用的公钥投递，不会转到会话。

### 本版已披露限制

- 0.8.1-preview.22 一节列出的限制仍然适用。
- Pi 席位这一侧（CLI 的 `ticket` 子命令、扩展和 `pi install`）还没有发布：本版只有主机侧，Pi 席位暂时不能真正接单干活。
- 主目录在另一台主机上的 Pi 席位暂不支持。

## 0.8.1-preview.22（预览版，已发布到 npm 的 preview 标签）

- 状态（2026-11-13）：标签 `v0.8.1-preview.22` 指向 bd44217（发版 PR #684）。2026-11-13T11:30:44Z 发布到 npmjs，dist-tag 为 `preview`，`latest` 仍是 0.7.0。shasum `549e43fd760104cbc2ca71ff3417ae0302282294`，integrity `sha512-E0+2LO+zhkGjPwPBEA36G/yUWggZaTs0NYhX67iGAkfMgQy0OQ0IcuMsYpVRGJDz6DZGS1Exh5HAh4Q12Y19AQ==`。从 npmjs 回读的包与审计过的包逐字节相同。GitHub Release 为 prerelease。未发布到 Gitea。

- 基线：next/0.8 合入 master 后的合并提交（候选提交在发版 PR 里写明）。相对已发布的 0.8.1-preview.21 有下列改动。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)。升级后只需重启，不用改配置。

### 修复

- **工作台左侧栏刷新后保持原样（#682）**：
  - 停在「团队」时刷新，等团队状态到达后回到「团队」，不再停在「目录」；数据模式下隐藏过的标签同样会回到原选择。
  - 「团队」角标计入所有团队待你处理的工单，以前只算当前显示的团队。
  - 还没发出的回答、追加和需求按团队和需求保存在本浏览器里，刷新后还在，发出后清掉。

### 本版已披露限制

- 0.8.1-preview.21 一节列出的限制仍然适用。
- 刷新后团队状态到达前（约一秒），侧栏先显示「目录」，随后回到「团队」。
- 草稿只保存在当前浏览器里，换浏览器或设备看不到。

## 0.8.1-preview.21（预览版，已发布到 npm 的 preview 标签）

- 状态（2026-11-13）：标签 `v0.8.1-preview.21` 指向 5eb6e34（发版 PR #681）。2026-11-13T10:13:12Z 发布到 npmjs，dist-tag 为 `preview`，`latest` 仍是 0.7.0。shasum `56e2c37db8780508ea0494dac3d72c01be5e2910`，integrity `sha512-dILVfQSBN59Kwh4WwOfydOv8yoxBaJlbNtvhG8+3HquarXjli+2upGJ6LZLwdvnsFOIbeRr7u5Xzae8clgfQZQ==`。从 npmjs 回读的包与审计过的包逐字节相同。GitHub Release 为 prerelease。未发布到 Gitea。

- 基线：next/0.8 合入 master 后的合并提交（候选提交在发版 PR 里写明）。相对已发布的 0.8.1-preview.20 有下列改动。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)。升级后只需重启，不用改配置。

### 新功能

- **团队页需求的回执回到团队页（#677）**：在会话右栏「团队」页给其他实例的团队提需求，回执（确认、进度、提问、结果）显示在团队页的「发往其他实例的需求」里，不再作为新消息进入会话、唤醒模型。回执照常在账本里结清；本机结清检查拒掉的回执标「未核实」。
- **名单外发送方的需求等主人决定（M12，#678）**：发送方不在团队 A2A 名单上的需求，不再直接拒收，而是给接收方主人一张决策卡：
  - 「接这一单」：这一条作为明确需求进门，由总工重新判断；
  - 「接这一单，并把发送方加进名单」：同上，并把发送方加进 `bots.a2a`；
  - 「不接」：发送方收到拒收回执。

  等待期间发送方收到确认回执。限额：每个发送方同时一张、全队十张、消息不超过一天；其余照旧拒收。
- **画布卡片不再重叠（#679）**：在工作台画布上放下一张卡片时，它留在原处，被压住的卡片自动让到最近的空位，一次「撤销」两者一起还原；「整理成员」「一键重排」和首次加载也会把重叠的卡片分开。

### 修复

- 总工判断超时（引擎记为「不可用」）、且没有重新排队的 A2A 消息，过 30 分钟宽限后给发送方发 `failed` 回执，请对方重发；以前这类消息没有任何结局，发送方一直等（#680）。宽限期内主人仍可「重新判断」。

### 文档

- superagent pi platform 设计稿（#676）。

### 本版已披露限制

- 0.8.1-preview.20 一节列出的限制仍然适用。
- 对方在团队页回执里提的问题，目前只能在团队页看到，不能在那里回答。
- 名单外需求先挂卡、后被接下并开单时，发送方不会再收到「已接为工单」的确认；结果回执照常发送。

## 0.8.1-preview.20（预览版，已发布到 npm 的 preview 标签）

- 状态（2026-11-13）：标签 `v0.8.1-preview.20` 指向 20ae116（发版 PR #674）。2026-11-13T04:38:17Z 发布到 npmjs，dist-tag 为 `preview`，`latest` 仍是 0.7.0。shasum `57b4972cb0358e91dc90931e15bbacd4ca93c219`，integrity `sha512-xXSAKtmzct/ZLUZHlvk0vonDDWYxTLTl8p8Z/jD0MkxToXQjvbvNsZQbw07L1jOOkiGmH3bsXyzKg68d7lxGzA==`。从 npmjs 回读的包与审计过的包逐字节相同。GitHub Release 为 prerelease。未发布到 Gitea。
- 基线：next/0.8 合入 master 后的合并提交（候选提交在发版 PR 里写明）。相对已发布的 0.8.1-preview.19 有下列改动。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)。升级后只需重启，不用改配置。

### 新功能

- **组队顾问蓝图（BS2，#670）**：组队顾问用 `superagent_blueprint_propose` 起草蓝图，即一批编制变更，并给出差异（每个规则集"现在 / 改为"）。
  - 主人在顾问会话里本人打字同意之后，`superagent_blueprint_apply` 才让宿主执行，而且这条消息要晚于蓝图。转达的、定时的、代输入的消息一律不算（#673）。
  - 改已有团队仍要等该团队的确认卡。
  - `superagent_blueprint_withdraw` 撤回尚未执行的蓝图。
  - 蓝图写入或撤销的每个规则集，历史里各留一行；起草后规则若被改过，整份蓝图拒绝执行；失败时倒序撤销。
  - 顾问先问清建队目标和仓库，再起草。

### 修复

- 编制变更写规则时，修订号只前进一次（#671，#672）。

### 本版已披露限制

- 0.8.1-preview.19 一节列出的限制仍然适用，但"组队顾问只能盘点和给建议"一条已由本版解决。

## 0.8.1-preview.19（预览版，已发布到 npm 的 preview 标签）

- 状态（2026-11-13）：标签 `v0.8.1-preview.19` 指向 679de3a（发版 PR #668）。2026-11-13T02:32:14Z 发布到 npmjs，dist-tag 为 `preview`，`latest` 仍是 0.7.0。shasum `73990d6338a0dc3ad4a53b77a77be2c93a4cf8b6`，integrity `sha512-NXLYtkyJn+TnuEGEvoWDg+pUOYZ6EA2ZTzzAzhqNNHdnJHsMZCAhA5lDMe/C2WJ17OgGO1ZB0FtdbDhDaDBgbw==`。从 npmjs 回读的包与审计过的包逐字节相同。GitHub Release 为 prerelease。未发布到 Gitea。
- 基线：next/0.8 合入 master 后的合并提交（候选提交在发版 PR 里写明）。相对已发布的 0.8.1-preview.18 有下列改动。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)。升级后只需重启，不用改配置。

### 新功能

- **组队顾问（[设计](design/superagent-builder.md)，属主 11-13 批准）第一步：预设和只读盘点**（#667）。
  - 主人在新预设 `superagent-builder` 下建的会话就是组队顾问。它不在任何团队里，不接单也不派单。宿主只放行它盘点组织、读规则模板和读文件这几样工具。
  - `superagent_org_read` 给出团队、总工、成员（按席位）、角色和接单规则、根团队和子团队、空闲会话、编制账本。凭据、MCP、工具授权、白名单、GitHub 设置、命令路径一律不出现。
  - `superagent_rule_templates` 给出 8 套起步规则，都从测试宿主上实际跑过的团队提炼。
- **编制变更核心 S1a**（#666）：宿主执行编制变更，即建团队、加成员（可带档案）、改团队、派单或成员规则，走的是画布和团队路由原有的检查。
  - 有账本，同一变更按 id 去重。
  - 本机主人发起的变更须主人同意；改已有团队还要那个团队的确认卡。
  - 失败时倒序撤销；撤销也失败时标记为部分完成，并提 P1 卡。
  - 主人路由 `/__dsh_a2a/superagent/staffing` 须在已登录的界面里操作。
- **根团队画布看板**（#660）：可以把团队设为或取消根团队；子团队卡片显示在办数、名额和状态（含"待子团队登记""不可达"），名额可加减；画出根团队到子团队的派发连线。
- **团队健康**提示总工回合失败，比如模型额度用完（#656）。

### 修复

- 等待中的决策卡不再被"提需求"区域挡住，读失败也会显示出来，不再像"没有卡"（#657）。
- 子团队给另一台宿主上的根团队回执时，改用团队身份发送，跨宿主的结果能回到根票（#659）。
- 宿主重载时，晚到的 Web 服务回调在已停的上下文里放弃，不再让整个宿主退出（#662）。
- 凭据访问留痕补上团队身份私钥（cli.json）、宿主状态目录、profile 配置和 ygl 数据库（#663）。

### 文档

- 团队会话不再要求单独系统用户（属主 11-12 取消），团队 MCP 设计改为单用户版本（#661）。
- 编制变更设计获批（#626）；组队顾问设计（#664）。

### 本版已披露限制

- 0.8.1-preview.18 一节列出的限制仍然适用，但"子团队路由额度耗尽时根团队看不到提示"已部分解决：子团队宿主能看到提示，根团队这一侧仍然看不到。
- 组队顾问在本版只能盘点和给建议，不能提交蓝图（BS2 待做）。
- 编制变更不含撤团队、撤成员、换模板，只用已有会话。
- 团队成员与宿主同一系统用户，读得到团队身份私钥和节点私钥。属主已接受这个风险，靠凭据留痕发现。

## 0.8.1-preview.18（预览版，已发布到 npm 的 preview 标签）

- 状态（2026-11-12）：标签 `v0.8.1-preview.18` 指向 f17025c（发版 PR #655）。2026-11-12T11:56:38Z 发布到 npmjs，dist-tag 为 `preview`，`latest` 仍是 0.7.0。shasum `49cfa1c8593b629208b0b9ab6744d089722fffe8`，integrity `sha512-YvUqx0oRJoMO3FDzCt5RV09EfqjQtA2pPjKsyLECUxluYfLTQ5SThOkt17CQ1/w3I13dRBGoSJtZQel1k9GaRA==`。从 npmjs 回读的包与审计过的包逐字节相同。GitHub Release 为 prerelease。未发布到 Gitea。
- 基线：next/0.8 合入 master 后的合并提交（候选提交在发版 PR 里写明）。相对已发布的 0.8.1-preview.17 有下列改动。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)。升级后只需重启，不用改配置。

### 新功能：根团队（[设计](design/superagent-root-team.md)，属主已批准）

- 根团队的成员是其他 superagent 团队，不是会话（#646、#649）。
  - 在画布上用 `set-root` 把一个团队标成根团队，再用 `add-team` 加子团队；每个子团队可同时接的票数默认 3，可设 1–16。
  - 根路由像指名成员那样指名子团队。宿主用根团队自己的 A2A 身份把票发给子团队。
  - 子团队的回执推进根票：提问转给根的请求方，完成或失败就是根票的结果，拒绝时票退回根路由重选。
- 根团队身份在名片上声明它能接什么：`progressReceipts`、`directedSeats`、`reworkReturns`（#652）。子团队的进度会作为根票的进度传给根的请求方。
- 跑 superagent 的宿主在自己的名片上声明会读指派行：`directedSeats`、`reworkReturns`（#653）。
- 跨宿主登记（#652、#654）：
  - 子团队宿主的属主执行 `admit-root`，把根团队身份登记为团队画布的请求方，并钉住根的家宿主。请求方不算成员，不接活，也不出现在名册里。
  - 根宿主执行 `add-team` 时，从子宿主名片读出子团队身份，同样登记为请求方。
  - 两边的转发范围互相包含对方：根能发给自己的子团队，子团队能发给登记过的根。
  - 顺序：先在子宿主 `admit-root`，再在根宿主 `add-team`，然后再派单。
- `sdk/wire`（#647）：给请求方用的线协议 SDK，不需要凭证。它负责解析和生成指派行、回执、名册，以及判断对方是否声明了某项能力。

### 修复

- 获批的外发名片就是团队身份的发送范围（#648）。
- 根团队给子团队派单时不再先做审核用的准入预检（#651）。以前这个预检对画布地址总是答"不准入"，结果根什么都发不出去。
- 根团队身份声明的能力一变就重新发布名片（#652）。
- 根宿主重启后不再把同一张票重新派给子团队（#654）。子团队在自己的宿主上照常工作，根票的分派跨重启保持运行。

### 本版已披露限制

- 0.8.1-preview.17 一节列出的限制仍然适用。
- 根团队的画布看板（根团队框、子团队卡片、拖放）还没做，目前只能用 `/__dsh_a2a/canvas` 接口操作。
- 跨宿主时，子团队交回结果这一步还没在测试宿主上实测。派单和确认回执已实测通过。
- 如果回答在两边链接都建好之前就发出并被拒，它的 task id 已被占用，之后不会再发。所以要按上面的顺序登记。
- 子团队的路由模型额度用完时，根团队这边看不到任何健康提示。

## 0.8.1-preview.17（预览版，已发布到 npm 的 preview 标签）

- 状态（2026-11-12）：标签 `v0.8.1-preview.17` 指向 9474094（发版 PR #642）。2026-11-12T05:44:57Z 发布到 npmjs，dist-tag 为 `preview`，`latest` 仍是 0.7.0。shasum `a7fc3fbcbc3ce78b7d5fc5531408517fa7538898`，integrity `sha512-2kIk4DFyZFeukcwkr36Z+Cns8pJwblqDCbfDZZUDW4aoqMQJmgA2DG4n8IdTUPrBwK+eh7L+zoga1yW5hu1DTQ==`。从 npmjs 回读的包与审计过的包逐字节相同。GitHub Release 为 prerelease。未发布到 Gitea。

- 基线：next/0.8 合入 master 后的合并提交（候选提交在发版 PR 里写明）。相对已发布的 0.8.1-preview.16 有下列改动。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)。升级后只需重启，不用改配置。
- 接工作台市场的节点要升到本版或更高：工作台市场上线清单把它列为节点侧前置。

### 修复

- 宿主重启后不再停推团队名册（#640）。名册的推送对象是画布上确认过的、名片声明了 `teamRoster` 的远端成员，这两项都从宿主内存里的名片缓存读。重启会清空这份缓存，以前只有碰巧的动作（对方发来消息、有人读宿主状态）才会把名片拉回来；测试宿主重启后因此两个半小时没推名册。现在宿主每次看团队（每 10 秒）都先经缓存刷新一遍对等节点的名片，每个对等节点最多每分钟真拉一次，刷新出错只记日志、不影响推送。在测试宿主上，重启后 21 秒、没有人读状态，名册就恢复了推送。

### 本版已披露限制

- 0.8.1-preview.16 一节列出的限制仍然适用。

## 0.8.1-preview.16（预览版，已发布到 npm 的 preview 标签）

- 状态（2026-11-12）：标签 `v0.8.1-preview.16` 指向 9c4c6e0（发版 PR #639）。2026-11-12T04:57:35Z 发布到 npmjs，dist-tag 为 `preview`，`latest` 仍是 0.7.0。shasum `58457685b41ac3055cfa60ec1ddf12bed293d6e3`，integrity `sha512-l9YqLbpazFkLsuHktGNc6Wa5s7nVNHirZ6KBBhE+k1qKtjelTPxxIqCfP4CW3EBk+AwlsLWC+BWRpG15wb6nzw==`。从 npmjs 回读的包与审计过的包逐字节相同。GitHub Release 为 prerelease。未发布到 Gitea。

- 基线：next/0.8 合入 master 后的合并提交（候选提交在发版 PR 里写明）。相对已发布的 0.8.1-preview.15 有下列改动。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)。升级后只需重启，不用改配置。

### 修复

- 宿主声明了 `originClaimUrl`（在隧道或代理之后）时，团队以自身名义发出的对外请求被本机转发闸拒绝（#638）。团队 CLI 走本机回环拨号，签名的受众是回环地址，而这类宿主不认回环受众，签名只算未绑定，转发闸因此在派发前拒绝；#635 的续期重试对它无效。
  - CLI 新增环境变量 `A2A_CLAIM_AUDIENCE`（只取 origin）：设置后，签名的受众用它代替实际拨号的地址；`a2a-net status` 显示 `signed for <origin>`。
  - superagent 把它设为宿主自己名片的 origin，团队身份的签名因此绑定到本宿主。不新增回环别名，不改 `originClaimUrl` / `originClaimAudiences`。
  - 转发闸的两种拒绝分开说明：「no bound CLI signature」（改拨号地址或 `originClaimAudiences`）和「not an online local CLI deposit」（执行 `a2a-net publish`）；#635 的续期重试只在后一种时触发。线上错误码不变。

### 本版已披露限制

- 0.8.1-preview.15 一节列出的限制仍然适用。
- 升级前已失败的对外请求不会自动重发；升级后由总工沿原批准记录恢复，或重新提卡。

## 0.8.1-preview.15（预览版，已发布到 npm 的 preview 标签）

- 状态（2026-11-12）：标签 `v0.8.1-preview.15` 指向 20f6fa6（发版 PR #636）。2026-11-12T03:16:51Z 发布到 npmjs，dist-tag 为 `preview`，`latest` 仍是 0.7.0。shasum `1c5131abfd95e795a2fc22a23dfd73ead56dbc7c`，integrity `sha512-/M17Tt6UTIfA3jL8hTp6fr0IR70npn5FMH57KNFlzDIm2YKL8JrfoQd5JtLEooEx3DAQR9omw26M3bvlyVP8VQ==`。从 npmjs 回读的包与审计过的包逐字节相同。GitHub Release 为 prerelease。未发布到 Gitea。

- 基线：next/0.8 合入 master 后的合并提交（候选提交在发版 PR 里写明）。相对已发布的 0.8.1-preview.14 有下列改动。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)。
- 本版的新功能经属主在评审席会话确认（2026-11-11），并在本机市场试联（3084 测试宿主 × 工作台市场试联实例）上实测过打回重做和团队名册。

### 新功能

- 指名派工与打回重做，宿主直接执行，不靠规则文字（#627，设计 `docs/design/superagent-named-dispatch.md`）。请求正文第一行写派工行 `[A2A dispatch] {json}`；只认签名来信、画布上钉住公钥的远端成员、且其名片声明了对应能力：
  - `for`（能力 `directedSeats`）指名一个席位。总工只判接不接，接下后宿主交给指名的席位，席位忙就排队；席位不在团队、不在线或句柄失效时，宿主问请求方「等」还是「换人」（`attention-<task>-<id>`，选项固定），不自行改派。拆单时子项默认交给指名的席位。
  - `rework`（能力 `reworkReturns`，`{"of": "<被打回的那次交付的任务号>"}`）由宿主直接接成新工单「打回重做：<最初原单标题>」，交给做被打回那张单的成员；连着打回几次标题不叠加（#630）。
  - 每个席位有稳定的 `seatId`（`seat-<8 位十六进制>`），会话被替换后不变，总工也有（#632）；名册和回执的 `by` 都带上它（#634，`--by-seat-id`）。属主用 `POST /__dsh_a2a/superagent {action:'move-seat', from, to}` 把席位移到替换它的会话上。
- 名册的 `name` 和回执的 `by.name` 只给纯名字，不再带宿主拼上的「 (<句柄前 8 位>)」（#632）。
- 团队页（工作台左栏 superagent 团队）：切换团队后、新团队的状态到达前不显示旧团队的内容；当前团队和子页刷新后保留；团队选择器标出其他团队待你处理的数量（#624）。
- 左栏「规划」标签改名「待办」：它是网络的待办行动清单，与规划画布无关（#631）。

### 修复

- 获批的对外请求被本机宿主拒绝时，记录真实原因、下一步和任务号（原来只剩「exited 1:」）；因团队身份的 CLI 户口过期被拒时，先续期再重发一次（#635）。
- 以下只影响 preview.14 之后的 next/0.8，未发布过：席位同步在启动的第一轮读画布导致插件启动失败（#628）；派工行在宿主存储的网络投递头下读不到（#629）；「等 / 换人」的答复改为只读所选的选项，名字或其他字段里的「等」不再误判（#633）。

### 本版已披露限制

- 0.8.1-preview.14 一节列出的限制仍然适用。
- 指名派工（`for`）只在单元测试里走过；市场侧尚未声明 `directedSeats`。打回重做和名册已在本机市场试联上实测。
- 编制变更（市场提议、节点执行）只有设计稿（#626），待属主评审，未实现。
- 市场与团队的对应按名册的 `(host, team)`，`team` 是团队的画布地址；市场绑定里存的若是总工句柄（旧写法），该团队不能指名。

## 0.8.1-preview.14（预览版，已发布到 npm 的 preview 标签）

- 状态（2026-11-11）：标签 `v0.8.1-preview.14` 指向 6118094（发版 PR #623）。2026-11-11T19:19:36Z 发布到 npmjs，dist-tag 为 `preview`，`latest` 仍是 0.7.0。shasum `2dd68832fd38b9cea0243a6b1e5551be90e62ba4`，integrity `sha512-wcgywCAZB1+9TnZJykPX23KDF7AsBpHNiWTcCg/arVIk7N7N9oqR8JENyperpkI1x2BSQBUscAslM2mmB2NuKg==`。从 npmjs 回读的包与审计过的包逐字节相同。GitHub Release 为 prerelease。未发布到 Gitea。

- 基线：next/0.8 合入 master 后的合并提交（候选提交在发版 PR 里写明）。相对已发布的 0.8.1-preview.13 有下列改动。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)。
- 本版来自本机市场试联（3084 测试宿主 × 工作台市场试联实例）中发现的问题和属主的裁定。

### 新功能

- 总工按需求拆单（#619、#620、#622，设计 `docs/design/superagent-split.md`；属主裁定：只在需求明确要求分项时拆）：
  - 总工新工具 `superagent_split`：`asked` 必须是需求原话（宿主核对，找不到就拒绝 `not-asked`），2–6 项。
  - 原请求成为只协调的主工单，不派给成员；每一项是一张子工单，可指定成员。子工单不单独发确认、进展和正式回执；子工单的提问照样到请求方的任务上，答复交回提问的那一项。
  - 全部子项结束后只有一条结果回执：全部完成为 `completed`，开头「全部子项完成」；有一项未完成为 `failed`，开头「部分完成（有子项未完成）」并逐项写明。无论这条回执由总工还是宿主发出，都带上 `tickets`（每项的席位、状态、结局）。
  - 候选卡片上的团队规则同步改为「一个请求一张票，除非需求本身明确要求分项」。
- 回执的 `by` 带上 `role`（`router` / `member` / `observer`），请求方可以只把成员当作承接人（#611）。
- 回执的 `artifacts` 每项可带 `title`（给人看的显示文字）；`--artifacts` 也收 JSON 数组（#615）。
- 成员提问回到请求方时带上选项和推荐项（`question.options` / `question.default`），请求方可以给人可点的选项（#616）。
- 凭据访问留痕（#612）：团队人设写明只用宿主交给的工具和凭据，不找、不读、不用别的；宿主记录团队会话触及凭据文件、带 Authorization 的请求或别的会话文件的调用（只记类别、工具和遮蔽过的预览，不记读到的内容），并给属主提 P1 决策卡。只记录，不拦截。

### 修复

- 列在团队 bot 名单上的画布远端成员（例如工作台市场、对等团队的发送身份）不再被当成工人派单（#610）。preview.13 上把对等团队加成远端成员时，本地成员一忙就会往它派单并每 30 秒重试。
- 有在办工单的团队宿主在 #611 之后启动失败（取接手人角色时在开机时读画布）（#617；只影响 preview.13 之后的 next/0.8，未发布过）。

### 文档

- 团队会话用单独的系统用户（属主裁定；部署指南 `docs/archive/ops/superagent-team-user.md`，#613）。
- 团队 MCP 的正式做法设计稿（令牌只在团队宿主进程里，成员经宿主代调；#614，未实现）。
- 接市场清单补充：bot 名单、接单规则、回信身份、画布变更通知、打回重做规则（#608、#621）。

### 本版已披露限制

- 0.8.1-preview.13 一节列出的限制仍然适用（`progressOff` 无界面开关、成员不填 `artifacts`）。
- 团队会话的沙箱只限写不限读；凭据访问留痕只记录不拦截，真正限读要按 `docs/archive/ops/superagent-team-user.md` 用单独的系统用户部署（该指南尚未在节点上从头走过）。
- 拆单只在本机试联和单元测试里走过；总工是否在需求要求时拆，仍取决于总工照规则判断，宿主只核对「需求确实要求了」。
- 团队 MCP 尚未实现：在单独的系统用户落地之前，不给团队发 MCP 令牌。

## 0.8.1-preview.13（预览版，已发布到 npm 的 preview 标签）

- 状态（2026-11-11）：标签 `v0.8.1-preview.13` 指向 145aa2d（发版 PR #607）。2026-11-11T14:40:17Z 发布到 npmjs，dist-tag 为 `preview`，`latest` 仍是 0.7.0。shasum `0b3dbbfcacfe469dbaf86f8a24c4d30b3750cdab`，integrity `sha512-47+4RNNa/rmifRn37QQYYJPb6jPFvDVap7j4h4UaxT+EmU92eTiB55GJnZfSlS6Rti6rfxyfQZ4zMP9mAKnDFg==`。从 npmjs 回读的包与审计过的包逐字节相同。GitHub Release 为 prerelease。未发布到 Gitea。

- 基线：next/0.8 合入 master 后的合并提交（候选提交在发版 PR 里写明）。相对已发布的 0.8.1-preview.12 有下列改动。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)。
- 这一版是 superagent 团队接工作台市场的节点侧：节点怎么接见 [superagent 团队接工作台市场](ops/superagent-market-team.md)（#602）。

### 新功能

- 回执带上接手人、产出和结构化提问（#603，设计 `docs/design/receipt-envelope-fields.md`）：
  - 回执信封新增 `by`（接手的席位）、`artifacts`（产出在请求方系统里的编号）；`attention` 回执可带 `question`（提问编号、问题、可选答法、缺省项）。旧版本读取方忽略这些字段。
  - 带 `question` 的提问走自己的任务号 `attention-<task>-<提问编号>`，不结清原派工，可以问多次；结果仍走 `receipt-<task>`，带可机读的结局。
  - `a2a-net receipt` 和团队宿主出口认同一组开关：`--by`、`--artifacts`、`--question-id`/`--options`/`--default`。
  - superagent 团队的成员提问改用这种回执，不再走要回执、占名额的跟进路由；确认、提问和结果回执都写明接手的席位，工单结束后写的是做事的成员。
- 进展回执与轻路径（#605，设计 `docs/design/superagent-market-progress-roster.md` P1/P2）：
  - 新增 `progress` 回执（任务号 `progress-<task>-<n>`）：排队（前面几件）、在做、等待、卡住，谁在做，请求拆成了哪些工单；不结清原派工，原派工的过期时间重新计算。只发给钉了公钥、名片声明 `progressReceipts` 的调用方；限频；团队设置 `progressOff` 可关。
  - 轻路径：请求方在自己那张工单的对话里接着发的消息，由宿主直接挂到工单交给成员，不再经总工判定；别人在同一对话里发的仍由总工判。内置的 superagent 引擎没有改动。
- 名册上报（#606，P3）：团队宿主每 5 分钟、以及席位变化 30 秒后，给画布上钉了公钥、名片声明 `teamRoster` 的远端成员发一份名册（`[A2A roster]`：席位、名称、画布地址、角色、在线、手上几件、排队几件），不欠回执、不占名额。

### 修复

- 请求方的答复被转进工单、同时被总工判为「不接」时，不再先回「已转给成员」、再回一条矛盾的「团队未接」（#601）；送到成员手里的消息，即便工单结束时被放回，也在工单结束时回执结局。

### 本版已披露限制

- 0.8.1-preview.12 一节列出的限制仍然适用。
- 进展回执和名册要对端名片声明能力、并作为画布远端成员钉了公钥；本版只在单元测试里走过发送一侧，没有和真实的市场对端联调。
- `progressOff` 目前只能经设置接口或设置文件改，工作台设置页还没有开关。
- 任务号太长（`attention-<task>-<提问编号>` 超过 80 字符）时，提问退回旧的跟进路由。
- superagent 自己还不填 `artifacts`：成员报告里没有产出字段。

## 0.8.1-preview.12（预览版，已发布到 npm 的 preview 标签）

- 状态（2026-11-11）：标签 `v0.8.1-preview.12` 指向 b222802（发版 PR #599）。2026-11-11T12:07:20Z 发布到 npmjs，dist-tag 为 `preview`，`latest` 仍是 0.7.0。shasum `a35b2e4c03763205371edd6dc9625e9975e143c7`，integrity `sha512-OcEZMbJ7t6OtFjhSL3TkGEfCIHoBYSi8G7kUDjWRvKdea9oHltAeGCjm9nEnphWUSe9M0SV0yMGdyFde4wYLgw==`。从 npmjs 回读的包与审计过的包逐字节相同。GitHub Release 为 prerelease。未发布到 Gitea。

- 基线：next/0.8 合入 master 后的合并提交（候选提交在发版 PR 里写明）。相对已发布的 0.8.1-preview.11 有下列改动。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)。

### 新功能

- 向属主汇报的规范成为团队默认（#598，设计 `docs/design/superagent-owner-reporting.md`）：此前只在一位成员的自有规则里生效，其余成员只是草案。
  - 总工、成员、观察者的人设都写明：交给属主的只能是可执行建议或决策单，不交开放式问题、背景叙述或「需要更多信息」，缺口先自行缩小；建议写明动作、对象、责任入口，并标明建议／已授权／已执行；用名称不用哈希编号；进展只在改变行动或裁决时汇报；要人回答的问题只能通过工单报告的提问状态或决策卡提出，写在正文里的不算。
  - 宿主强制：总工/观察者的决策卡必须写理由（成员的工单提问卡走 `a2a_ticket_report` 的 question 路径，没有 `reason` 字段，宿主只校验选项、推荐与级别）；裁决即终局——总工或观察者就属主已裁决的同一问题再提卡，会被拒绝并带回当时的裁决（健康提醒、工具申请、对外请求不受这一条约束）。

### 本版已披露限制

- 0.8.1-preview.11 一节列出的限制仍然适用。
- 人设里的规范是给模型的说明，宿主无法逐条检查；成员偏离时，属主可用成员规则纠正。
- 「裁决即终局」按问题原文精确匹配：换个说法问同一件事仍会提上来，由属主拒绝。
- 这一版没有在界面里驱动总工会话实测「再提被拒」；这条逻辑在单元测试里用真实的宿主和工具链路走过。

## 0.8.1-preview.11（预览版，已发布到 npm 的 preview 标签）

- 状态（2026-11-11）：标签 `v0.8.1-preview.11` 指向 625c809（发版 PR #596）。2026-11-11T11:48:06Z 发布到 npmjs，dist-tag 为 `preview`，`latest` 仍是 0.7.0。shasum `afab19ea92426206ba1e5be75a5fec545a8748e5`，integrity `sha512-7Tqy8TBMVzI+QihMAaF8RAIlVvCsfeF2wfYUMx+0M+TCsbU4/hzyvQJdWIv80r52NN33Mz7PZlOLt67A/ZV03Q==`。从 npmjs 回读的包与审计过的包逐字节相同。GitHub Release 为 prerelease。未发布到 Gitea。

- 基线：next/0.8 合入 master 后的合并提交（候选提交在发版 PR 里写明）。相对已发布的 0.8.1-preview.10 有下列改动。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)；团队接工作台市场 MCP、在团队预设之外挂 ygl-trees MCP，见新的 [superagent MCP 运维指南](ops/superagent-mcp.md)（#592）。

### 新功能

- 成员和观察者默认可用主机上的全部工具（#595）：属主装的插件、接入的 MCP 服务不用再逐个放行。一律挡住的只有越出团队的工具：开新会话和子代理、插件管理、在界面里等人回答、A2A 发送和入队退队、别的角色的团队工具、超出本角色的 `mcp__ygl__*`。属主可在团队设置「成员和观察者禁用的工具」里再收紧（只有属主能改）；成员被挡时不再弹决策卡。总工不变，仍用自己那组工具、放行列表和 P0 申请卡。
- 团队向其他团队发请求（#591）：总工可为任何在办工单、成员和观察者可为自己手上的工单调用 `a2a_outbound_request`，提一张 P0 决策卡，写明对方地址、要发的原文和理由。属主批准，或由属主在设置「审批人」里指定的成员/观察者用 `a2a_decision_decide` 写明理由代批（不能批自己提的卡）。批准后由宿主以团队的 A2A 身份发出原文，对方的正式回执作为备注回到原工单。每张工单最多 3 个在途请求；需要团队的 A2A 来源已打开。
- 每个团队一个 ygl-trees 项目（#590）：宿主为每个团队自动建项目 `team-<画布名>`，派单卡写明它，成员先为本会话选中再读写，不再新建项目；总工的候选卡也写明，供 `kb search` 用。新团队不再卡在第一次写入（`no project selected`）。

### 修复

- 回执重发遇到 `-32003`（对方已记过这个任务）时（#593）：先向对方查询这个任务——已完成，或对方没有查询接口（例如工作台市场），算已送达；仍在途则继续重试；对方记为失败则算失败。此前会一直重试到次数用完。
- 一个在高负载下偶发失败的跨实例中继测试改为确定性（#594，只改测试）。

### 本版已披露限制

- 0.8.1-preview.10 一节列出的限制仍然适用。
- #595 之后，成员能用主机上的全部非越界工具：主机上装哪些插件、接哪些 MCP，由属主把关。旧的「成员和观察者额外放行的工具」不再起作用（成员本来就都能用），总工的放行列表照旧。
- 审批人是 agent：让它代批，是用属主的注意力换速度；每次决定都记下决定人和理由，属主可随时在设置里撤掉审批人。
- 团队项目需要宿主 PATH 上有 `ygl-trees`；没有时什么也不建，团队照常工作，只是没有记忆工具。
- 对外请求、团队项目、默认放行都在测试机上实测过：对外请求走了三轮（审批人按编号批、审批人自己找到卡批、属主在团队页批），三轮的回执都回到了原工单；对方是同一台测试机上的普通会话，跨主机的对外请求还没实测。

## 0.8.1-preview.10（预览版，已发布到 npm 的 preview 标签）

- 状态（2026-11-11）：标签 `v0.8.1-preview.10` 指向 de996d1（发版 PR #588）。2026-11-11T05:33:10Z 发布到 npmjs，dist-tag 为 `preview`，`latest` 仍是 0.7.0。shasum `9b300444ad8759cc030174e506e97696955f5daa`，integrity `sha512-7diUT440eYVaWkxoAMt3cHujabaKziMjnmxv2qqmhuSR5DRUbsfdOUa1Jdzfcemn48zr6nJLffIieo6x1u3K1g==`。从 npmjs 回读的包与审计过的包逐字节相同。GitHub Release 为 prerelease。未发布到 Gitea。

- 基线：next/0.8 合入 master 后的合并提交（候选提交在发版 PR 里写明）。相对已发布的 0.8.1-preview.9 有下列改动。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)。

### 修复

- 绕过 ygl-trees 的「ambiguous project」（#587）：ygl-trees 的 MCP 在 `agent brief` 和 `project show` 上丢掉显式的 project（ygl-trees#260，0.122.0 仍在），工作区里有多个项目时，每张工单的第一步都会失败。派单卡写明报错补救：遇到这个报错，先用 `mcp__ygl__write domain project action use` 为本会话选中项目，再调一次（每个团队会话有自己的选择，不影响其他会话）；人设是预防式写法：先为本会话选中团队项目，每次调用都带 project。总工只读，改用带 project 的 `kb search`。

### 本版已披露限制

- 0.8.1-preview.9 一节列出的限制仍然适用。
- 这是人设和派单卡文字的变化，绕过办法在测试机上由成员自行验证过（先 `project use` 再 `agent brief`）；ygl-trees#260 修复并在各主机升级后，这几处会删掉。
- 不用团队预设、自行挂载 ygl-trees MCP 的会话没有独立的 `YGL_SESSION`，在那里 `project use` 会影响共用默认选择的其他进程，不建议照做。

## 0.8.1-preview.9（预览版，已发布到 npm 的 preview 标签）

- 状态（2026-11-11）：标签 `v0.8.1-preview.9` 指向 c89c48b（发版 PR #585）。2026-11-11T05:15:05Z 发布到 npmjs，dist-tag 为 `preview`，`latest` 仍是 0.7.0。shasum `7b8938ab9b388233eff342df9ac150c0f40c70bf`，integrity `sha512-6ZCEGAjFPdKgfQI2/nbAKvGpMD0XKQYjc7cLeTt+vqo21OZBY8bMQasFQmkuSWTTcIMBJKT1Y8Fk8Akt+ZINiw==`。从 npmjs 回读的包与审计过的包逐字节相同。GitHub Release 为 prerelease。未发布到 Gitea。

- 基线：next/0.8 合入 master 后的合并提交（候选提交在发版 PR 里写明）。相对已发布的 0.8.1-preview.8 有下列改动。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)。

### 修复

- 总工或成员缺了团队工具时自动补回（#584）：角色会话的工具清单按同步那一刻会话里看得到的工具计算，并一直缓存到角色变化。若某次同步发生在本插件的团队工具（如 `superagent_*`）还看不到的时候（例如主机重启、恢复会话时），总工会一直看不到派单工具，重启和重新保存设置都不能恢复。现在清单缺了本插件的团队工具时，会在该会话下一轮开始时重新计算；清单完整时不重算。缺工具时日志记一次 `does not see …`。

### 本版已披露限制

- 0.8.1-preview.8 一节列出的限制仍然适用。
- 测试机上没有复现出"同步那一刻看不到团队工具"的现场；本修复在测试机上验证的是重启后总工照常用 `superagent_route` 接单，没有缺工具的警告。已经缺工具的总工会话，升级后在该会话里正常发一轮消息即可补回。

## 0.8.1-preview.8（预览版，已发布到 npm 的 preview 标签）

- 状态（2026-11-11）：标签 `v0.8.1-preview.8` 指向 ce9b5c0（发版 PR #582）。2026-11-11T03:33:16Z 发布到 npmjs，dist-tag 为 `preview`，`latest` 仍是 0.7.0。shasum `2714da281f284d5c27b1fdd31cfb45dd456adee9`，integrity `sha512-45xXREpBCzdR0efJIjHY3PwcQgSMEQViONnd7xofebdGWXAlDUgnDNJ54Rlq7J8vWz1c2H/3ZM6ngg7nlyS+XQ==`。从 npmjs 回读的包与审计过的包逐字节相同。GitHub Release 为 prerelease。未发布到 Gitea。

- 基线：next/0.8 合入 master 后的合并提交（候选提交在发版 PR 里写明）。相对已发布的 0.8.1-preview.7 有下列改动，都是 DSH 版本兼容修复。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)。

### 修复

- 在 DSH 0.2.1 上也能用定时工具（#579）：DSH 0.2.1 的定时工具是 `schedule_create` / `schedule_list` / `schedule_update` / `schedule_delete`，没有 `target` 参数，任务固定属于调用的会话；DSH 0.2.2 是 `schedule_create` / `schedule_edit` / `schedule_list` / `schedule_view`，`target` 必填。此前团队会话的守卫要求 `target: this_session`，在 0.2.1 上每次创建都被拒，`update` / `delete` 也被隐藏。现在不带 `target` 放行，显式写其他 target 仍拒绝，两代的工具名都在角色清单里。
- `a2a-network` 技能能加载了（#580、#581）：0.8.1-preview.4 起技能能出现在列表里，但每次加载都报 `loaded skill "a2a-network" source must be a string`，DSH 0.2.1 和 0.2.2 都是如此。注册时补上了 DSH 要求的 `source`。

### 本版已披露限制

- 0.8.1-preview.7 一节列出的限制仍然适用。
- 定时工具在 DSH 0.2.2 的测试机上验证过（成员建、列、查本会话任务）；DSH 0.2.1 上没有在测试机复现，验收方法：不带 `target` 创建，`schedule_list` 读回 id，`schedule_update` 后 id 不变，`schedule_delete` 后列表里没有。
- 技能加载在 DSH 0.2.2 的测试机上验证过（修复前报错、修复后返回技能正文）。

## 0.8.1-preview.7（预览版，已发布到 npm 的 preview 标签）

- 状态（2026-11-10）：标签 `v0.8.1-preview.7` 指向 1515f8b（发版 PR #577）。2026-11-10T17:06:55Z 发布到 npmjs，dist-tag 为 `preview`，`latest` 仍是 0.7.0。shasum `7bf03aabf1e620a775c7ca071f44691c6a2ac32a`，integrity `sha512-Gf/8UblYfXdIzPcx130WfJ648iqKZNsi6dOGFxxN1gbJ04EGNpFzvGaqztIM+zNjz+rTzQu8KfuLwiMFxx5rjQ==`。从 npmjs 回读的包与审计过的包逐字节相同。GitHub Release 为 prerelease。未发布到 Gitea。

- 基线：next/0.8 合入 master 后的合并提交（候选提交在发版 PR 里写明）。相对已发布的 0.8.1-preview.6 有下列改动。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)。

### 修复

- 运行中新建的团队，总工看不到 `superagent_*`（#576）：新团队在进入团队登记之前就通知了工具列表，总工因此一直按"不在团队里"处理，普通工具被拒，派单工具又不显示。现在团队登记之后会再通知一次。升级前已经卡住的会话，升级后在团队页对该团队重新保存一次设置即可恢复。
- 团队 ygl-trees 工作区由宿主创建（#576）：`db init` 不在 MCP 里，总工没有 shell，成员的 shell 又只能访问自己的目录，所以没人能建库，ygl 工具一律回答没有数据库。现在宿主启动时，如果团队工作区（`SUPERAGENT_YGL_HOME`，未设则为主目录下的 `.ygl-trees-superagent`）没有数据库，就自己执行 `ygl-trees db init`。宿主的 PATH 上没有 `ygl-trees` 时什么也不做。
- 人设说明（#576）：`ygl` 只是 MCP 服务器名，命令是 `ygl-trees`；缺库由宿主处理；总工缺 `superagent_*` 工具时只说一次，不再用其他工具试探。
- CLI 的 `whoami` / `publish` 打印可直接打开的身份卡地址（#571）。

### 新功能

- 申请角色以外的工具（#575）：团队会话调用了角色不允许、但可以放行的工具，或者用新工具 `a2a_tool_request` 按名申请时，宿主给属主提一张 P0 决策卡，属主必须明确选择。批准后该工具写进团队设置 `extraTools`，立即对该团队的成员和观察者（或总工）生效；拒绝后 24 小时内不再询问。团队页设置里可以看到并撤回已放行的工具。跨出团队边界的工具（路由、发文件、入队退队、子代理、其他会话、ygl 与定时任务工具）永远不能申请。

### 内部

- `src/index.ts`、`src/superagent/host/index.ts` 回到行数棘轮之内（#573）；S 层监督材料 v24 不再把 vendored 上游计入模块上限（#574）。没有行为变化。

### 本版已披露限制

- 0.8.1-preview.6 一节列出的限制仍然适用。
- 放行工具背后的插件是否可信由属主判断，宿主无法核实它是否在沙箱里；决策卡写明这一点，并默认推荐拒绝。工具申请在测试机上走通了申请、批准、撤回；放行后成员会话里工具立即可见，由单元测试覆盖。
- 宿主建库只在启动时做；改了 `SUPERAGENT_YGL_HOME` 要等下次重启才会建。
- 工作台市场已能聚合 ygl-trees MCP，但本版仍由预设直接启动 `ygl-trees mcp`，还没切到市场。

## 0.8.1-preview.6（预览版，已发布到 npm 的 preview 标签）

- 状态（2026-11-10）：标签 `v0.8.1-preview.6` 指向 f0309d6（发版 PR #568）。2026-11-10T11:15:07Z 发布到 npmjs，dist-tag 为 `preview`，`latest` 仍是 0.7.0。shasum `5f3ed3b3df3f94cd398ee00a8eee746d219f790a`，integrity `sha512-PkCv0A65YLqxQFbLDD/7XJtPAGj7Om4D46QjhaGObmUtyYuVuX/+bivtdfvg1SIGuhrg2B4dnjeEi/w0MrNDtg==`。从 npmjs 回读的包与审计过的包逐字节相同。GitHub Release 为 prerelease。未发布到 Gitea。

- 基线：next/0.8 合入 master 后的合并提交（候选提交在发版 PR 里写明）。相对已发布的 0.8.1-preview.5 有下列改动。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)。

### 新功能

- 派单卡写明 ygl-trees 步骤（#558）：成员手上有 ygl 写工具时，派单卡里写明开工先 brief、过程中记依据、ready 前 `kb add`；`a2a_ticket_report` 新增 `ygl` 参数，ready 时没填会被提醒一次，第二次照收。
- 团队独立的 ygl-trees 工作区（#560）：团队写入 `SUPERAGENT_YGL_HOME`，没设就用主目录下的 `.ygl-trees-superagent`，不再写进属主的个人工作区；每个团队会话的 ygl-trees 服务有自己的会话身份。部署后先用 `ygl-trees db init` 建一次这个工作区。
- 团队页搜索与设置保存历史（#561）：按文字、id、链接、`#尾号` 查需求和工单；每次保存设置都记下谁、何时、改了哪些字段。
- 自检主动提醒（#562）：每 15 分钟自检一次，出现新问题就给属主提一张 P2 决策卡，同一问题不重复提，问题消失后自动收回。
- GitHub Issue 接单（#565）：团队设置打开 `sources.github` 并列出仓库后，点名 `@superagent` 或打 `superagent` 标签的新 Issue 成为需求，只认 `allowed.github` 里的账号；回复以 `[superagent]` 写回 Issue；`allowed.github` 可从仓库协作者同步（只加不删）。改 GitHub 相关设置需要属主登录。
- 可编辑的两段提示词（#567）："沟通方式"和"交付要求"可在团队页补充，各 4000 字以内，和预设冲突时以预设为准；修改需要属主登录。
- 总工、成员分别选模型（#566）：团队设置里分别指定，宿主在保存设置、成员加入、会话加载时切换；每个会话最近一次的切换结果（含失败原因）显示在团队状态里。

### 本版已披露限制

- 0.8.1-preview.5 一节列出的限制仍然适用，其中"成员按人设使用 ygl-trees 不可靠"一条已由 #558 改善，现场试单验证过完整闭环。
- 团队页搜索、设置保存历史（#561）、主动提醒（#562）、可编辑提示词（#567）有单元测试和前端测试，没有在测试机上完整走过界面。
- 切换模型时，DSH 会同时把该模型存为这个实例新会话的默认模型（DSH 自身行为）。团队跑在专用配置里，影响只限于团队实例。模型和推理强度要是 DSH 支持的组合，不支持的会失败，原因显示在团队状态里。
- GitHub Issue 接单需要宿主上的 `gh` 已登录，并且对列出的仓库有读取和评论权限；每分钟轮询一次，失败后退避，最长 15 分钟。新开的 PR、默认分支 CI 还不会成为需求。

## 0.8.1-preview.5（预览版，已发布到 npm 的 preview 标签）

- 基线：next/0.8 合入 master 后的合并提交（候选提交在发版 PR 里写明）。相对已发布的 0.8.1-preview.4 有下列改动。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)。

### 新功能

- 工单准备命令与并发上限（#552）：团队设置里可以填一条准备命令，派单前在成员的工作区里运行（失败按派单失败重试）；可以限制同时进行的工单数，只拦新派的单。
- 团队自检（#552）：总工或成员的会话没加载、工单 60 分钟没有动静时，右栏顶部显示提示；宿主启动唤醒会话期间不报（#553）。
- 右栏合成一个视图（#553）：待决策的卡片放在提需求输入框上方，不用再切标签页。
- 团队会话的定时任务（#554）：总工、成员、观察者都能用 DSH 的定时工具，但只能给自己的会话排；到点送进来的消息不算属主本人的话。
- `a2a_whoami` 对所有角色开放；新增只读的 `a2a_ticket_read`：成员只看自己手上的工单，观察者还能看本团队的工单和最近的决定（#554）。
- 决策卡可以附文件（#557）：总工、观察者提卡，以及成员带问题汇报时，可以把自己工作区里的文件附上（最多 16 个），卡上列出来，属主可以直接下载；属主做决定时也可以上传或拖入文件，引用行随决定交给总工或接单成员。
- ygl-trees 作为团队记忆（#555、#556）：三个预设挂上 ygl-trees 的 MCP 服务（`ygl-trees mcp`，宿主 PATH 上要有 `ygl-trees`）。总工只能读，开单前先查以前的工作；成员和观察者还能写、验证、体检，开工先 brief，过程中记依据，完成前记下可复用的经验，并在报告里写明 id。

### 本版已披露限制

- 0.8.1-preview.3 一节列出的限制仍然适用（其中两条已在 preview.4 解决）。
- 每个会话最多 2 个活跃定时任务目前只靠人设约束，宿主没有硬限制。
- 宿主 PATH 上没有 `ygl-trees` 时，团队会话拿不到 ygl 工具，只会说明调不到；插件不负责安装 ygl-trees。会话 shell 里的 ygl-trees CLI 受沙箱限制，只能用自己目录里的工作区。
- 决策卡上的文件走文件通道，只保留 24 小时；过期后卡上仍列着，下载会提示已过期。
- 成员按人设使用 ygl-trees 不可靠：现场试单中总工查了 ygl-trees，成员没有用。把步骤写进派单卡的改进（#558）不在本版。
- 准备命令、并发上限和右栏合并视图有组件测试和集成测试，现场验收没有做完。

## 0.8.1-preview.4（预览版，已发布到 npm 的 preview 标签）

- 基线：next/0.8 合入 master 后的合并提交（候选提交在发版 PR 里写明）。相对已发布的 0.8.1-preview.3 有下列改动。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)。

### 修复

- `a2a-network` 技能重新出现在 DSH 的技能列表里（#550）。之前插件读不到技能服务，注册被静默跳过。

### 改进（#549）

- 决策卡归档修剪：已决定的卡保留 30 天、最多最新 500 张，工单结束的成员卡清掉，等待中的卡不删。
- 画布页标出本实例所有团队的画布和角色，不再只标团队页当前选中的那支。

### 本版已披露限制

- 0.8.1-preview.3 一节列出的限制仍然适用，其中「画布页的角色标记只跟随团队页当前选中的团队」「决策卡没有归档修剪」两条本版已解决。

## 0.8.1-preview.3（预览版，已发布到 npm 的 preview 标签）

- 基线：next/0.8 合入 master 后的合并提交（候选提交在发版 PR 里写明）。相对已发布的 0.8.1-preview.2 新增下列功能。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)。

### 观察者（#530、#531）

- 新预设 `superagent-observer`：加入画布团队后是成员，多一个开单工具。开的单交总工接单派发。

### 右栏（#533–#535、#543、#544）

- DSH 右栏新增「提需求」：选团队、写需求，可上传或一次拖入多个文件。
- 右栏新增「待决策」：决策卡带选项、推荐项和级别 P0–P3。P2、P3 可一键批准，P0、P1 必须选定后确认。
- 总工的建议、观察者的提议和成员的提问都用决策卡。总工和观察者的卡决定后成为属主的需求，成员的卡回到原工单。

### 多团队（#536、#539、#540）

- 同一 DSH 实例可以跑多支团队，团队页可切换和新增。原团队的数据不动，不带 `teamId` 的调用仍指原团队。
- 右栏可以选已建链实例上的团队。跨实例发送算当前会话的消息，对方按自己的规则处理，不算属主本人。

### 直接对话（#537、#538、#542）

- 在总工会话里提工作需求直接开单，不再先确认；结果也写回对话。
- 属主直接跟成员、观察者对话不需要工单，也不再影响成员手上的工单。这一项修了一个缺陷：持单时的聊天回复曾被记成工单的 `waiting` 汇报。

### 文件通道

- 授权给画布团队的文件，同主机的画布成员现在能拉取（#534）。之前会返回 `not-granted`。

### 本版已披露限制

- 0.8.1-preview.1 和 preview.2 列出的限制全部仍然适用。
- 属主决定先发版：本版发布时，全量回归还在跑；现场验收 12 项已全部通过。回归结果记在发版 PR 上。
- 真人从访达拖入文件、两台真实主机之间的跨实例发送，只有组件测试和集成测试，还没有现场验收。
- 总工必须用决策卡提建议靠提示词约束，宿主拦不住文字建议。决策卡的级别由发起方标注。
- 画布页的角色标记只跟随团队页当前选中的团队。
- 决策卡目前没有归档修剪。

## 0.8.1-preview.2（预览版，已发布到 npm 的 preview 标签）

- 基线：next/0.8 合入 master 后的合并提交（候选提交在发版 PR 里写明）。相对已发布的 0.8.1-preview.1，新增默认开启、团队页编辑入口、成员规则与派单规则。npm 上用 `preview` 标签发布，`latest` 不动，要装必须写明版本号。
- 默认行为变化：没写 `superagent` 这个键的主机升级后会运行团队引擎，空转到绑定团队为止；不想要的主机配 `superagent: false`。
- 升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)。验收结果记在发版 PR 上。

### superagent 团队默认开启（属主 2026-11-09）

- `superagent` 默认从 `false` 改为 `true`：不用改配置、不用重启，属主在画布上组队并在「团队」页绑定即可。想关的主机配 `superagent: false`。
- 没绑定团队的主机上，引擎只是空转，不接单、不开团队地址、不发任何消息；会多出 `<a2a home>/superagent/` 目录和可用的「团队」页。
- 不在团队里的会话看不到团队的 8 个工具（`superagent_*`、`a2a_ticket_*`）；会话成为总工或成员时才显示。
- 独立的 `a2a-net serve` 节点没有会话，始终不跑引擎。

### 成员规则、派单规则与属主批准（设计 superagent-router-owner-asks）

- 每个成员有自己的角色和接单规则，总工有团队接单规则和派单规则。候选卡片列出成员的角色、规则和忙闲；成员设了角色或规则后，总工接单必须点名成员，工单只等这个成员。
- 规则在对话里改：成员只能提议自己的，总工只能提议团队的；你本人回复之后才生效。接单模式、机器名单等只有你能改。
- 总工会话里说「帮我开个工单」，总工把你的原话提交成需求，走正常接单流程。
- 「团队」页展示每个成员的角色、规则、待确认的修改和最近修改，也可以直接编辑；页面改规则需要已登录的 DSH 界面。

### 团队页的编辑入口（#525）

- 「团队 → 设置」可以编辑接单规则、允许发需求的机器、成员的仓库、PR 上算人的 GitHub 账号、送审地址。保存时只写改过的项。

### 本版已披露限制

- 0.8.1-preview.1 一节列出的限制全部仍然适用。
- 程序只能证明属主在提议之后说过话，同意还是拒绝由模型理解；每次生效都记录提议和属主的原话，页面上看得到。
- 页面改规则靠 DSH 界面的登录；和界面同一系统用户、能读到登录 cookie 的进程不在这项检查的防护范围内。对话改规则不受影响。

## 0.8.1-preview.1（预览版，已发布到 npm 的 preview 标签）

- 状态（2026-11-09）：标签 `v0.8.1-preview.1` 指向 4efc1f6。2026-11-09T06:40:21Z 发布到 npmjs，dist-tag 为 `preview`，`latest` 仍是 0.7.0。shasum `e962e8e52433ddc09b6aab246d396d1d9e36702d`，integrity `sha512-ERj1ydkRiWgO3rYcf7bQCManbnYQiGfBn3Iv9d8rS/jG5OZMD5rGZdmFeV4Kzr+oopgR2ZKvm4h56LT2ffwWfw==`。从 npmjs 回读的包与审计过的包逐字节相同。未发布到 Gitea 私仓。
- 安装时写死版本号，并显式指定作用域 registry：`--@nelsonlongxiang:registry=https://registry.npmjs.org/`。
- 下文是发布前的候选说明，原样保留。


- 基线：next/0.8 合入 master 后的合并提交（候选提交在发版 PR 里写明）。这是 0.8.1 的预览版：npm 上用 `preview` 标签发布，`latest` 不动，要装必须写明版本号。相对已打标签、未发布的 v0.8.0（d691926 → 3fd979f），合入 #425–#522。CLI、回执协议、账本与信箱格式都不变；改动集中在可选的 superagent 团队，另有两处移除（见下）。
- **0.8.0 不发布，由 0.8.1 取代。** v0.8.0 标签保留不改写；npmjs 上从 0.7.0 直接到本预览版。0.8.0 一节的全部内容都包含在本版里，升级、回退照 [0.8.1 升级检查](ops/0.8.1-upgrade-check.md)。
- 默认不变：不配置 `superagent: true` 的宿主不受 superagent 改动影响；native-teams 桥与办公室舞台的移除对所有宿主生效。本节是候选说明；版本号就位不等于发布或部署授权。
- 验收：每条现场验收的结果记在发版 PR 上。

### 工单跟随 PR，并可送审（#516、#517、#519，设计 [superagent-pr-follow](design/superagent-pr-follow.md)）

- 成员用 `a2a_ticket_report` 的 `pull_request` 报告它开的 PR 后，工单等到这个 PR 合并或关闭才结束，等待期间不占成员。请求方在此期间收到的是确认（acknowledged），PR 结束后才收到正式结果。
- 团队宿主用运维者登录好的 `gh` 读这些 PR（60 秒一轮，读失败退避到 15 分钟，并显示在「团队」页；读失败不会结束工单）。插件不存令牌。
- PR 上的新评论和评审会送回工单的成员。只有 `allowed.github` 里的登录名算人，默认为空。
- 成员用 `a2a_ticket_ack` 接手 PR 上人写的评论时只做记录，不往 PR 上发内容；接手后工单等成员报告完才结束，没接手的评论在工单结束时交给总工（#519）。
- 设置 `reviewer`（一个 A2A 地址，须在属主的链接集内）后，每个工单的 PR 在每个新 head 上都发一次送审请求，只带 PR 引用。评审结果显示在「团队」页和工单上，只供合并的人参考：成员和宿主都不会合并。

### superagent 团队：现场运行修复（#494–#501）

- 暂停团队会同时暂停派工；团队画布由属主管理，舰队的画布操作不能改已绑定的团队画布（#494）。
- 成员的槽位跟随它的回合；`a2a_ticket_report` 必须写明工单号（#495）。
- 属主可以在「团队」页回答 agent 发起的工单的提问；从终端（`a2a-net` 经属主凭据）提的需求算普通消息，不算人；后续消息先确认，工单结束时再给正式结局（#496）。
- 团队宿主改了 `dshHome` 时也能读会话日志；规划视图给远端成员标「成员 · 仓库（远端）」（#497）。
- 成员的例行步骤自己选默认值，只把必须由人决定的事提上来（#498）。
- 规划视图的节点卡片加高到 68px，分三行显示名字、角色、描述和工作状态，角色标签不再把成员的名字挤掉（#521、#522）。已保存的布局不用动；上下间距小于 68px 的卡片可能略有重叠，「一键重排」按新高度排列。
- 写错工单号或候选号会被拒绝，并列出当前开着的编号（#499）。observe 模式下，总工按卡片的写法把「本来会接」的候选判成 accept 并写明规则（#501）。

### CLI（#513）

- 空的环境变量按未设置处理；`report` 发到 CLI 所在主机的 zone。

### 移除 native-teams 桥
- `@nelsonlongxiang/dsh-native-teams` 早已弃用，对接它的桥一并移除：`nativeTeamsA2a` 服务接口、`src/teams-bridge.ts`、`src/legacy/teams-bridge-inbound.ts`、路由里的三处分支、目录里的注册表行，以及配置 `nativeTeamsInbound` 和 `nativeRoundWaitMs`（配置里还写着这两项的主机要删掉）。
- 接收端仍认老节点回复里的 `bridge: 'native-teams'` 标记：0.7.0 及更早、开着这座桥的对端，其轮次不发回执，不记成欠账。

### 许可证与办公室舞台（#470、#471）
- 包内现带 `LICENSE`（MIT）、`THIRD_PARTY_NOTICES.md` 与 `docs/licenses/`。
- **移除办公室舞台 `/__dsh_a2a_canvas`**：`stage/` 子包、`assets/stageDist` 与该路由一并删除。它自工作台上线后没有入口，只是展示页，也是 LimeZu 贴图等第三方义务的来源。组队、规划板和 `/__dsh_a2a/canvas-layout` 不受影响。书签指向该地址的用户请改用工作台 `/__dsh_a2a_nexus/`。0.7.0 及更早的发布版和此前的 git 历史仍含这部分内容。

### 属主重判与总工备注（设计 superagent-reevaluate-note）
- 属主可让总工重新判断一条被拒的需求：团队页「提需求」的线上「重新判断」，控制面 `{ action: 'reevaluate', trigger_id }`，或 `a2a-net superagent reevaluate <trigger id>`。总工收到时卡片标明是复判。已经拿到正式结局的 A2A 消息不重判（任务已结清，请发送方重发）。
- 总工新工具 `superagent_note`：给在办工单的成员补一条事实（成员收到「note from the router」），只告知、不授权。
- 总工预设人设与 #456 后的卡片口径对齐：重复请求并入，不再接第二张。

### 配置承诺按文档生效（属主裁定 #453、#454）
- `asyncNudgeDelayMs: 0` 现在真的关闭催办（此前 0 会立刻催办，与 README 和配置注释相反）。已配成 0 的主机升级后不再催办。
- 属主面板热改 `teamScopeInfo` 后，`a2a_status` 与 `a2a_probe` 也立即按新值收窄或放开（此前只有 `a2a_teams` 即时，另两个读启动值）。

### superagent 总工看得见自己读到的东西（总工判断力验收）
- 修正：superagent 各工具此前只把「ok」交给模型，总工用 `superagent_read` 读到的工单与候选、`superagent_route` 的工单号和被拒项都看不见。现在模型看到调用返回的内容（JSON，超过 12,000 字符截断并注明）。
- 候选卡片列出团队在其他会话线上的在办工单（最多 20 张，新的在前）；与在办工单重复的请求要并入（`attach`），不再接成第二张。
- 候选卡片写明：人只提问、不要求干活时，用 `superagent_reply`（`answer`）回答后仍要用 `superagent_route` 判为 `ignore`；每个候选都以一条 route 结束，否则到期后回来重判。
- 总工转问（`superagent_reply` 的 `attention`）：发给人的只有正文；正文里没有成员问题原文时，宿主把原题放在正文前面，人在自己的会话线上就能看到要回答什么（验收 RJ8）。
- 团队设置改动会告诉受影响的在办工单（上游 PolicyEffect）：工单所依据的规则改了或关了、团队不再接 agent 发起的工作（接收模式不是 auto）、请求方不再被允许发起工作——成员收到一条用文字写明的 `[superagent input]`；只告知，不停止也不扩大工单。此前宿主改设置时不告诉在办工单。

### superagent 团队：智能体预设（#432、#437、#438）

- 插件在 bundle 层随附两个智能体预设：`superagent-router`（总工：文件只读，前台命令与等待最多 5 秒，不开子代理）和 `superagent-member`（成员：工作工具，前台命令 5 秒后转后台，不开子代理），改编自上游 dsh-superagent 的主会话与执行器预设。角色边界由预设本身决定，不靠卡片里的提示词。
- 宿主在保存设置、画布加成员、`serve` 时核对：总工或成员的会话跑在别的预设上就拒绝；为别的团队服务的会话不是成员预设时不接新活（停止仍可达），状态报 `servesProblem`。未加载的会话、或宿主没有预设注册表时不检查。

### superagent 团队：团队就是一支画布团队（v5，#441–#447）

- 属主在画布上组队（总工与成员，本机或其他主机），在「团队」页绑定画布并从中指定总工；成员从画布读出、不再在设置里点名，`add-remote-member` 取消（远端成员就是画布远端槽，公钥由画布钉住）。画布增删成员即成员池增删；工单进行中被移出的成员收到停止通知，工单在另一成员上重派。一个会话只担一个团队角色。
- 团队的 A2A 地址就是画布地址 `<zone>/canvas/<名字>`（其他主机写 `@<fp8>`）。发到这里的请求进团队信箱、不落成员会话；团队的回执和后续由宿主进程面代团队发出（`onBehalfOf` 按请求方原样拼写），请求方账本按 host-face 结清。直接发给团队内部句柄被拒（`[superagent-team-address]`）；同步路由立即答复已送达。
- 其他主机上声明了团队的会话可向团队画布提需求（需要团队宿主属主以画布远端引用建立链接）；请求方主机只把团队的代发回执当作那一条请求的答复接收。
- 成员主机按画布 id 为团队服务：`serve { team: '<zone>/canvas/<名字>@<fp8>' }` 取代 `serve-team`。
- 规划视图标出团队画布（「superagent 团队」）和总工、成员的角色与仓库。
- 设计记录见 [superagent-v5-canvas-team](design/superagent-v5-canvas-team.md)。

### 从 0.8.0 之前的团队升级

- 升级后团队处于未绑定：存着的总工保留，存着的成员池丢弃，在途工作留在原成员上不动。属主在画布上组队并绑定后恢复；请求方改用画布地址；成员主机用 `serve { team }` 重新服务。

### superagent 团队：运维负载暴露的问题（#427–#436）

在本机运维团队（真实仓库的文档核对工单）上跑出来的问题，逐个修复：
- 团队地址收到的每条 A2A 消息都有正式结局：不接的（observe、名单外、agent 不能给的停止、总工忽略）收到带原因的 `rejected` 回执；作为后续送进工单的，在成员拿到后收到 `completed` 回执。此前这些消息在发送方一侧只能变成死信（#431）。
- 成员按仓库分工：设置里给成员标 `repos`，总工接单时写明仓库，工单只派给该仓库的成员、排队时不挡后面的工单（#429）。
- 派工卡片：worktree 建在 `.worktrees/<工单>` 并写进 `.git/info/exclude`，在成员沙箱之内（#434、#436）；成员自己报完成或 dropped 后不再收到「已不归你」，省掉一整轮模型调用（#436）。
- 总工卡片写明「一个需求一张工单、不拆、不写计划」优先于其他技能里的路由说法（#427）；成员提问的答复按真实 attention id 识别（#428）。
- 工作台「团队」页：轮询不再每 3 秒重建页面（不丢点击、焦点和输入）（#425）。
- 测试：等待统一用 `vi.waitFor`（#426）。文档核对的 worker PR：README_zh 的安装与「你能得到什么」两节按代码改正（#430、#433）。

### 0.8.1 已披露限制

- 0.8.0 一节列出的限制全部仍然适用。
- 预览版尚未在两台真实机器之间验收：跨主机成员的现场验收是同一台机器上的两个宿主进程。
- 工单跟随 PR 依赖团队宿主上已登录、能读到目标仓库的 `gh`；读不到时工单保持打开，「团队」页显示原因。
- 总工和成员都是长期会话，上下文会一直增长，插件不主动压缩或换会话，靠宿主自身的压缩。验收环境里总工跑到约 53 万 token（配置的上下文窗口为 100 万）时还没有压缩，单步耗时没有因此明显变长；几个大上下文会话同时用一个模型服务时，单步会到几分钟。
- 一次批量并入工单的多条消息，成员只看到第一条的正文。
- 成员报告转给总工的那一步不持久，团队宿主此时重启会丢这一次转告（工单和报告本身还在）。
- A2A 线上的往来不在「团队」页显示。总工接单时写的备注和名字不会带到工单上。工单结束不通知总工。
- 跨主机成员拿不到团队授予的文件。上游的 `dismiss`、`unsubscribe`、`markUnrelated`、`followForContext` 未接入。
- 预设核对依赖宿主的预设注册表（`agentPresets.inspectCompositions`）；没有时不拦截，只靠角色工具守卫。
- 画布团队由团队宿主独有；多主机共有一支画布团队不在本版。
- 名片 `superagentTeam` 是未签名发现数据，只放宽请求方自己的发送侧范围；送达与结清仍由目录（按名片归属）和团队宿主的准入、请求方的回执核对决定。
- 机器（A2A 机器名单）发起的工单，成员的提问回到请求方的 A2A 会话；请求方是机器时，系统里没有人能回答，工单停在「待你回答」，没有超时或升级。运维使用时把需要人裁定的问题放到人所在的地方（如仓库 issue）。

## 0.8.0（已打标签，未发布，由 0.8.1 取代）

- 基线：next/0.8 合入 master 后的合并提交（候选提交在发版 PR 里写明）。相对 v0.7.0 合入 #372、#375、#376–#423。选 minor：新增 CLI 命令与回执信封的 `disposition` 键（对外契约变化），新增可选的 superagent 团队。
- 默认不变：不配置 `superagent: true` 的宿主不加载团队引擎、不建团队地址、不改路由。
- 升级、回退与可复现打包见 [0.8.0 升级检查](ops/0.8.0-upgrade-check.md)。本节是候选说明；版本号就位不等于发布或部署授权，tag、发布与部署另行安排。

### superagent 团队（可选，`superagent: true`；#409–#422）

按 superagent 自身的定义实现：领域层是原样内置的上游引擎（`src/superagent/upstream/`，钉住 8c32a9d，`scripts/superagent-upstream.mjs` 守住逐字节一致），a2a 只做传输层。

- 一个需求一张工单：总工（router）只决定接不接、结不结，不拆任务、不写计划；成员是属主指定的固定会话池，一人一个名额，满了排队，从不新开会话（#410、#413）。
- 需求来源：工作台「团队」页和 `a2a-net superagent request`（属主凭证，明确授权）；A2A 团队地址由宿主持有的 CLI 身份承接，按机器名单与接单模式（off / observe / auto + 规则）判定，接收不占目标名额（#411、#412）。
- 跨主机成员：派工与报告是钉住公钥的签名宿主间请求；未签名或签名不符一律拒绝并计数（#414、#417）。
- 角色工具：总工只见 `superagent_*`，成员只见工作工具与 `a2a_ticket_*`，由宿主全局守卫执行；可见性按会话自己的作用域收窄（#415、#418）。
- 人的追问按 trigger id 被成员接下（`a2a_ticket_ack` / `a2a_ticket_handback`），成员读到即标记；工单结束时仍未读的追问交总工评估，不丢（#419）。机器的消息只作上下文，不能经成员以 dropped 结束工单（#420）。
- 请求方确认：机器的请求成为工单时，团队发一张 `acknowledged` 回执（任务 `ack-<task>`）。请求方的欠账不结清，退出队列计数，过期改为确认后 7 天。工单出结果前的回复（成员提问、通知）作为同一会话的后续消息发出，正式回执留给结果；工单不经结果就结束（停止、关闭或总工未转发）时，宿主自己补发结束回执（#421、#422）。
- 工作台「团队」页：待你处理、需求、工单、团队、设置五个视图（#416）。
- 验收：判据 v4 共 31 条（需求→工单、固定成员池、结果回到原线程、追问、排队、问答、拒绝与计数、跨实例成员、CLI 与机器、请求方欠账的确认与过期），两个实例上的全新一轮全部通过；运行与归档留在验证器工作区。

### CLI 与回执（#379–#399）
- `a2a-net inbox --after <cursor>`：调用方自持游标的可重放读取，报告被上限挤出的条数（#379）。
- `a2a-net route --json` 附 `class: sent | gone | retry`（#381）。
- `a2a-net thread <context_id>`：按 context 只读读取一段往来（入向邮件 + 本身份发出的路由），分页（p1-context-read）。宿主从这一版起在每条 CLI 邮件上记 `task_id`、`context_id`，wire 面投递到邮箱的应答也带回 `context_id`；老宿主投递的邮件没有这两个字段，`thread` 计入 `unscoped`。CLI 在身份目录下新增 `sent.jsonl` 发件日志（0600，1 MiB 轮转一代，只在本机）。
- `a2a-net receipt <task_id> [--attention] <一句话>`：CLI 身份发正式回执的唯一命令（p1-receipt-cmd，回执语义变化，S14）。回执 v2 信封新增可分支键 `disposition`（`result` / `attention`，闭集），既有 `outcome` 不变；attention 回执结清原任务但不写 outcome，账本归档行、`tasks --json`、`a2a_tasks`、CLI 信箱里的回执行都带 `disposition`，attention 行显示为 `unclassified`，不显示 completed。回执走固定 task id `receipt-<task_id>`，一个任务只有一张回执。旧主机忽略这个新键，仍按头行结清。见 [receipt-envelope-v2](protocol/receipt-envelope-v2.md) §2a。
- CLI 信箱行新增 `proof` 与 `receipt_for`（p1-mail-proof，S18）：宿主把它接收投递时已算出的来源校验结论（wire 面与正文头一致；本地面为 `in-process`）和回执所回答的 task id 写成字段，读者不再解析正文。快照恢复时 `proof` 只收已知取值。`thread` 的入向条目一并带出。准入与正文头不变。
- superagent Source 的类型基础（p2 设计 G2）：`src/superagent/source-types.ts` 声明 a2a Source 所用的最小结构类型；`src/superagent/upstream/` 放一份 superagent 类型快照（钉住提交 8c32a9d，MIT，许可全文随快照），`src/superagent/contract.ts` 在类型检查里把两边对齐，运行时契约测试核对 `key`、`threadKey`、`health`。不引入 superagent 的构建链或 npm 包，构建和测试都不拉取上游。尚无 Source 插件代码。
- superagent a2a Source 插件 `./a2a-watch`（p2a-source-code）：独立导出入口；0.8.0 起由 superagent 团队宿主在 `superagent: true` 时承载（#412），其余宿主仍不加载它。以下为其最初（影子阶段）的说明：影子模式只有 observe，Channel 拒绝所有地址，从不回发；可信来源只认信箱行 `proof` 为 origin-claim 或 in-process。只合入 next/0.8，不随版本发布、不上节点；上节点运行（p2b）另须属主选定节点并经全局放行。接入说明见 [superagent-a2a-watch](design/superagent-a2a-watch.md)。

### 路由（#372、#375、#405）

- 进程内投给普通 CLI 信箱的消息不再记欠账（#405）。
- followup 抛异常后的宿主接纳观察：只有本次预留的精确会话/MessageId 出现在该会话 inbox 或事件流，才返回 DELIVERED 与 `acceptance:inserted`，提示后续未确认、原 task 对账；不代表消费或完成。证明不了仍失败并带 `acceptance:unknown`，提示“接纳状态未知，请用原 task id 对账，不要换 id 重派”，新调用方停止候选 failover；已知插入前拒绝不改。契约与旧客户端限制见[接纳观察](protocol/followup-admission.md)。不新增状态，0.2.2-rc.1 仅源码判断、未运行验证，不进入0.7.0。
- 已披露限制（#375，全局 2026-11-06）：返回 `acceptance:"inserted"` 时，主机已接纳输入；但如果接收方没有出生行（例如出生提交失败），这一笔不会触发 nudge，也不会挂自动回执，只能由人按原 task id 人工对账。
- 节点升级说明（#375）：旧主机（0.7.0 及更早）不认识 `acceptance:"unknown"`，收到后仍可能 failover 到其他候选目标。新主机才会停止 failover，并提示“接纳状态未知，请用原 task id 对账，不要换 id 重派”。建议调用方和接收方两端都升级。

- 普通 Agent 同步等待的主机占位输出（flush 超时、会话 dead、aborted / failed 读取轮、textless）返回已有 `TASK_STATE_DELIVERED` 且不带 `reply_final`。CLI 与 `a2a_route` 同步路径提示“已送达、未得到最终答复，请按 task id 对账”，不是失败重投或完成。已有出生/自动回执的 forwarded sync 带 `receipt:routed` 并保欠账；plain sync 不新建出生/自动回执，带 `receipt:none`，调用方记可见 receiptless 行而不计欠债。除明确 `receipt:none` 的非债兼容路径外，只有复用现有阅读轮归属得到的真实 own-turn final 才允许把普通同步答复当已付。native-teams 权威 round 与 CLI mailbox 接纳语义不扩大变更。
- 新版 CLI 的 sync 转发等待超时由原来的非 0 退出码改为退出码 0，并提示“已送达、未得到最终答复，请按 task id 对账”，依赖退出码判断成败的脚本需要据此调整。
- HTTP 等待和自动回执用途分离：等待到期不删除后续 receipt 归属跟踪；后者按原任务终态、取消、TTL 或卸载清理。晚到真实读取轮 final 仍走同一固定身份回执和原有有限退避；占位、未消费、已关闭的空/失败读取轮不生成正式回执，不采用其他任务/后续轮输出。#351 提醒只提示本人对账，不新造正式回执。
- 旧客户端兼容：0.7.0 及更早 CLI 收到这种含 `result.text` 的 DELIVERED 同步响应时会打印回复并在 stderr 提示未 settled，通常退出0，不自动重投；旧 `a2a_route` 返回 `ok:true` 和 DELIVERED，保留可路由回调的欠账，但旧 `trackOwedTask` 不识别 plain sync 新的 `receipt:none`，仍可能挂幽灵债；因此普通同步两端也应同步升级，不能仅凭旧文案当完成。旧版没有新的明确中文同步对账提示。如果走旧客户端的 `delivered:true` 分支，其文案可能仍称 async；以状态/task id 对账，不能把主机文字当业务完成。旧转发 home 若误收到旧对端的无 `reply_final` COMPLETED 仍可能按旧规则 receiptless，因此建议两端同步升级；本候选不改0.7.0已构建字节或代替后续发版授权。
- 边界见[同步回复契约](protocol/synchronous-reply-contract.md)。同步回复片段不涉及 followup 泛化 throw 的接纳未知（本节另列接纳观察候选）；#369已覆盖窗口、不自动补出生及重启不恢复补发定时器等边界不变。不新增任务状态，不 tag / publish / 部署。

### 工作台（#407、#416）

- 「节点」面板的行内按钮不再被挤出可见区（#407）；「团队」页见上。

### 0.8.0 已披露限制

- 请求方确认需要两端都是 0.8.0：0.7.0 及更早的请求方宿主不认识 `acknowledged`，会把确认当普通回执直接结清，之后的结果作为迟到回执更新。建议团队宿主和请求方宿主同时升级。
- 回退到 0.7.0：0.7.0 读得出 0.8.0 写的全部欠账与信箱行；一旦 0.7.0 写过账本，`acknowledgedAt` 与归档行的 `disposition` 丢失，已确认的欠账回到 24 小时过期（按派发时间算）。信箱行的新字段 0.7.0 原样保留。`<a2a home>/superagent/` 目录 0.7.0 不读也不删。
- 角色工具的可见性收窄依赖宿主工具运行时的 `restrict` 与会话作用域；缺这两样时只靠全局守卫拒绝调用（日志记一条），不隐藏工具。
- 结束回执：工单以完成、合并或 dropped 结束而总工 5 分钟内没转发结果时，宿主补发的结束回执只带结局和最新报告摘要，不是总工写的结果。

## 0.7.0（已发布；部署后核对已结案）

- 状态（2026-11-07）：标签 `v0.7.0` 指向 c12c299。2026-11-07T02:33:53Z 发布到 npmjs，shasum `3e633c89a8064707707aa72b495fd2f05c29f093`，integrity `sha512-Jmv/nlADKLV07maFfDszvjCfYC3n1fKvxUj25cjdQV9hjeyQb014ac+M0DmuUWAyP2OYIqyRdW+Grx/EKCdn0Q==`。在没有作用域 registry 配置的机器上做过两次独立回读，字节都与验收包一致。
- 安装时请写死版本号，并显式指定作用域 registry：`--@nelsonlongxiang:registry=https://registry.npmjs.org/`（作用域 registry 配置会覆盖 `--registry`）。
- 下文是发布前的候选说明，原样保留。


基线 8a0403d，相对 v0.6.43 为 54 个提交、19 个 first-parent 提交。全局选择 minor 版本：本版改变入站准入、任务投递及失败时的对外契约。高档发版材料须非作者精确头 PASS 后报全局，回复后才能合入；版本就位不等于发布或部署授权。不碰凭证，不补生产积压。

升级/回退与只读核对步骤见 [0.7.0 升级检查](ops/0.7.0-upgrade-check.md)。以下汇总 #353–#370 已合入变更，保留已披露限制；其中 issue 号与实现 PR 号范围并非每一个都有独立产品变更。

### #364 入站校验完成边界

- 带任一 OriginClaim 字段必须在本请求内完成有界校验；失败、超时、名片读取不成功先拒绝，返回明确错误，不退化为无信封放行。带成员句柄或同 zone 声明且有信封的请求必须 bound，v1 unbound 不获该放行。
- 当前准入使用 fresh card，不用旧发现缓存代替当前签名验证；卡读取及正文均受本地预算约束。完全无信封的旧兼容窗口本版没有自动关闭，仍由 originClaimWindow 与原迁移计划管理。不能把“必须 bound”误读为本版强关了所有旧无信封入口。
- 主机所写完整签名与目的端 audience/路径/正文保持绑定；本版不要求给 teamless 原接收会话额外入团才能支付其自身任务回执。

### #353 / #354 / #358① 解码和账本提交

- 会话日志解码在分配输出前施加上界，压缩输入不能借先分配后检查突破上界；超限显式失败，不静默生成截断的伪内容。
- tasks 以临时文件写入、fsync、原子 rename 提交；失败恢复最近成功账本快照并 fail closed，不伪结算或送出成功确认。只有 EPERM/EBUSY rename 瞬态错误作毫秒级有界重试，其他错误及耗尽继续失败。
- 回滚边界是账本自身，不是跨 Agent/HTTP/幂等存储的总事务。[附带状态清单](ops/358-rollback-side-state.md) 与下列 receiverBookkeeping 契约明确不确定观察；诊断不等于业务成功。

### 路由接纳与接收方记账观察

- 已接纳但接收方出生行提交失败时明确 `receiverBookkeeping:failed`，仍是已投递而非已完成；CLI/a2a_route 提示“已送达、接收方记账失败，请对账，不要重派”。调用方保原债，不按同步 final 结清。
- state/status 展示孤儿映射计数和运行时安全失败诊断；用途元数据区分业务任务与 receipt-only occurrence，不新增任务状态。旧用途未知不逆造任务。
- 不自动补记出生，不重投已接纳工作；恢复磁盘/重启后仍需原 task 对账。[路由契约](protocol/route-bookkeeping-observation.md) 明确兼容、恢复与保留窗口限制。
- 回执消息（`[A2A receipt] task …`）到达接收方时不再挂自动回执；自动回执改为只在入站出生行提交成功之后、且仅对非回执消息挂起。未记账的投递不会凭空产生自动回执（与 #141「回执不欠回执」一致）。
- 本节是 0.7.0 已合入的候选契约，不代表生产部署授权。

### #357 暂时失败的回执补发

| caller档结果 | 旧行为 | 本修订 |
|---|---|---|
| 503且正文明确账本写失败；校验未完成错误码；超时/连接失败 | 进入owner回执阶梯，可能本机结清 | 保持pending + receipt-undelivered，owner只收非回执通知，主机有界退避重发 |
| 授权/未知任务等永久拒绝 | 原回执阶梯 | 保持原阶梯，不新增重试；对端settlementRefused仍不是caller支付成功 |
| 对端已接收、确认答复丢失 | 无固定身份，可能重复投递 | 同一transport身份及正文重发，当前来源与已完成关联确认后不重复送入会话 |

- 自动补发仅由主机执行，间隔1/2/4/8/16/30秒，最多初次加6次；耗尽/插件停用停止，欠账仍可见，重启不自动恢复本实例重试定时器。固定transport身份和正文，不改业务task id，不把owner通知当正式回执。
- 对端离线等连接类失败以前可能经owner档立即本机结清；现在先按累计约61秒的退避间隔重试（另加每次网络等待时间），耗尽后保持pending + receipt-undelivered，由#351空闲提醒继续催会话本人；不会仅因离线而本机结清。等待正常到期即注销上下文清理effect，卸载时取消尚未结束的定时器。
- #351仍只提醒本人对账，主机补发不增加reminderAttempts或nudge计数。预算耗尽不代表已结清。
- 此为 0.7.0 对外结算语义变化；本准备阶段不发布、部署或补历史积压。

### #355 + #358②

- 状态面与 `a2a-net status` 文本/JSON新增 `nudgeEscalations`：queued、unavailable、failed及最近观察时间/安全错误码；计数为本次插件实例内观察，重启归零，不代表任务完成或消息已消费。queued是prompt调用已成功返回（明确拒绝计failed），未返回的请求不伪记成功。
- `ledgerPersistence` 同步进入 status 工具和 CLI 文本/JSON；失败显眼标识，诊断仅时间与允许的错误码，不含路径/正文。进入失败态警告一次，成功提交清除诊断后可再次告警。nudge缺接口和失败告警仅team/nudgeRef/安全码。
- #355/#358②本身只加观测，不改提醒调度/投递、结算、准入、账本回滚或执行名额。#358③清单列出已围栏与另案边界，不能因发布说明覆盖就关整单。

### #362 关联回执返回

- 恢复原任务绑定的正式回执返回，保留当前来源校验、冻结接收者与返回目标检查；普通投递权限不扩大。
- 本地已答而回执未确认的欠账显式显示 `receiptDelivery:receipt-undelivered`，状态与 CLI JSON 持久可查；不把 answeredAt 当送达证明，不改变原执行名额语义。
- 历史积压不靠该修订补结；发布物复核前不因候选合入而关闭 issue。

### #356 带来源的 followup 投递

- 任务同机/跨机、同步/异步均通过 `Agent.followup` 保来源排到独立下一轮；冷会话先走原 resolver。缺方法明确拒绝，不退回 steer、不排裸 kind:user。空闲对账提醒及本机发送方警示一并切换 sourced followup；提醒原空闲门/计数规则不变。
- 原子保存 taskId/MessageId/完整SessionId 对应，写失败不投递；已入队但最后记账未确认时保 reserved/unknown，不盲重发。未消费撤单用 updateQueue remove；竞态已claim与已消费任务仍即时steer停工。撤单保持结账优先：原cancel提交后通知尽力而为。新对端用原caller/key/body绑定控制，旧对端发原无task_id文本通知；目标消失或通知失败仍清caller行，但不假称消息已移除。任务投递缺followup仍明确拒绝，绝非steer兜底。
- 双端账本保存 consumed 观察，state/tasks/CLI 显 consumed 或 delivered-unconsumed。发送方只是本次peer答复快照，接收方可在确切claim后更新；未提供字段的旧peer仍未知。3条名额、receipt授权、15秒同步预算/-32005、S5/305/306归属不放宽。
- 旧reminder lastResult blocked不再是可写类型，旧盘按metadata-reset第3次/2h长退避恢复；只在业务终态停止。这是 0.7.0 minor 契约变化，生产部署和存量操作另报；本准备阶段不发布/部署/补现网积压。

### #351 持久空闲对账提醒

- 主机仅在真实空闲时以带 A2A 来源/血缘的 followup 提醒会话本人逐条对账；忙时不注入、不计次。每会话多条欠账合并一条，原文 brief 最多160字符；不读日志代补、不发 ack、不自动撤单或结算。
- 次数/接纳观察、最近时间与下次提醒持久保存，前几次退避，第三次后长间隔约2小时持续提醒；直到原pending进入既有终态才结束。多次未对账可见并给本机发送方一次警示，不新增远端推送端点。
- 提醒不是任务、不产生欠账/不释放名额；3条上限、queuedFor计法、回执格式/授权、同步预算及消费轮归属不变。0.7.0 已随 #356 切为 sourced followup（仍只在真实 idle 触发），不裸排 kind:user。
- 提醒reserve先原子提交，写盘失败内部catch、不发送，状态显安全时间/错误码。元数据兼容旧账但无法唯一定位目标时只诊断；不触碰现有生产积压。代码合并/候选不代表生产部署授权。

### #334 / #350 同周期画布来源确认

- 新增普通会话成员 `zone/id8@fp8` 来源选择器与完整 SPKI 公钥锚；本机会话 picker 仍存完整 id，跨主机编辑不再新写未确认裸句柄。远端必须是已有可路由 seed/delegate 且当前有效名片能证明所选 host 的成员；minimal/离线/第三方无法验证时可见拒绝，不强取隐藏字段。
- 工作台逐槽位“确认来源”带 revision/原成员/原 owner CAS，原子替换保顺序并迁移暂停原因；确认不等于恢复，rejoin/普通重复 add 不确权也不恢复。已钉来源不能静默换 key；需要操作者检查后显式删除旧槽位，再添加有证明的新来源。
- 来源不明的历史裸成员在默认兼容窗口内保留旧读法，显示“来源未确认/兼容推断中”与统计；窗口关闭时不路由不授权，暂停始终无效。默认值仍 true，不按时间自动关闭、不替属主翻转。
- qualified 路由先选完整 owner key，再把 plain handle 发给选中且声明来源能力的 host；旧 host 可见拒绝并提示升级，不剥后缀向任意候选回退。CLI deposit/home、canvas-team @fp8 与旧债规则保持独立。
- 已有远端 `zone/id8@fp8` 槽位若没有 `memberOwners` 完整公钥锚，升级后即使兼容窗口开启也不算有效成员；它不会自动获来源，须由操作者逐槽确认。兼容窗口只保留历史裸 handle，不覆盖这类缺锚 qualified 记录。
- 不从升级回溯修复已丢成员；持久化仍用 v2/首次备份/磁盘 CAS。回滚须停写恢复备份，不准降级覆写。生产未部署。

## 0. 0.6.43 升级提示

**画布成员暂停（#335 / #338，数据安全修复）**：

- 本机 leave、archive 与按 session id 移除成员，不再根据卡片缓存推断删除裸句柄：只删本机精确 id / 无歧义的本机 @fp8；推断裸槽位保留并持久暂停。暂停后不路由、不授权、不计有效成员，也不经 rejoin/重复 add/重启恢复，须在工作台检查队伍后由操作者显式恢复或删除。
- #334 上线前，对端用裸 handle 删除属主按完整 session id 存的本机成员会可见失败（`ok:false`、成员保留），需要到属主本机明确删除；不再根据缓存推断连带删另一个槽位。
- `canvasLegacyBareMembers` 默认 `true` 保持未暂停裸成员的旧推断；state 有存量、实际解析、碰撞告警、暂停数与 epoch。当前不自动翻默认，不完成 #334 的来源确认或 qualified 路由。
- 首次写入 canvas formatVersion=2 前留 `.pre-v2` 备份；暂停与成员同文件原子提交、磁盘版本冲突拒写。暂停写失败会拒绝撤销成功回报，并暂时关闭本进程画布有效成员服务；修复文件后重启再检查。回滚旧版本须停写恢复备份，不能直接降级覆写。

**其他**：

- **fleet-canvas-op 非 2xx 一律按失败**（#320 / #326）：对端回 3xx/5xx 时，即使 JSON 体写着 `ok:true`，本机也报告失败并带状态码。
- **file fetch 认 home 声明的别名**（#332 / #333）：文件引用的来源若命中 home 自己声明的地址（`ownerHost` 或 `originClaimAudiences`），CLI 改从 home 的 URL 拉取，不再因同一主机的局域网 / Tailscale 双地址而拒绝；CLI 身份校验不放宽。
- **构建可复现**（#330 / #331）：浏览器 bundle 与 sourcemap 不再嵌入机器绝对路径；Windows 与 macOS 打出的包内文件 208/208 逐字节一致。
- **测试稳定性**（#325 / #329）：Windows 默认并发下的计时与 I/O 用例改为不依赖墙钟。
- 验证器：release-audit v2 新增 A8 判据（#336），评审席在同一候选上本地打的包与发布包的包内文件必须逐字节一致；本版起正式使用。

## 0. 0.6.42 升级提示

- **#312 名片隐藏内网引荐拓扑**：匿名、无效/过期签名以及与本机无关系的自签名陌生人均拿不到 `peers`。提供引荐须 OriginClaim 验签通过，且调用方是本机 `config.peers` 的显式 seed（根地址按 origin、挂载地址精确匹配），或既有 operator link 已成立；完整会话/组织字段仍须原完整名片链接门。现代签名取卡与双seed自举保留；仅匿名爬卡或未被对端seed/link的客户端须显式配置所需seed或建立链接，不提供恢复匿名拓扑的开关。签名 `discovery=1` 只减信息，有限回拨核同key/team，拓扑缓存不覆盖完整名片。
- **主机 team 兼容边界**：主机 `team` 必须满足 `^[a-z0-9-]+$`，不支持含斜杠的 `zone/canvas` 身份。启动会 warn，但不改配置、不拒启动或放宽签名形状；此类主机应迁到例如 `zone-canvas`。合法会话/画布路由名不因此改写，委派与签名核心不变。
- **打包换行一致**（#321）：新增 `.gitattributes`，文本一律检出为 LF，二进制资源不做换行转换。从这一版起，Windows 与其他平台打出的包应逐字节一致（构建时嵌入的源码路径注释除外）。打包机若是 Windows 上的旧工作树，需要先刷新检出，新规则才会生效。

## 0. 0.6.41 升级提示

- **安全（尽快升级）：对端请求不再跟随重定向**（#318 评审 R4）。以前所有对端请求都会跟随 3xx，`X-API-Key`（舰队 key 或链路 key）和签名头会被带到 `Location` 指向的主机；任何一个对端回一个跨源 302，就能把 key 引到第三方。0.6.40 及更早版本都有这个问题。现在所有对端请求都在 `peerFetch` 统一设置 `redirect: 'manual'`，3xx 一律按 HTTP 失败处理。**升级须知**：`peers` 里写的地址必须是对端的最终地址。例如走 Caddy 的节点要写 `https://域名`；写 `http://域名` 会因为被 301 到 https 而连不上。
- **#306 同步答复绑定消费任务的轮次**：带 task id 的同步请求只取真正读到该任务的轮次的答复，不再把目标正在处理的其他工作或下一轮的文字当成答案。同步等待与自动回执采用相同归属窗口；没有 task id 的旧调用仍使用原回落行为。
- **忙碌目标会有更多诚实的超时**：若真实答复超过既有 15 秒传输窗口，调用方可能收到 `-32005` / DELIVERED-UNSETTLED，而不是一段无关文字。投递不因此撤销；沿原 task id 对账，使用 async + inbox 等真实回执，切勿因超时新发任务。窗口和准入默认值不变。
- 回执仍完整保存；同步确实取得本任务的完成答复后，后续同任务回执继续按 #305 标记 `sync-answered`，不丢弃。placeholder、未消费及失败轮次不作为本任务完成证据。
- **链路 key `linkKeys`**（#317）：按对端单独配置 key，公网节点不必持有舰队 apiKey 也能互联。发往 `linkKeys` 里某个 origin 的请求带该链路 key；本机对端接口只在调用方 OriginClaim 验签通过、绑定到本次请求（受众绑定的 v2 信封，不接受只有 v1 的信封或挪用到别的路径的信封）、且签名者正是该 origin 时接受链路 key，POST 还要求 Sig3 绑定请求体；控制路由一律不接受。两端都要升级到 0.6.41，并配置同一把链路 key。不配置 `linkKeys` 的主机行为不变。
- **远端会话日志读取带上 key 和签名**（#318 评审 R2）：工作台读取对端会话日志的代理请求以前既不带 key 也不签名，对开了 key 的对端一直会 401。现在会带 OriginClaim，以及按目标选出的 key。
- 验证器：`scripts/verify-probe.mjs --release-audit` 留存发布物证据（#319），可以在发布后核对候选 SHA、tgz 哈希、文件清单、3081 验收以及两个 registry 回读的字节是否一致。

## 0. 0.6.40 升级提示

- **安全：反代转发的请求不再享受回环信任**（#308）。0.6.39 及更早版本里，同机反向代理（Caddy、nginx、隧道代理）以 `127.0.0.1` 连接节点，所有公网请求都被当成本机：配了 key 的主机会把 apiKey 写进工作台 HTML，没配 key 的主机控制面对公网完全开放。现在请求只要带 `X-Forwarded-For`、`Forwarded` 或 `X-Real-IP`，就不给回环信任；经代理带 key 访问照常可用。**对外开放的节点请尽快升级。** nginx 必须设置 `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`，Caddy 默认会带。经 pocket 隧道打开工作台不受影响（pocket 不写转发头）。
- **本机 IPv4 的选择改为局域网优先**（#311 / #313）。自动推导的 `lanIp` 按 RFC1918 → 其他非内部地址 → CGNAT（100.64/10，例如 Tailscale）排序，以前是取第一块网卡的地址；显式配置的 `originClaimUrl` 仍最优先。对端互联徽章把 `originClaimAudiences` 也算作本机地址。
  - **双网卡主机升级须知**：装了 Tailscale 的主机（如 .156），升级后名片地址和签名信封里的 `callerUrl` 会从 Tailscale 地址变回局域网地址。经 Tailscale 拨号的调用方（CLI、对端）会被计入 `boundMiss`，#64 关窗后会被拒；把 Tailscale 地址写进 `peers` 的对端，徽章会变回 stranger。解决办法：在该主机配置 `originClaimAudiences: ['http://<Tailscale 地址>:<端口>']`，升级后用 `a2a-net status` 的 `claims` 行（`boundMissInbound` 不再增长）以及 `peers[].link` 确认。
- **同步已答的转发，回执标为重复，内容不丢**（#298 / #305）。目标端只对“读到该任务那一轮”的最终答复带上 wire 字段 `reply_final: true`；home 把这份答复完整写回 CLI 后，同一成员发来、未被拒的回执原文照收，但标记为 `dup: "sync-answered"`，`a2a-net inbox` 折成一行显示，`--json` 给出整行。0.6.39 及更早的目标端不会发 `reply_final`，它们的回执一律不标记。
- **早到回执最多等 60 秒**（#298 / #300），等不到就按正常规则结算。这一项实际已随 npm 上的 0.6.39 包发出，见下节“发布偏差”。
- 测试与文档：CLI 子进程不再继承操作者的 `A2A_*` 环境（#303 / #304）；serve 测试的 Windows 路径断言（#310）；独立节点部署手册 `docs/guides/standalone-node.md`（#307，含公网 HTTPS 前置）。
- 无配置默认值变化；不需要回滚预案。

## 0. 0.6.39 升级提示（#282 做减法 S1–S3）

- **canvas 带属主指纹的 id**（S2）：`a2a-net teams` 以及状态面的 `canvas.teams[].id`、`peerOrg[].org[].id`，现在把 canvas 行显示为 `<zone>/canvas/<name>@<fp8>`（属主名片公钥的指纹）。`teams --json` 的 `team` 字段也是这个 id，读这个字段的脚本请按需取 `@` 之前的部分。不带后缀的旧写法路由行为不变。新建 canvas 不能再以 `@<8 位十六进制>` 结尾；已存在的同名 canvas 照常加载，用完整 id 访问。
- **同队即授权**（S3）：CLI 转发到远端 canvas 时，home 只需链接 canvas 的**属主主机**，不再要求逐个链接接收成员。成员回执只有满足以下全部条件才放行进 CLI 信箱并结算：来自转发出生时冻结的接收成员；由选中对端的名片公钥签名；签名为绑定请求体的 Sig3。因此**属主主机须 ≥ 0.6.37**，否则回执退回旧规则，需要链接成员。未链接成员发来的自由消息照旧需要链接。
- **拒绝给下一步**（S1）：转发、排队已满、准入、防刷屏的拒绝新增 `next` 字段，CLI 打印为 `[route] next: …`。拒绝原文与错误码不变；幂等 409 的响应体是冻结接口，未改。
- **独立网络节点 `a2a-net serve`**（#295）：不依赖 DSH 实例运行网络层，包括名片、对端目录、CLI 户口与信箱、一跳转发、canvas 归属、任务账本、状态面和工作台。它不托管 AI 会话，投递会话仍转发给 DSH 宿主。安装需要一组固定版本的运行时依赖，`installLine` 给出完整的 `npm i` 行（npm 上的 `latest` 标签较旧，不能用）。绑定 `0.0.0.0` 时必须配 `apiKey`。用法见 `references/cli.md`。
- **#291 兼容 harness ≥0.2.2-rc**：宿主的 `AgentRegistry` 没有 `roots()` 时，改用 `list()` 按委托深度过滤，会话发布和恢复不再因 TypeError 回滚（历史会话从列表消失的事故）。旧宿主语义不变。
- 本版无配置默认值变化，无需回滚预案。

**发布偏差（如实记录）**：npm 与 Gitea 上的 0.6.39 tgz（`dist.shasum 4799aa78…`）不是从 tag `v0.6.39`（bc8f423）打包的，而是从合并后的 master a2389ba 打包的，所以包内多了两样东西：
- #300：早到的转发回执等出生最多 60 秒，超时后照常结算。已评审并合入 master，行为是收紧。
- `nexus-stage/scripts/__pycache__/mockhost.cpython-312.pyc`：一个无害的多余文件。

tag 不移动，发布物也不撤回。0.6.40 起改为从候选 SHA 的干净检出打包，见 docs/release-gate.md。

## 0. 0.6.38 转发默认值升级提示

- **状态面 `boundMissRecent`**（#273，#64 关窗前置，0.6.38 起）：列出谁的绑定签名对不上、拨的是哪个 origin，`a2a-net status` 的 `claims` 下显示 `miss` 行。把列出的 origin 加进对应主机的 `originClaimAudiences`。

从 0.6.38 起，未显式配置 `forwardDirect` 的宿主会默认启用已实现的一跳 CLI 转发。0.6.37 及以前默认关闭；已有显式 `false` 保持关闭。升级不会新建链接或扩大作用域，仍须已验签、在线的本机 CLI 户口、发送作用域、双方运营者链接、DEFAULT-1 跳数预算；入站带 Guard 或 isolated 主机不转发。

**回滚默认行为**：属主在相同配置层显式设 `forwardDirect: false`，再按宿主既有的安全生效流程应用；无需倒退发行包或删除队成员。升级和配置生效由属主安排，不由会话自重启生产。不要随此升级把 settlementAuth 默认切 enforce；#272 必须先经独立评审。长转发任务推荐 async + inbox，15 秒 sync 超时不代表未投递。#275：启用 enforce 前先核对状态面的 `settlement.enforceBlockers` 为空；0.6.34–0.6.37 的旧转发 canvas 欠账缺接收成员事实时，拒绝的是 enforce 模式而非插件启动：运行态退回 observe 保持在线并记 error，状态面 settlement.mode=observe、enforceRefused:{reason,blockers} 列启动拒因和 task id，CLI tasks --json 原样带回（tasks/status 文本也可见）；保持 observe 对账处理（含 dead 未结行），不写回持久配置且清账后不自动升档，不得用当前画布成员补造旧授权。

## 1. cordis 归一 override 的单一归属纪律

overrides **只在 `pnpm-workspace.yaml#overrides`**（pnpm ≥11.24 读取）：

```yaml
'@deepseek-ai/cordis': 4.0.5
'@deepseek-ai/cordis-plugin-loader': 1.0.5
```

动机：图内 102 个 dsh-\* 包 peer 钉死 cordis 精确 4.0.1、61 个插件线 peer 要求 ~4.0.4，
范围互斥——无 override 的任何锁重生成都会双实例回潮（类型增广裂解 → 干净检出必红，
事故 0e32ae1）。锁重生成后以
`grep -cE "^@deepseek-ai\+cordis@4" node_modules/.pnpm`（期望 1）复核。

沿革：2026-10-21 立规时为「`package.json#pnpm.overrides`（pnpm <11.24 读取）+ workspace.yaml 双文件同值」。
**2026-10-25 起 `package.json#pnpm` 镜像退役**（gh#46 修复轮 a3a57b8）：pnpm 11.28 的 verify-deps
在该字段存在时拒跑一切 pnpm 脚本，且舰队三机已归一 pnpm 11.28.5、无 pre-11.24 读者。
现行约束（监督 S7 机器核对）：`package.json` **不得**再出现 `pnpm` 字段；`packageManager`
钉 `pnpm@11.28.5`，`engines.pnpm` 为 `>=11.24 <12`。

## 2. minimumReleaseAge × 锁重生成发布窗口

锁重生成会把「窗口期内的新版包」写进锁（如 fast-uri@3.1.9）；此后**所有**干净检出
`pnpm install --frozen-lockfile` 都被 minimum-release-age 策略拦死——不是缓存问题，
是策略按锁内版本的发布时间判定。

纪律：
- 候选期/发布窗口内做干净检出安装，统一带 `--config.minimum-release-age=0`；
- 无法带 flag 的环境（CI 模板等）：把窗口期新包加进 `pnpm-workspace.yaml`
  的 `minimumReleaseAgeExclude` 列表（现列 dsh-\* 0.1.2-alpha.3 六件）；
- 锁重生成提交前，本机跑一次干净检出 frozen install 复核（gold standard）。
