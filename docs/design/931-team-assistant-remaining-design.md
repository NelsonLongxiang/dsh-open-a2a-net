# 设计：观察者改为团队助理——已合核对与剩余切片设计（#931）

> **状态：设计草案（只文档，不含运行代码，不修改任何人设原文或默认开关）。**
> 承接 [#931](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/931)，基于 `origin/next/0.8@d83def14` 逐项核对已合入能力后，**只设计剩余未落地切片**。
> **重要约束**：凡涉及 `src/superagent/prompts/observer.md`、`src/superagent/presets.patch.yml`、`src/skill/references/superagent.md` 的人设文字与技能挂载改动，本文仅给出**提案文本与对照验收**，**必须由属主明确批准后再另起实现 PR 落盘**。

---

## 1. 主干现状核对（`origin/next/0.8@d83def14`）：已合 vs 剩余

在设计剩余部分之前，先对 `#931`（A–J）及近期已合相关 PR（含 `#1036`、`#1041`、`#1037`、`#970`、`#986`、`#957`、`#954`）逐项核对源码，明确**哪些已经落地、哪些只是边界/复用底座、哪些仍属本单剩余缺口**。

### 1.1 已合能力盘点（不再重复设计或重建）

| 来源 / 议题项 | 主干合入提交与源码锚点 | 已覆盖内容 | 对 `#931` 剩余设计的约束与复用关系 |
|---|---|---|---|
| **#931 A（观察者代属主决卡）** | PR `#970`（`c2409109`）· `src/superagent/host/observer-decisions.ts`、`src/superagent/host/policy.ts`（`TeamSettings.observerDecides`）、`src/superagent/host/tools.ts:720-768`、`src/client/TeamDecisionsTab.tsx`、`nexus-stage/src/wb-decisions.ts` | `observerDecides`（`maxLevel: P1\|P2\|P3`、`perHour`、`armedAt`）、`a2a_ticket_read { kind: "cards" \| "decision-receipts" }`、`a2a_decision_decide`、24 小时属主改判窗（`OBSERVER_DECISION_WINDOW_MS`）、P0/`inputs`/敏感/自提卡硬拒、面板代决标记 | **已闭环**。剩余的 `a2a_user { command: "decide" }` 必须直接受同一套 `observerDecides` 硬门约束，绝不允许经 `a2a_user` 绕过 P0/`inputs`/小时配额。 |
| **#931 B（7 天队内交流授权与工具）** | PR `#986`（`a5a6e8dd`）· `src/superagent/host/peer-channel.ts`、`src/superagent/host/role-tools.ts:155`、`src/skill/references/superagent-communication.md`、`src/tools/info.ts` | `PEER_CHANNEL_TOOL = 'a2a_team_message'`、7 天硬期限（`PEER_CHANNEL_LIFETIME`）、签名 peer grant、同机文件引用、即时撤销（`a2a_decision_decide { revoke_grant: true }`）、`a2a_ticket_read { kind: "peer-channels" \| "peer-channel-audit" }`、`a2a_whoami` 到期投影 | **已闭环**。`a2a_user` 与事件引擎不得绕开或重置既有 7 天 grant 规则。 |
| **#1036（个人助理预设 `personal-assistant`，`#971`）** | PR `#1036`（`52d6bd06`）· `src/superagent/prompts/personal-assistant.md`、`src/superagent/host/assistant-mcp.ts`、`src/superagent/host/role-tools.ts:20,37,142-145` | 新增独立角色 `Role = 'assistant'`（预设 `personal-assistant`），专属个人工作台 MCP 通道（`TeamSettings.assistantMcpServers` 按会话隔离），不接团队执行单、无 shell/写文件/A2A 直发、属主放行/验收/退回必须走确认卡 | **严格正交，不可混淆**。`personal-assistant` 是个人在工作台市场的办事代理；`#931` 的「团队助理」仍是团队内部的 `Role = 'observer'`（预设 ID 保持 `superagent-observer`，零迁移成本），负责盯队、代决、查阻塞、推进。两者权限面、工具表（`ASSISTANT_TOOLS` vs `OBSERVER_TOOLS`）与人设必须保持分离，禁止把 `assistantMcpServers` 自动混授给 `observer`，也禁止让 `observer` 读取非本队或 `personal-assistant` 的会话上下文。 |
| **#1041（团队角色常驻系统提示词，`#961 S1`）** | PR `#1041`（`ade3e1b9`）· `src/superagent/host/team-role-prompt.ts`、`src/config.ts`（`superagentTeamRoleInPrompt: false`） | opt-in 常驻节 `a2a:team-role`（`order 8900`，`{{a2a_team_role}}`），按团队/角色/规则版本号缓存；向总工、成员及 **observer** 注入静态角色定义与入队/成员规则，**明令禁止把活工单、忙闲状态塞进系统提示词以保提示词缓存命中** | **直接复用与约束**。`#931` 后续的团队目标静态声明/常设裁定指针可纳入静态版本化节（仅随设置版本变化刷新），而**一切动态状态（席位忙闲、排队数、卡点上下文、事件流、记分牌）必须留在工具读面与事件通知中**，不得破坏 `#1041` 的缓存边界。 |
| **#1037（属主委托审计补字段与查询，`#951 S3`）** | PR `#1037`（`4a3a8fb9`）· `src/superagent/host/owner-delegate.ts`、`src/superagent/host/owner-delegate-scope.ts`、`src/faces/superagent.ts:583-664` | `OwnerDelegates.audit()` 已支持 `action`、`target`、`caller`（`x-dsh-owner-caller`）、`onBehalfOf`（`x-dsh-on-behalf-of`）与写盘失败即 503 拒单（fail-closed）；`readOwnerDelegateAudit()` 支持按委托筛选查询（默认 50 / 上限 200 条） | **直接复用底座**。`a2a_user` 不得另造第二套令牌库或平行审计文件，必须复用 `OwnerDelegates.audit()` 写 `owner-delegates-audit.jsonl`（标注 `caller: "a2a_user:<team>:<session>"`、`action`、`target`、脱敏参数摘要），并在团队面板与 `a2a_ticket_read` 暴露按本队筛选的只读审计投影。 |
| **#932 / #933 / #954（user CLI 底座与会话读/插话/排队）** | `#932` & `#933` 已关闭；PR `#954`（`#951 S1`）已合 · `cli/a2a.mjs:58-64,832-990`、`src/faces/user-sessions.ts`、`src/user-sessions.ts`、`src/session-log-page.ts` | 已具备 `user pair`、`user sessions [--team T]`、`user session read`、`user session prompt (--steer\|--queue)`、`user session stop`、`user decisions/decide/request/answer/state/api/node/builder` 全套 HTTP 路由与 CLI 入口 | **底座就绪**。`#931 D`（`a2a_user`）与 `#931 H`（队员上下文读）不再阻塞于 `#932`/`#933`，可直接复用 `src/faces/user-sessions.ts`、`src/session-log-page.ts`（`readSessionPage` / `TranscriptCache`）与 `src/user-sessions.ts`（`listUserSessions` / `ownerSeatState`）。 |
| **#957（总工与观察者「少一步」口径）** | PR `#957`（`docs/persona-fewer-steps`）已合 · `src/superagent/prompts/observer.md` 末尾 | 已把「少一步」四条准则写入现行 `observer.md` | 提案改写 `observer.md` 时**完整保留**「少一步」与既有凭据红线，不回退已批准口径。 |
| **其他跨单已覆盖项** | `#947`（凭据审计卡收窄）、`#951 S1b`（属主撤卡）、`workbench-market#1107`（决策卡投给持卡人）；在途相邻切片：`#951 S2`（`user serve`，PR `#1062`）、`#1048`（`a2a_host_quiet`，PR `#1050`）、`dsh-prompt-templates#95`（`/lessons/summary`，PR `#134`） | 外部已覆盖项不再在本单重复；在途切片仅约定接口接缝，不硬耦合其未合代码 | 见 §2.3（`balance` 对 `lessons/summary` 的优雅降级接缝）。 |

### 1.2 真正剩余的缺口清单（本设计文档唯一覆盖范围）

剔除全部已合项后，`#931` 剩余工作精准收敛为 **4 个可独立评审与验收的切片（R1–R4）**：

1. **R1（H）：队员上下文直读** —— `a2a_ticket_read { kind: "context" }`（以及复用于 `a2a_user { command: "context" }`），让团队助理在插话、排队、投卡、决卡前先读清本队席位的真实上下文。
2. **R2（D）：单一 `a2a_user` 超级工具** —— 面向本队 `observer` 的单一动态参数工具，与 `a2a-net user --help` 同源生成命令清单，受 `TeamSettings.assistantScope` 与不可绕过硬禁名单约束，宿主内执行零令牌外泄，复用 `#1037` 委托审计。
3. **R3（E + G8 + J）：助理事件触发、团队均衡核心与自我度量记分牌** —— 独立 60 秒边缘触发事件流（`IDLE`/`FREE`/`HALT`/`QUIET`/`PILE`/`JAM`/`CARD`/`FOCUS`/`BACK`/`MOVE`/`BALANCE`/`SELF`）、团队目标 `goal` 设置、`a2a_ticket_read { kind: "balance" | "scorecard" }` 与 1 小时 R7a 升级。
4. **R4（C + F + G1–G3/G5–G7/G9–G12 + I）：观察者→团队助理人设提案、技能挂接与 A/B 对照验收** —— **本 PR 仅出提案文本**，待属主逐条确认后再独立提交人设与预设改动 PR。

---

## 2. 剩余切片详细设计

### 2.1 切片 R1（#931 H）：本队成员上下文直读

**目标**：团队助理出手前必须先读清本队席位的目标、状态、队列、阻塞原因、最近轮次与报错，且严格限定在本队、零凭据泄露、全量审计。

#### 工具接口（扩展 `a2a_ticket_read`，同步作为 `a2a_user` 的 `context` 子命令）

```ts
// a2a_ticket_read 新增 kind: 'context'（仅限 role === 'observer'）
interface TicketReadContextArgs {
  kind: 'context'
  session_id: string               // 本队成员或总工的 session ID（禁止按模糊显示名猜选）
  view?: 'summary' | 'turns' | 'errors' // 默认 'summary'
  turns?: number                   // 仅 view='turns'|'errors' 有效，整数 1..20，默认 5
}
```

#### 三种视图的最小数据契约

| 视图 | 返回结构与数据来源 | 截断与脱敏规则 |
|---|---|---|
| `summary`（默认，一屏看完） | `{ ok: true, session, role, state: 'working'\|'idle'\|'unloaded', idleMs, goal, openTickets, lastReport, queues: { queued, steered }, lastStopReason, recentSelfChecks: [<=3], lessonBalance: { right, wrong, source } \| null, activeTemplates, recentInterventions: [<=5] }`。复用 `listUserSessions` / `ownerSeatState`（`src/user-sessions.ts`）、`self-check-read.ts`、`a2a_ticket_read` 既有工单/模板/投卡投影，以及可选的 `dsh-prompt-templates` `/lessons/summary` 读口（插件不可用时显式返回 `null` + `balanceUnavailableReason`，不伪造 0/0）。 | `lastReport.summary` 与 `goal` 限 500 字符；不回传原始会话正文。 |
| `turns` | 最近 `turns`（`1..20`）轮结构化摘要：`[{ turnIndex, at, inputKind, inputText, assistantText, toolCalls: [{ name, ok, errorCode? }], errorSummary? }]`。底层复用 `readSessionPage` / `TranscriptCache`（`src/session-log-page.ts`）。 | 单段文本上限 2,000 字符，整次响应硬上限 24 KiB；**不回显任何文件内容正文**（仅保留工具名、路径摘要与成败）；**`inputKind === 'owner'` 的条目不回显属主原文**（保留 `turnIndex`/`at`/`inputKind`，将 `inputText` 置为 `[owner-input-redacted]`，避免属主私聊给某成员的原文透传给助理）。 |
| `errors` | 最近 `turns` 轮内失败工具调用与宿主拒绝列表：`[{ turnIndex, at, tool, code, message }]`。 | `message` 限 500 字符并强制脱敏。 |

#### 强安全边界（fail-closed）

1. **同队严格校验**：仅允许本队 `observer` 读取**同一团队的 `router` 或 `member`**；目标为跨队会话、未入队会话、`personal-assistant`、或不存在的会话时，一律返回 `{ ok: false, code: 'not-team' }`（不泄露跨队会话是否存在）。
2. **凭据与隐私遮蔽**：复用 `src/superagent/host/credential-audit.ts` 的敏感路径/模式与授权头规则（`Authorization`、`x-dsh-owner-delegate`、`cookie`、`token`、`password`、私钥块等全部替换为 `[redacted]`）；任何命中凭据文件的读取结果正文直接替换为 `[credential-content-redacted]`；`turns` 中的用户输入默认替换为 `[owner-input-redacted]`，不回传属主私聊原文；只放出宿主能证明作者的两种来源（团队助理自己投入的话 `a2a-team-assistant`、宿主的提案决定通知 `consent-notice`，#1259）。一轮里混有任何别的来源就整轮遮蔽；宿主自动加的环境行（运行时、时间、技能目录等）不展示，也不参与这个判断。`a2a-relay` 一种来源里混着派单、队友与别的节点，仍遮蔽。
3. **审计先行（fail-closed）**：每次读取在返回数据前，向宿主审计流写入 `{ kind: 'observer.context.read', team, actor: me, target: session_id, view, turns, bytes }`（`bytes` 为**脱敏后实际返回给助理的 JSON 响应 UTF-8 字节数**，仅记元数据与字节数，绝不落正文或 `inputText`/`assistantText`）；审计写入失败时拒绝返回（`code: 'audit-unavailable'`）。

---

### 2.2 切片 R2（#931 D）：单一 `a2a_user` 超级工具

**目标**：让团队助理仅凭一个动态参数工具 `a2a_user` 即可按属主授权使用 `a2a-net user` 的受控子集，无需浏览器、无需为每条子命令堆叠独立工具，且绝不接触任何原始令牌、绝不冒用属主身份或绕过任何既有硬门。

#### 工具形态与同源 `USER_COMMAND_SPECS`（默认 `admin-forbidden` fail-closed）

```ts
// 注册名：a2a_user（仅加入 OBSERVER_TOOLS 的条件挂载，或由团队开关显式开放；绝不进入 MEMBER_TOOLS / ROUTER_TOOLS / ASSISTANT_TOOLS）
interface A2aUserArgs {
  command: string                  // 与 CLI `a2a user` 1:1 对齐的规范子命令名（见下表）或仅工具侧命令 'help' | 'context'
  args?: Record<string, JsonValue> // 子命令参数对象（动态校验）
}
```

- **单一事实源清单（`src/user-commands-manifest.ts`）**：抽出声明式命令表 `USER_COMMAND_SPECS`，每条记录包含 `{ command, cliCommand: string | null, toolOnly?: boolean, summary, argsSchema, category: 'read' | 'decide' | 'ticket' | 'session' | 'api' | 'admin-forbidden', teamScoped: boolean }`。
  - **新增 CLI 子命令默认 `admin-forbidden`（fail-closed）**：任何未在 `USER_COMMAND_SPECS` 中显式声明非禁类别的新增 `a2a user` CLI 子命令，运行时一律视作 `category: 'admin-forbidden'` 拒绝执行；单测门禁核对 `cli/a2a.mjs` `cmdUser()` 的全部子命令在 `USER_COMMAND_SPECS` 中均有精确条目（零遗漏、零漂移），**防止未来新增属主写命令静默进入可授权集合**；
  - `a2a_user { command: "help" }` 额外标出每条命令的 `cliCommand`（仅工具侧命令标注 `not-in-cli`）以及当前团队 `assistantScope` 下的状态（`allowed` / `scope-disabled` / `hard-forbidden`）。

#### CLI `a2a user` ↔ `a2a_user` 完整 1:1 映射表（核对 `cli/a2a.mjs@d83def14`）

| CLI 子命令（`cli/a2a.mjs`） | `a2a_user` 命令名 | `category` | 默认策略与归属/门禁说明 |
|---|---|---|---|
| `user issue` | `issue` | `admin-forbidden` | 永久硬禁（本地写委托库） |
| `user import` | `import` | `admin-forbidden` | 永久硬禁（导入属主令牌） |
| `user pair` | `pair` | `admin-forbidden` | 永久硬禁（设备配对发令牌） |
| `user nodes` | `nodes` | `admin-forbidden` | 永久硬禁（读本机委托簿多节点表） |
| `user list` | `list` | `admin-forbidden` | 永久硬禁（属主委托令牌列表） |
| `user revoke` | `revoke` | `admin-forbidden` | 永久硬禁（撤销属主委托） |
| `user node status` | `node status` | `admin-forbidden` | 永久硬禁（跨团队宿主进程信息；若后续只读需单开卡） |
| `user node install` | `node install` | `admin-forbidden` | 永久硬禁（安装包） |
| `user node rollback` | `node rollback` | `admin-forbidden` | 永久硬禁（回滚包） |
| `user node restart` | `node restart` | `admin-forbidden` | 永久硬禁（重启宿主） |
| `user builder inventory` | `builder inventory` | `admin-forbidden` | 永久硬禁（跨团队编制总览） |
| `user builder list` | `builder list` | `admin-forbidden` | 永久硬禁（跨团队建设席列表） |
| `user builder thread` | `builder thread` | `admin-forbidden` | 永久硬禁（建设席对话） |
| `user builder show` | `builder show` | `admin-forbidden` | 永久硬禁（蓝图详情） |
| `user builder request` | `builder request` | `admin-forbidden` | 永久硬禁（属主权建设请求） |
| `user builder answer` | `builder answer` | `admin-forbidden` | 永久硬禁（属主权建设回复） |
| `user builder review` | `builder review` | `admin-forbidden` | 永久硬禁（属主权蓝图评审） |
| `user builder withdraw` | `builder withdraw` | `admin-forbidden` | 永久硬禁（属主权撤回蓝图） |
| `user canvas label` | `canvas label` | `admin-forbidden` | 永久硬禁（属主权修改画布团队显示标签） |
| `user score` | `score` | `admin-forbidden` | 永久硬禁（属主权交付物打分） |
| `user ticket priority` | `ticket priority` | `admin-forbidden` | 永久硬禁（属主权工单插队/强制指派，违反 D19 助理不派单改派边界） |
| `user ticket stop` | `ticket stop` | `admin-forbidden` | 永久硬禁（属主权 `human/stopped` 强停工单） |
| `user session stop` | `session stop` | `admin-forbidden` | 永久硬禁（属主权强停席位会话） |
| `user teams` | `teams` | `read` | 仅返回调用方所属单队条目（禁止列出跨队） |
| `user state` | `state` | `read` | 默认推荐允许；强制绑定本队 `teamId` |
| `user decisions` | `decisions` | `read` | 默认推荐允许；仅返回本队待决卡 |
| `user decide` | `decide` | `decide` | 默认推荐允许；**强制经 `#970` `observerOrApproverDecide` 硬门**，记为助理代决（24h 属主改判窗） |
| `user request status` | `request status` | `read` | 默认推荐允许；仅查本队触发单状态 |
| `user request` | `request` | `ticket` | 默认推荐允许；**改走现有成员 `a2a_ticket_request` 路径，归属为助理（调用席位），绝不以属主身份建单** |
| `user answer` | `answer` | `ticket` / `decide` | 默认推荐允许，**强制分流防提权**：① 携带 `option` 或目标工单挂有待决卡时，**必须经 `observerOrApproverDecide` 硬门**（同 `decide` 拦截 P0/`inputs`/自提卡/小时配额，彻底阻断绕过）；② 纯文本答复/留注走助理备注通道（`a2a_ticket_note` / 助理归属答复），**明确归属为助理，绝不落成属主答复或属主备注** |
| `user sessions` | `sessions` | `read` | 默认推荐允许；强制限定本队 `teamId` 且过滤 `personal-assistant` |
| `user session read` | `session read` | `read` | 默认推荐允许；强制同队 `router`/`member`（禁读 `personal-assistant`），复走 R1 脱敏与审计 |
| `user session prompt`（`--steer` \| `--queue`） | `session prompt` | `session` | 默认推荐允许（`args.mode: 'steer' \| 'queue'` 对应 CLI `--steer`/`--queue`）；强制同队且禁触 `personal-assistant`，必填 `request_id`（复用 `PromptIdempotency`）与理由，**归属为助理（非 `inputKind: 'owner'`）** |
| `user api` | `api` | `api` | 默认不勾选；仅限本队只读 `GET` 及 `apiWriteAllow` 白名单，永久拦截全部属主管理/写路由 |
| *（仅工具侧，not in CLI）* | `help` | `read` | 始终允许；读取 `USER_COMMAND_SPECS` 并标明 `cliCommand` 与当前授权状态 |
| *（仅工具侧，not in CLI）* | `context` | `read` | 默认推荐允许；直接复用 R1 `a2a_ticket_read { kind: "context" }`（标注 `toolOnly: true`） |

#### 宿主内执行、严格归属与零令牌暴露

- `a2a_user` **不通过 shell 调 `a2a-net` 子进程**，也**不向模型或工具层下发 `X-DSH-Owner-Delegate` 明文令牌**。
- **严格调用方归属（绝不伪装成属主）**：通过 `a2a_user` 执行的**一切操作一律归属为团队助理（调用方席位 `{ actorKind: 'team-assistant', teamId, sessionId }`），绝不以属主（owner）身份写入工单请求、答复、备注、决策或会话输入**：
  - `request` 必须直接走现有成员通道 `a2a_ticket_request` 落单，不经属主 user-scope `POST /__dsh_a2a/superagent { action: 'request' }`，确保不携带属主权威或突破 D19 `inputs`/P0 边界；
  - `answer` 在目标为待决卡或带 `option` 时**必须走 `observerOrApproverDecide`**（与 `decide` 共享同一套 P0/`inputs`/自提卡/敏感/级别/小时配额硬拒绝与 24h 属主改判窗），纯文本留注走 `a2a_ticket_note` / 助理归属答复，绝不直接调属主 user-scope `action: 'answer'`；
  - `session prompt`（`mode: 'steer' | 'queue'`）送入成员会话时，消息来源标记为团队助理（非 `inputKind: 'owner'`）；
  - 审计统一复用 `OwnerDelegates.audit()`（`#1037`）写入 `owner-delegates-audit.jsonl`，固定带 `caller: "a2a_user:<team>:<session>"`、`action: "a2a_user.<command>"`、`target`（目标卡/工单/席位 ID）、`argsDigest`（脱敏参数摘要，永不落自由文本或密钥）；**审计写盘失败即拒绝执行**。
- 响应返回前经过递归脱敏扫描，确保任何 `token` / `secret` / `x-dsh-owner-delegate` / `cookie` 字段永不进入工具返回或事件日志。

#### `TeamSettings.assistantScope` 与不可绕过硬禁名单

```ts
export interface AssistantScopeRule {
  /** 默认 false（fail-closed，由属主在浏览器团队设置中显式开启并配置）。 */
  readonly enabled: boolean
  /**
   * 允许的子命令集合（默认推荐勾选：['help','teams','state','decisions','request status','sessions','session read','context','decide','request','answer','session prompt']）。
   * 即使配置中写入硬禁子命令或未登记子命令，保存与执行双侧均强制拒绝。
   */
  readonly allow: readonly string[]
  /** 仅当 allow 含 'api' 时生效：除只读 GET 外允许的同队 user-scope 写路径白名单（默认空数组）。 */
  readonly apiWriteAllow?: readonly string[]
  /** 宿主写盘时间戳（绝不信任客户端传入）。 */
  readonly armedAt?: string
}
```

**三道不可绕过硬门（优先级高于 `assistantScope.allow`）**：

| 硬门 | 规则 | 违规返回 |
|---|---|---|
| **1. 永久硬禁与默认拒绝（Hard Deny）** | 上表所有 `admin-forbidden` 命令——`issue`、`import`、`pair`、`nodes`、`list`、`revoke`、`node status\|install\|rollback\|restart`、`builder inventory\|list\|thread\|show\|request\|answer\|review\|withdraw`、`canvas label`、`score`、`ticket priority`、`ticket stop`、`session stop`、`saveSettings`——以及**任何未在 `USER_COMMAND_SPECS` 显式放行的新增 CLI 子命令**，永远不可通过 `a2a_user` 执行；即使写入 `assistantScope.allow` 也在保存与执行双侧拒绝。 | `{ ok: false, code: 'hard-forbidden' }` |
| **2. 同队隔离、归属约束与 `observerDecides` 硬门叠加** | ① 所有可读/可写子命令强制绑定调用方所属 `teamId`，参数中 `team` 若非本队或目标 `session_id`/`ticket_id`/`card_id` 不属本队一律拒绝；② **`decide` 以及携带 `option` 或命中待决卡的 `answer` 均强制复用 `#970` `observerOrApproverDecide` 硬门**（受 `observerDecides` 级别、小时配额、P0/`inputs`/敏感/自提卡硬拒约束，绝不借 `a2a_user` 提权成真属主）；③ `request` 走成员 `a2a_ticket_request`、`answer` 文本走助理备注，绝不以属主身份落单/留注；④ `session read` / `session prompt` 对 `personal-assistant` 与非本队会话强制拒绝，`session prompt` 必填 `request_id`（复用 `PromptIdempotency`）与理由且不得标为 `inputKind: 'owner'`。 | `{ ok: false, code: 'not-in-scope' }` 或 `{ ok: false, code: 'not-team' }` |
| **3. `api` 窄白名单** | `command: "api"` 仅允许调用本队作用域内的 `GET` 只读路径及 `apiWriteAllow` 显式列出的同队已注册 user 写路径；**永久拒绝** `/__dsh_a2a/owner-delegates*`、`/__dsh_a2a/node-ops*`、`/__dsh_a2a/admin*`、`/__dsh_a2a/canvas*`、`/__dsh_a2a/superagent/deliverables*`、`/__dsh_a2a/superagent/builder*`、以及带路径穿越（`..`、`%2e`）或未规范化的路径。 | `{ ok: false, code: 'api-not-allowed' }` |

> **`api` 写路径用正向清单（5a 评审定）**：`apiWriteAllow` 只收代码里登记过的写路径（`src/superagent/host/assistant-scope.ts` 的 `ASSISTANT_API_WRITE_ROUTES`），不在清单里的一律拒；清单只在评审通过后逐条增加。当前一条都没有登记：经 `a2a_user api` 发出的写请求会以属主身份落到属主的路由上，没有哪条路径已被证明在助理的范围之内，所以 `apiWriteAllow` 暂时什么也收不到。上表的永久拒绝改按前缀匹配并补全（含 `owner-settings`、`fleet-canvas-op`、整个 `superagent*`、`user/session/stop|release`），作为清单之外的第二道防线：登记了也不能落在这些前缀下。

> **与 G4（工作台属主操作 `workbench-market#1063`）的边界**：本切片不包含工作台侧写入能力；待 `workbench-market#1063` 属主令牌上线后，作为独立后续切片挂入，默认关闭且由属主单独开启。

#### 团队审计可视化

- `owner-delegates-audit.jsonl`（`#1037`）中 `caller` 以 `a2a_user:<team>:` 开头的行，通过现有 `GET /__dsh_a2a/owner-delegates`（增加可选 `team` 过滤）与 `a2a_ticket_read { kind: "user-audit" }`（仅本队 `observer` / 属主可见）双向投影，团队面板展示「时间、调用席位、子命令、目标对象、结果码」。

---

### 2.3 切片 R3（#931 E + G8 + J）：助理事件触发、均衡核心与自我度量记分牌

**目标**：让宿主以 60 秒边缘触发机制主动叫醒团队助理，并把「团队均衡（G8）」与「助理自我度量（J）」直接建立在宿主审计数据上。

#### A. 事件引擎（`src/superagent/host/assistant-events.ts`）

- **节拍与状态持久化**：独立于 `HEALTH_TICK_MS`（15 分钟属主健康卡）的 **60 秒轮询拍**（可测试注入时钟）；维护每队持久化状态文件（`<team-store>/assistant-events.json`，原子写盘），**仅在状态跃迁（边缘触发）或冷却到期时产生事件**，宿主重启后读取已落盘状态，绝不重复轰炸。
- **完整事件代号表**：

| 代号 | 触发条件（默认阈值，均可在 `TeamSettings.assistantEvents` 配置） | 恢复事件 | 数据来源（复用现有宿主状态） |
|---|---|---|---|
| `IDLE` | 持在办单的成员停下且最后回报非 `ready`，满 `idleMin`（默认 10 分钟） | `BACK` | `executor.list()` + `ownerSeatState` |
| `FREE` | 本队可执行成员（不含 observer / assistant）当前无在办单且空闲满 `freeMin`（默认 5 分钟） | `MOVE` | `executor.list()` + `listUserSessions` |
| `HALT` | 整队（总工 + 全部可执行成员）全空闲且无排队消息，满 `haltMin`（默认 5 分钟） | `MOVE` | 聚合全队 `ownerSeatState` |
| `QUIET` | 整队无任何工单状态变化/新回报/新派单，满 `quietMin`（默认 15 分钟） | `MOVE` | 团队事件时间线最新时间戳 |
| `PILE` | 某本队会话未消费排队消息 `>= pile`（默认 3 条） | `BACK` | `listUserSessions` 队列计数投影 |
| `JAM` | 某本队会话处于 `idle` 但存在未消费排队消息（`queued > 0`）满 1 拍 | `BACK` | `ownerSeatState` + 队列计数 |
| `CARD` | 新出现本队可由助理处理的待决卡、既有卡变为 `stale`、或待决卡等待超 `cardWaitMin`（默认 15 分钟） | — | `decisionCards()` + `observerDecisionCards()` |
| `FOCUS` | 配置了 `TeamSettings.goal` 且超过 `goal.everyMin`（默认 30 分钟）无标注该目标的 `ready` 回报（可选核对 `goal.node` 在 ygl 的证据时间戳；若无 ygl 连接则显式注明 `ygl-skipped`） | `MOVE` | 团队目标配置 + 工单完成记录 |
| `BALANCE` | 本队某席位（含助理自身）体会 `wrong > right` 或有体会但 `right === 0`，或最近 N 次回报每百字否定词密度超阈值（默认 `> 2.0`） | `BACK` | G8 均衡度量（见下） |
| `SELF` | 助理自身记分牌跌破任一硬阈值（已复盘率 `< 80%`、代决被改判率 `> 20%`、报完成失实 `>= 1` 次、插话打断正确方向 `>= 1` 次） | — | J 记分牌（见下） |

- **投递、合批、限频与 R7a 升级**：
  - 同一拍内产生的多个事件合并为**单条** `[助理事件]` 通知，每条事件附唯一结算 token `[助理事件 <id>]`，经现有 `deliverToSession(observer, text)`（`followup`，非 `steer`）送入助理下一轮；
  - 同类事件在未消费前仅保留最新一条（coalesce），每队每小时硬上限（默认 `maxPerHour: 12`，可配置）防止刷屏；
  - 助理通过 `a2a_ticket_request`、`a2a_ticket_note`、`a2a_decision_decide`、`a2a_card_cast` 或 `a2a_user` 在正文中引用该 token（或显式结算接口）即标记已处理；
  - **1 小时未处理自动升级**：沿用 `OBSERVER_SILENCE_MS`（1 小时，R7a），超期未结算或助理会话未加载时，宿主升级为给属主的待决/提醒卡并附原事件 token 与摘要。
- **团队设置扩展（`TeamSettings`）**：
  - `assistantEvents?: { enabled: boolean; on?: readonly AssistantEventCode[]; idleMin?: number; freeMin?: number; haltMin?: number; quietMin?: number; pile?: number; cardWaitMin?: number; maxPerHour?: number }`（**默认 `enabled: false`**，由属主在浏览器团队设置打开，避免未审先扰）；
  - `goal?: { text: string; node?: string; everyMin?: number; updatedAt?: string }`。
- **巡查与待办（TODO）**：继续直接复用 `SCHEDULE_TOOLS`（`schedule_create` / `schedule_update`，`target: this_session`），不在宿主新增第二套定时机制。

#### B. 团队均衡核心（G8：`a2a_ticket_read { kind: "balance" }`）

- 仅本队 `observer` 可读；返回本队每个席位（含助理自身）的两类指标：
  1. **体会均衡（`lessons`）**：按席位聚合 `right` / `wrong` 条数。优先通过宿主内部插件接缝调用 `dsh-prompt-templates` 的汇总接口（对齐 `dsh-prompt-templates#95` / PR `#134` 的 `/plugins/dsh-prompt-templates/lessons/summary?session_id=`）；当该插件未安装或未暴露汇总路由时，**显式返回 `lessons: { status: 'unavailable', reason }`，绝不伪造 0/0 或误报 `BALANCE`**。
  2. **回报否定词密度（`negationPer100`）**：对每席最近 `N`（默认 5）次工单回报计算每百字否定词频次，给出 `density` 与 `sampleChars`（样本不足 100 非空白字符时不触发阈值告警）。

#### C. 自我度量记分牌（J：`a2a_ticket_read { kind: "scorecard" }`）

- 仅本队 `observer` 与属主可读；全部由宿主从既有审计/事件/代决/投卡账本实时派生，**7 层指标**：
  1. **结果层**：`goal` 对应 `ready` 成果数、距上次进展分钟数；
  2. **属主负担层**：属主手动介入次数、到达属主面板的卡数、属主平均处理时长；
  3. **团队流动层**：累计空席分钟数、整队 `HALT` 分钟数、事件发出到助理首次出手的响应延迟、`PILE`/`JAM` 次数；
  4. **出招层**：出手总数、已复盘比例、按方式（`steer`/`queue`/`trigger`/`release`/`request`/`card`）与卡点标签分布的采纳率、插话打断正确方向次数；
  5. **决卡层**：助理代决总张数、24 小时内被属主改判率、同类卡重复次数；
  6. **说法准确层**：报「完成/合入/落盘」后经事后核对发现失实的次数；
  7. **自身均衡层**：助理自身 `right`/`wrong` 体会数与每百字否定词密度。
- 当任一指标跌破阈值（如已复盘率 `< 80%`、改判率 `> 20%`、失实 `>= 1`），事件引擎向助理发出 `SELF` 事件，由助理按人设约定自行收紧动作（先补复盘、主动降档同类卡交属主等）。

#### D. R3 可复现测试夹具定义（`FOCUS` 可选 ygl 检查 & G8 否定词词表）

- **`FOCUS` 可选 ygl 证据核对夹具**：事件引擎接收可注入接口 `yglEvidenceProbe?: (nodeId: string) => Promise<{ ok: true; latestEvidenceAt: number | null } | { ok: false; reason: string }>`。单测须用 3 个确定性桩覆盖：① 桩返回 `latestEvidenceAt` 在 `goal.everyMin` 窗口内 → 抑制 `FOCUS`；② 桩返回超期或 `null` 且无 `ready` 回报 → 触发 `FOCUS`；③ 未配置桩或桩返回 `{ ok: false, reason }` → 在事件载荷显式标注 `yglStatus: 'ygl-skipped'` 并仅依据工单 `ready` 时间戳判定（绝不静默当成无进展或阻塞事件拍）。
- **G8 否定词词表夹具（`DEFAULT_NEGATION_TERMS_V1`）**：实现须导出冻结版本化默认词表（中文：`['不要','不能','禁止','严禁','别','勿','不行','不可','错误','不对','失败','拒绝','漏了','遗漏','违背','违反']`；英文词边界匹配：`\b(don't|do not|never|cannot|can't|must not|wrong|failed|forbidden|missing)\b`，大小写不敏感），按「不重叠命中次数 ÷（非空白字符数 / 100）」计算 `density`，`minSampleChars = 100`，并支持单测通过参数注入自定义词表，保证 `BALANCE` 阈值回归完全确定可复现。

---

## 3. 切片 R4（人设与技能挂接）—— 人设文字改动提案（⚠️ 仅提案，待属主批）

> **治理声明**：本节所有文字均为**改动提案**；本 Draft PR **未修改** `src/superagent/prompts/observer.md`、`src/superagent/presets.patch.yml`、`src/skill/references/superagent.md` 中的任何一行。须经属主逐条批准后，再在独立实现 PR 中落盘，并同步跑 `scripts/verify-agent-presets-runtime.mjs` 与 A/B 对照验收。

### 3.1 预设元信息与边界提案（`src/superagent/presets.patch.yml`）

- **预设 ID 保持 `superagent-observer`**（兼容现有已入队会话与团队配置，零迁移断层）；
- **显示名提案**：`superagent 团队观察者` → `superagent 团队助理`；
- **默认技能挂载提案**：挂载团队调度工坊参考章节（`references/roles/business-dispatcher/` 或本仓内对应的公开通用调度规范），同时明示「技能只提供做法，不授予额外权限」；
- **角色隔离声明**：保留与 `personal-assistant`（`#1036`）的明确分工——团队助理服务于所属团队执行流与属主代决，个人助理服务于个人工作台市场派单与确认卡；
- **G1–G3 / G5 能力边界核对**：
  - **G1（源码与日志只读排障）**：`OBSERVER_TOOLS` 已含 `read`/`glob`/`grep`/`bash`/`pwsh`（`src/superagent/host/role-tools.ts:113-120`），提案在人设中明确「查阻塞优先读源码、日志与接口原始返回，不靠猜，不碰凭据与其他会话私有文件」；
  - **G2（平台缺口上报）**：不授予 `gh` 写权限，提案规定发现平台能力缺口时统一经 `a2a_outbound_request` 发往负责平台仓库的团队，并附过渡做法；
  - **G3（工作台只读验收）**：若团队需助理按报告验收，由属主按团队显式授出工作台只读 MCP 能力（如 `report_get` / `query`），人设规定验收分「结构、内容、业务批准」三层且业务批准留给属主；
  - **G5（跨队协调边界）**：明确跨队/跨节点统筹不归单队助理，遇跨队依赖一律上报根团队或属主总调度。

### 3.2 `src/superagent/prompts/observer.md` 结构改写提案（草案文本）

> 以下为建议替换现行「统计与分析卡点为主」段落的核心框架，**完整保留**已合的「少一步」（`#957`）、凭据红线（2026-11-11）、`inputs` 规则（`#888`）及静态/动态提示词分离（`#1041`）：

1. **身份与硬边界（一句定界）**：
   - 你是属主在本团队的分身（团队助理），负责盯进度、代决卡、查阻塞到根并主动推进，让属主只收到非本人不可的那一件事。
   - **不变边界**：路由、派单、改派与接执行单仍归总工；P0 卡、带属主 `inputs` 的卡、登录/凭据与生产安装重启仍归属主。
2. **开机清单（G11，静态口诀；动态状态通过工具读，不塞系统提示词）**：
   - 首次起步依次完成：① 读本队 `goal` 与团队 KB 中的常设裁定（`owner-ruling`）及本队体会；② 用 `schedule_create`（`target: this_session`）挂每 5 分钟巡查；③ 用 `a2a_ticket_read` 扫一遍 `team` / `cards` / `health` / `balance` / `scorecard`。
3. **四步主循环（C：`盯 → 决 → 查 → 推`）**：
   - **盯**：按事件通知（`[助理事件]`）和 5 分钟巡查逐席看谁在跑、谁空着、谁在排队、谁停摆；任何单席空着无在办单，或整队 15 分钟无动静，均视作异常处理。
   - **决**：按 `observerDecides` 代决权限内待决卡，每张卡必写理由与依据；超权卡先补齐事实与推荐选项再交属主。
   - **查**：先用 `a2a_ticket_read { kind: "context" }`（H）读清对方意图、进展与报错，把阻塞归入四类之一——**能力缺口 / 凭据或权限 / 外部依赖 / 规则拦住**——给出 1–3 条可行路径并标明推荐项。
   - **推**：选定路径后当轮推进——新活走 `a2a_ticket_request` 交总工，本队席位按出手手法纠偏/排队/投卡，平台缺口走 `a2a_outbound_request` 提给平台团队；每次出手记账并在 1–2 圈后复盘成效，写入 ygl-trees。
4. **事件 → 当轮动作表（F，与 R3 事件代号一一对应）**：
   - `FREE` / `HALT`：对照 `goal` 路线图，为每个空席（含手上仅挂「等外部」单的席位）经 `a2a_ticket_request` 提出一件离目标最近、可并行的工作（预检、核对、补因、分析、下一份草稿），一事一单。
   - `IDLE`：先读 `context(summary)`；缺东西就补，等外部就去推外部，什么都不缺就投卡或排队推它。
   - `CARD`：权限内直接 `a2a_decision_decide`（或 `a2a_user decide`）；遇 `stale` 改用请求把实事办掉并报缺口，不反复盲决；超权卡补齐材料交属主。
   - `QUIET`：视作自身监督失效，先逐席 `context(summary)` 全检再处置。
   - `PILE` / `JAM`：`PILE` 先停发并查消化受阻原因；`JAM` 触发叫醒一次并核对阻塞。
   - `FOCUS`：明确「离目标最近的一步是什么、谁在做」，无人做则当轮开请求。
   - `BALANCE`：先读 `context(turns)` 找出对方最近做成的事，待其报 `ready` 时排队请它写一条做对的体会；绝不在对方刚失败或卡住时催写体会。
   - `SELF`：严格执行自调表（已复盘率 `< 80%` 先补复盘不出新招；代决改判率 `> 20%` 主动降档交属主直到连续 10 张无改判；报完成失实后所有完成汇报强制附回读证据）。
   - 环境/能力故障：交本队有权限席位在授权范围内按具体路径排障，不转属主。
5. **五种出手手法与时机规矩（I）**：
   - 明确区分 **插话（`steer`）**、**排队（`queue`）**、**叫醒（`trigger`）**、**挂起（`release`）**、**开单（`a2a_ticket_request`）** 的适用条件；
   - 七条铁律：① 先读 `context(summary)` 再动；② 先看队列（同类未消费不重发、`>=3` 先停发查因）；③ 在跑且方向对绝不插话，最多排一条；④ 刚报 `ready` 是写体会与交下件活的最佳时机；⑤ 同一席一圈最多出手一次；⑥ 等外部时推外部不催等的人；⑦ 派新活走总工，纠偏找本人。
   - 写法：一条消息只说一件事（终点 + 下一步/可行路 + 证据 + 一句边界），少用否定词，写成该怎么做。
6. **待办、巡查、纠偏学习与属主回报（G6 / G7 / G9 / G10 / J）**：
   - **G6**：所有 `schedule_create` 待办正文必须写明「核什么、怎么核」；
   - **G7**：每圈末审视自身定时任务，随进展调节奏并记 ygl；
   - **G9**：属主就同类问题开口 `>= 2` 次，必追根并经 `a2a_member_rules_propose` 或体会沉淀规则；
   - **G10**：对属主回话简短口语，只给结果、下一步与走哪条路，无新进展回「·」，所有完成声明必附回读证据；
   - **J**：每圈末补上圈出手复盘；每 6 小时做一次三问自查写进 ygl；每日仅在会改变下一步决定时发一行趋势对比。

### 3.3 `src/skill/references/superagent.md` 同步提案

- 修订「For an observer」章节：说明观察者已升级为「团队助理」，保留 D19「不派单、不接执行单、不改派」，新增「受控代决（`observerDecides`）」「只读队员上下文（`context`）」「受控 `a2a_user`（`assistantScope`）」「事件触发与记分牌」四项能力边界，并与 `superagent-communication.md`（7 天队内交流）互相索引。

---

## 4. 实施分片与依赖顺序

```mermaid
flowchart LR
  M["已合底座 (#970/#986/#1036/#1037/#1041/#954)"] --> R1["R1: 本队上下文直读 (H)"]
  R1 --> R2["R2: 单一 a2a_user 超级工具 (D)"]
  R1 --> R3["R3: 助理事件 + 均衡 + 记分牌 (E/G8/J)"]
  R2 --> R4["R4: 人设提案落盘 + 预设挂载 + A/B 验收 (C/F/G/I)"]
  R3 --> R4
```

| 切片 | 范围 | 前置依赖 | 默认开关与破坏面 | 核心验收判据 |
|---|---|---|---|---|
| **R1（H）** | `a2a_ticket_read { kind: "context" }`（`summary`/`turns`/`errors`）+ 脱敏 + 同队门禁 + 审计 | 无（直接复用 `session-log-page.ts`、`user-sessions.ts`、`credential-audit.ts`） | 仅对本队 `observer` 开放；只读无副作用 | 跨队/非队/查 `personal-assistant` 返回 `not-team`；凭据路径正文被 `[credential-content-redacted]`、`inputKind === 'owner'` 原文被 `[owner-input-redacted]`；审计记录脱敏后 `bytes` 且写入失败拒返；真实场景测试（等运维席排障时不误催等待方席位、读出最近做成的事）。 |
| **R2（D）** | `src/user-commands-manifest.ts` + `a2a_user` 工具 + `TeamSettings.assistantScope` + `#1037` 审计复用与团队面板投影 | **R1**（`context` 子命令共享实现） | `assistantScope.enabled` **默认 `false`** | `USER_COMMAND_SPECS` 覆盖 `cli/a2a.mjs` `cmdUser()` 全部子命令且新增 CLI 子命令默认 `admin-forbidden`；硬禁命令（`node *`、`builder *`、`issue/import/pair/nodes/list/revoke`、`canvas label`、`score`、`ticket priority/stop`、`session stop`、`saveSettings`）即使写入 `allow` 仍返回 `hard-forbidden`；越权子命令返回 `not-in-scope`；`decide` 与带 `option`/命中待决卡的 `answer` 均无法突破 `observerDecides` 的 P0/`inputs`/自提卡/配额硬门；`request` 走 `a2a_ticket_request`、`answer` 文本走助理备注、`session prompt` 非 `owner` 归属；工具入参/出参/日志零明文令牌；审计写入 `owner-delegates-audit.jsonl` 并支持按队查。 |
| **R3（E + G8 + J）** | `assistant-events.ts`（60 秒边缘触发 + 持久化 + 合批 + 限频 + R7a 1h 升级）+ `TeamSettings.assistantEvents` / `goal` + `a2a_ticket_read { kind: "balance" \| "scorecard" }` | **R1**（`IDLE`/`BALANCE`/`SELF` 依赖上下文与状态投影） | `assistantEvents.enabled` **默认 `false`** | 整队空闲 5 分钟收到 `HALT`；新 P1 卡 / `stale` 卡收到 `CARD`；同拍多事件合并为一条且重启不重报；1 小时未结算带原 token 升级属主；`dsh-prompt-templates` 缺席时 `balance` 显式标 `unavailable` 不误报；`scorecard` 7 层数字与审计账本一致；跌破 `<80%` 复盘或 `>20%` 改判阈值触发 `SELF`。 |
| **R4（C + F + G + I）** | **经属主批准提案后**更新 `observer.md`、`presets.patch.yml`、`superagent.md`，并执行带/不带对照测试 + 上线前后一周 G12 指标对比 | **属主批准 §3 提案** + R1/R2/R3 合入 | 预设 ID 仍为 `superagent-observer`，不破坏存量会话 | ① `scripts/verify-agent-presets-runtime.mjs` 全绿；② F（3 情境）、H（2 情境）、I（4 情境）带与不带 A/B 对照中，带提案组全对且显著优于基线；③ G12 观察期（上线后 7 天 vs 上线前 7 天）记录属主插手次数、整队停摆分钟数、卡在属主处平均时长。 |

---

## 5. 本设计未覆盖与显式延期项

- **G4（工作台上代属主写操作）**：依赖 `workbench-market#1063` 属主令牌，另案排期，默认关闭；
- **G5（跨队/跨节点统筹）**：明确留归根团队或属主总调度，不在单队团队助理内扩权；
- **`#931 A`（`#970`）与 `#931 B`（`#986`）**：已合主干，本设计仅定义新增切片与它们的兼容约束，不回改其既定合同。
