# ADR：A2A 工具面的渐进式披露（单入口、角色 help、兼容与收敛指标）

- **关联议题**：`#909`
- **状态**：Draft 设计文档（**仅文档，未改业务代码、未注册新工具、未变更生产配置**）
- **设计承接**：承接 `#909` 非作者评审 `verdict: PASS` 的 v2 ADR 契约（含 B1/B2 闭环，原冻结基线 `881fd3f5`），并将现状工具清单、按角色分组与收敛投影同步更新至当前 `next/0.8` 基线 **`ade3e1b964019970b573d51aca7e51b17f09ee48`**。

---

## 1. 上下文与现状基线

### 1.1 测量口径与基线演进（`881fd3f5` → `ade3e1b9`）

对 6 个工具注册模块（`src/tools/info.ts`、`src/tools/act.ts`、`src/tools/files.ts`、`src/tools/task-read.ts`、`src/superagent/host/tools.ts`、`src/superagent/host/builder-tools.ts`）做 TypeScript AST 静态解析，展开 `takeUpTool` 两处工厂调用与字符串常量插值，不截断长说明；角色策略直接执行同一提交的 `src/superagent/host/role-tools.ts`。条件绑定的 `node_update_self`（`src/node-self.ts`）与外部团队动态 MCP 代理（`src/superagent/host/team-mcp-tools.ts`）单列说明，不混入本插件固定注册计数。

| 基线提交 | 本插件工具定义数 | 顶层 `description` 总字符（Unicode code points） | 顶层 `description` 总字节（UTF-8） | 最大单工具说明 |
|---|---:|---:|---:|---|
| `881fd3f5`（v2 冻结，2026-11-25） | 46 | 20,262 | 20,348 | `superagent_blueprint_propose`（2,362） |
| **`ade3e1b9`（当前 `next/0.8`，2026-12-04）** | **48** | **22,693** | **22,767** | `superagent_blueprint_propose`（2,362） |
| 增量变化 | **+2** | **+2,431（+12.0%）** | **+2,419（+11.9%）** | `a2a_card_cast` 720→1,471、`a2a_file_send` 382→845 等持续膨胀 |

`881fd3f5` 之后新增的 2 个工具定义：
1. `a2a_team_message`（`src/superagent/host/tools.ts:698`，167 字符）：团队成员间同伴通道工具，已列入 `TEAM_TOOLS`，仅当宿主 `peerMessageOf` 放行时可用。
2. `superagent_net_doctor`（`src/superagent/host/builder-tools.ts:190`，415 字符）：`#838 A` 组队顾问只读网络诊断工具，已加入 `BUILDER_TOOLS`。
   - **现状边界发现**：`ade3e1b9` 的 `src/superagent/host/role-tools.ts:137` 中 `TEAM_TOOLS` 尚未包含 `superagent_net_doctor`，导致两处外层可见面一并放行它：（1）`memberBoundary()` 对成员/观察者放行（外层允许集比显式数组多出它）；（2）`RoleTools.sync` 对无角色的**非团队普通会话**走 `hideTeamTools`（`role-tools.ts:345`，仅隐藏 `TEAM_TOOLS`），因此普通会话同样可见它。两处实际调用均靠 `builder-tools.ts:196` 内层 `isBuilder` 拒绝（`not-builder`）。将其补入 `TEAM_TOOLS` 可同时把成员/观察者与普通会话的外层可见面一并收走，并避免非 builder 角色的 `help` 露出该动作。

### 1.2 现状按角色分组（`ade3e1b9` 实测）

`roleTools(role)` 显式数组长度**不等于**成员/观察者在真实会话中可见的工具总数：
- **路由员（`router`）与组队顾问（`builder`）**是显式允许集（allowlist）；
- **成员（`member`）与观察者（`observer`）**走 T6 边界拒绝（`MEMBER_DENY` + `BOUNDARY_NAME` + 他角色 `TEAM_TOOLS` + 非本角色 `mcp__ygl__*`），因而额外可见 7 个非边界 A2A 读/文件管理工具（`a2a_teams`、`a2a_status`、`a2a_tasks`、`a2a_probe`、`a2a_file_grants`、`a2a_file_revoke`、`a2a_task_read`）以及上节指出的 `superagent_net_doctor`（内层仍拒）。
- 权限策略与处理器门槛分两层：外层允许不代表每次调用成功，工单归属、approver 身份、D10/D11 属主本人话语、P0 出站卡审批等仍由原处理器强制执行。

| 角色 | 策略形态 | 显式数组总长（含非 A2A） | 显式数组内本插件工具数 / 字符 | 外层策略允许本插件工具数 / 字符 | 相对显式数组额外放行的本插件工具 |
|---|---|---:|---:|---:|---|
| 路由员（`router`） | 显式 allowlist | 33 | 14 / 4,544 | 14 / 4,544 | 无 |
| 成员（`member`） | T6 边界 denylist | 37 | 11 / 4,488 | 19 / 9,485 | `a2a_teams`、`a2a_status`、`a2a_tasks`、`a2a_probe`、`a2a_file_grants`、`a2a_file_revoke`、`a2a_task_read`、`superagent_net_doctor`（内层拒） |
| 观察者（`observer`） | T6 边界 denylist | 42 | 16 / 7,873 | 24 / 12,870 | 同成员（8 项） |
| 组队顾问（`builder`） | 显式 allowlist | 29 | 12 / 7,529 | 12 / 7,529 | 无 |
| 非团队普通会话 | `hideTeamTools`（仅隐藏 `TEAM_TOOLS`，`role-tools.ts:345`） | — | — | 14 / 8,183（13 项 `self`/`network`/`file` 全量 7,768 字符 + `superagent_net_doctor` 415 字符，内层 `not-builder` 拒） | `superagent_net_doctor`（未入 `TEAM_TOOLS`，内层拒）；另含条件注册的 `node_update_self`（不计入 48 项） |

各角色按能力域分组现状：
- **路由员（14）**：`self`（`a2a_whoami`）、`team`（`superagent_split`/`route`/`read`/`reply`/`note`/`status`/`request`/`assign`/`rules_propose`/`rules_apply`/`decision_propose`）、`outbound`（`a2a_outbound_request`）、`tool`（`a2a_tool_request`）。
- **成员（显式 11，外层 19）**：`self`（`a2a_whoami`）、`ticket`（`a2a_ticket_read`/`report`/`ack`/`handback`/`request`，**无 `note`**）、`member`（`a2a_member_rules_propose`/`apply`）、`decision`（`a2a_decision_decide`）、`outbound`（`a2a_outbound_request`）、`file`（`a2a_file_fetch`，外层另含 `grants`/`revoke`）、`network`（外层含只读 `teams`/`status`/`tasks`/`probe`/`task_read`，**无** `route`/`report`/`exposure`）。
- **观察者（显式 16，外层 24）**：在成员基础上增加 `ticket`（`a2a_ticket_note`）、`decision`（`a2a_decision_propose`）、`card`（`a2a_card_cast`/`queue`/`draft`）。
- **组队顾问（12）**：`self`（`a2a_whoami`）、`network`（只读 `a2a_teams`/`status`/`tasks`）、`blueprint`（`superagent_blueprint_propose`/`apply`/`withdraw`）、`builder`（`superagent_org_read`/`rule_templates`/`net_doctor`/`issue_propose`/`issue_file`）。
- **条件同伴通道（1）**：`a2a_team_message`（位于 `TEAM_TOOLS`，仅当会话具备 `peerMessageOf` 授权时额外放行，默认角色基线为 0）。

### 1.3 已有先例与硬约束

1. `ygl-trees #311` 与本仓 `#897` 已采用 `{ domain, action, params } + help` 同型信封，旧名保留一版。本设计复用其发现形态，但**不以“只读/写”字样或外部 MCP 元数据代替权限判断**，严格沿用既有能力身份。
2. 可见性限制（`RoleTools.sync`）与执行守卫（`RoleTools.guard`）是两层独立防线；子执行器继承所属会话角色；`run_code` 只是传输层，内层每次调用仍受守卫。
3. D10/D11 属主本人话语、工单归属、团队确认卡、P0 出站审批及 `approver` 规则是不可妥协的产品安全边界；渐进披露只改变发现方式与描述载荷，不放宽任何安全门槛。

---

## 2. 单入口形态与角色过滤 `help`

### 2.1 同型信封与三级按需帮助（契约 `a2a-tools/1`）

最终收敛为**单个本插件入口**，候选工具名 **`a2a`**（实施前核对宿主原生工具注册表，严禁覆盖其它插件同名工具）。固定输入三字段：`domain`、`action`、`params`（`additionalProperties: false`）；不按领域拆多个入口工具，也不在请求参数中提供让模型选择版本的 `contract` 字段（版本由宿主本地 manifest 固定，通过 `help` 响应与内部动作记录公开）。

```json
{"action": "help"}
{"domain": "ticket", "action": "help"}
{"domain": "ticket", "action": "help", "params": {"action": "report"}}
{"domain": "ticket", "action": "report", "params": {"ticket_id": "...", "state": "progress", "summary": "..."}}
{"domain": "blueprint", "action": "help", "params": {"action": "propose", "op": "network.peer.add"}}
```

- **L1（模型常驻根定义）**：仅承载极短说明与三字段信封，不内联 48 个动作或蓝图全部 `ops` 的长文。实施预算：**顶层 `description ≤ 160` 字符、紧凑 JSON 定义 `≤ 700` UTF-8 bytes**（下例候选文案 **145 字符 / 530 bytes**）：

```json
{
  "name": "a2a",
  "description": "A2A actions for this session. Start with action=help; ask for a domain or action. The host checks role and existing approval gates on every call.",
  "parameters": {
    "type": "object",
    "properties": {
      "domain": {
        "type": "string",
        "description": "Domain from this session help."
      },
      "action": {
        "type": "string",
        "description": "help or an action this session may use."
      },
      "params": {
        "type": "object",
        "description": "Parameters from action help.",
        "additionalProperties": true
      }
    },
    "required": ["action"],
    "additionalProperties": false
  }
}
```

- **L2（按角色过滤的分级 `help`）**：
  - 根 `help`（`{"action":"help"}`）：只列本调用者当前可用的 `domain` 清单（预算 `≤ 1,500` 字符）；
  - 域 `help`（`{"domain":"<d>","action":"help"}`）：只列该域下本调用者当前可用的 `action` 摘要（预算 `≤ 2,500` 字符）；
  - 动作详情（`{"domain":"<d>","action":"help","params":{"action":"<a>"}}`）：返回必填参数、原参数 schema、前置条件、副作用、一个示例及 `legacy` 旧名（预算 `≤ 6,000` 字符）；
  - 蓝图单 `op` 详情（`{"domain":"blueprint","action":"help","params":{"action":"propose","op":"<op>"}}`）：`blueprint/propose` 动作详情只给简短说明与 `op` 索引，单 `op` 参数细则按 `params.op` 单独拉取（预算 `≤ 4,000` 字符），避免把 2,362 字符的 `superagent_blueprint_propose` 原样平移成启动载荷。
  - 若某层超出预算，必须按已声明选择器继续拆分，**不得靠截断安全约束过闸**。

- **L3（受控执行与失败关闭）**：
  - 已知动作可直接调用，不强制先调 `help`；`help` 不授予任何权限，每次执行重新判定；
  - `help` 永不触发业务 `execute`、不建卡、不联网、不改配置，可沿用宿主调用审计；
  - `help` 的 `params` 仅收 `action` / `op` 并校验合法组合；业务 `params` 沿用对应动作原参数 schema；
  - 任何未知 `domain`/`action`、非字符串选择器、非普通对象 `params`、原型污染键（`__proto__`/`constructor`/`prototype`）、越权或版本不符均 **fail-closed** 拒绝，不做前缀、大小写或模糊匹配。

- **不采纳备选**：每领域一个工具（继续膨胀且重复分派守卫）；万能转发旧名/REST/脚本（破坏安全收敛）；按会话动态注册全量目录（依赖未核实的缓存/撤权/重放机制）。

### 2.2 接入顺序与 48 项封闭映射

**分阶段切片（待属主拍板后再排实现 PR）**：
1. **S0 + S1（基座 + `blueprint` 试点）**：先解耦「授权能力身份（canonical capability ID）」与「模型可见展示名」，建立封闭分派器、角色过滤 `help` 与可信动作身份链路；首批接入 `blueprint/propose`、`blueprint/apply`、`blueprint/withdraw`（保留原待审批批次语义，不新增多 action 批执行或单 op 直通旁门）。
2. **S2（`ticket` 试点）**：接入 `ticket/read`、`report`、`ack`、`handback`、`request`、`note`（成员仅前 5 项，**`note` 仅观察者**；路由员的 `superagent_read`/`superagent_note` 保持独立映射 `team/read`/`team/note`，严禁借同名重载跨角色）。
3. **S3+（其余领域逐组接入）**：按 `self`/`network`/`file`、`builder`（含 `net-doctor`）、`team`（含条件 `peer-message`）、`member`、`card`（含 `cast`/`queue`/`draft`）、`tool`、`decision`/`outbound`（高风险门槛逐项验证等价后接入）推进。

**空壳避免原则**：仅当某角色在当前版本**至少拥有一项已接入且可用**的动作时，才向该角色暴露 `a2a` 入口。因此在仅完成 `blueprint` + `ticket` 两试点时，`router` 尚无已接入动作，不凭空多出一个只有空 `help` 的 `a2a` 入口。

完整 48 项封闭映射见 [附录 A](#附录-a48-个工具定义逐项测量与封闭映射ade3e1b9)。映射**不新增任何权限**，未接入项保留原旧入口，严禁落入通用反射分支。

### 2.3 权限、可信动作身份与安全契约（承接 v2 B1/B2 闭环）

#### 能力与展示解耦
- 保留稳定的 `canonical capability ID`（可沿用原工具名作为内部稳定 ID），独立维护权限策略（`ROLE` / `MEMBER_DENY` / `TEAM_TOOLS` / 属主 `grants` / `blocked` / `blockable`）；展示层与 `help` 过滤均从「已接入 manifest ∩ 当前能力策略 ∩ 宿主可用条件」交集生成。
- `help` 可按（会话、角色、策略版本、manifest 版本）隔离缓存并在变更时失效；**执行授权永不缓存**。
- 普通非团队会话须保留其原有 `self`/`network`/`file` 能力：不得把整个 `a2a` 根名粗暴塞入 `TEAM_TOOLS`，也不能移出后令团队动作对普通会话放行，必须在分派层按 `canonical capability ID` 分类。

#### B1：可信动作身份、持久事件与污染恢复
- **不可变 `ActionIdentity`**：在既有审计/角色 guard 之前完成无副作用宿主解析，绑定至注册表签发的 `exec.token`（不修改冻结的 `exec`，不信任参数或返回值 JSON 中的同名字段）。内部携带：`formatVersion`、`dispatchContract`（`a2a-tools/1`）、`manifestRevision`、`executionId`、`capabilityId`、`domain`/`action`/`legacyName`、`transportName`/`callId`/`rootCallId`/`parent`/`subCallId`、`originLog`/`startEventSeq`/`executorSession`/`authoritySession`/`teamRef`、阶段与来源分类结论。角色继承只约束权限，**原处理器仍收到真实 `exec.agent`，不得以父会话冒名执行**。
- **插件自有 `ActionJournal`**：单写者、按会话分段，保存在插件受控运行态目录（不落项目 `tmp/` 或模型参数）。
  - 业务执行前完成原子落盘（含真实持久屏障，不以 `Session.append` 返回当磁盘 flush），落盘失败拒绝执行业务；
  - 业务执行后在结果交付给模型/SDK 前完成来源结论落盘，落盘失败不交付不明来源正文、保留 `started/uncertain` 且不自动重放有副作用动作；
  - 既有污染判定（`src/index.ts` 即时 `SessionTaint`、`src/node-self.ts` 历史 `A2A_READ_TOOLS` 扫描）统一改读同一可信 `capabilityId`/`legacyName`，严禁把 `a2a` 或 `run_code` 整体加入 `A2A_READ_TOOLS`；
  - 原生路径通过既有 `output.presentationMeta` 保存 `a2aActionRef` 与既有 `a2aPeerContent`/`a2aOutboundBody`；PTC 路径通过既有 `rootCallId`/`parentCallId`/`subCallId` 与 `ActionJournal` 关联，默认保持旧 PTC 保守远端判定；`fork` 前缀沿原日志身份查找；任何缺失/冲突/未知版本均保守拒绝且不从正文补造身份；`#881` 的 `a2aOutboundBody` 交付前持久限制继续优先；
  - 若目标运行时 SDK 无法稳定完成上述关联或阻断提前交付，则不开放聚合入口，停留在旧工具面。

#### B2：凭据审计卡持久绑定与旧卡迁移
- **新卡生成即绑定**：在审计 guard 读取 `ActionIdentity`，与决策卡同一持久提交写入宿主专有 `credential binding`（`formatVersion`、`teamRef`、`authoritySession`、`executorSession`、`traceRef`、精确 `capabilityId`/`manifestRevision`、原团队策略范围；非 A2A 工具保留精确工具名；未解析调用标 `unresolved`）。载荷不进入模型可写 `DecisionSpec`，绑定落盘成功前不发布“可按动作禁用”卡片。
- **BLOCK 与 STOP**：重启恢复时从不可变绑定读取目标，按 `canonical capability ID` 原子写入/解除属主 `block`（与既有 `blockedTools` 无损对齐，旧别名退役不擦除既有 block），`help` 与执行同读该集合；`report`/`ack` 等不可 block 协议能力保持原 `blockable` 保护，严禁写根名 `a2a` 整包封禁报告通道；STOP 仅作用于原绑定会话当前所持工单。
- **旧卡与整包授权拒绝**：历史具名旧卡仅在宿主来源、原会话与精确旧名可唯一核对且一对一映射时迁至 canonical 目标；只写 `a2a`、多义或矛盾时拒绝实施并保留审计（不猜全禁/全授）。`tool/request` 须在 `already-yours` 分支**之前**拒绝 `a2a`/`run_code` 等整包根名申请，退役旧名保持稳定 `TEAM_TOOLS` 墓碑分类不可被普通 grant 复活。

#### 必须覆盖的失败与行为验收矩阵（11 类 B1/B2 + 跨角色反向）

| 编号 | 验收场景 | 必须断言的结果 |
|---|---|---|
| B1-1 | native 新旧入口返回相同远端行/远端错误 | 即时 `SessionTaint` 与历史 `sessionSource` 逐项相等，标记向 subagent 祖先传播 |
| B1-2 | native 新旧入口返回纯本机行且可信 `a2aPeerContent=false` | 不新增远端污染，重启/回看结论一致；已有 sticky taint 不被清除 |
| B1-3 | PTC 新旧远端读取（丢 meta / 仅 start / 取消 / 并行混入 `help`） | 精确定位子动作并保持旧 PTC 保守远端证据；并行 `help` 不替其它子调用洗白 |
| B1-4 | `help` 与 `self/whoami` 等纯本机正例 | native/PTC 均不因外层名 `a2a` 误标；身份丢失时保守拒本机自更新授权 |
| B1-5 | `fork` 继承、`session-reference`、子执行器与账本写失败故障注入 | 不串会话；缺失/冲突键不猜本机；before/after 屏障失败不漏交正文、不自动重放 |
| B1-6 | `outbound_result`（`team/read`、`ticket/read`） | 交付前持久化受限标记，输出与历史均保留 `a2aOutboundBody` 及过滤语义 |
| B2-1 | 新凭据卡审计 `network/probe` 重启后选 BLOCK | 仅禁 `probe` 能力，新旧入口同拒、`help` 同步隐藏、`report`/`ack` 仍可用 |
| B2-2 | 既有旧别名 block 在旧名退役后的保持 | 删公开旧名不删策略，新入口仍被同一能力 block；`TEAM` 与 `blockable` 不漂移 |
| B2-3 | 旧卡只写 `a2a` / 多义 / 伪造展示文本 | 返回目标不明且 `blocked=false`，不改既有策略，保留审计 |
| B2-4 | `tool/request` 申请 `a2a`/`run_code` 与待决旧卡回放 | 在 `already-yours` 前拒绝整包授权，过时卡/退役旧名不扩权 |
| B2-5 | STOP 范围及跨角色/非法信封反向 | STOP 仅停原绑定会话当前工单；member 调 `ticket/note`、builder 调 `team/route`、非字符串/污染键、伪造本人话语、P0 未批/换正文/自批均拒绝且业务处理器零调用 |

---

## 3. 兼容期与迁移契约

1. **严格一版兼容（版本 R 过渡，R+1 才可退役）**：
   - 某能力族首次接入 `a2a` 的**发布版本 R** 完整保留其旧工具名与原参数校验，但旧工具顶层 `description` 收敛为兼容短句：
     `Legacy alias: a2a <domain>/<action>; help for params.`（全 48 项中最长 **58 字符**），不再复制原长说明；
   - 未实际提供受守卫 `a2a-tools/1` 的宿主，禁止提前将旧说明削成不可执行的指路牌；
   - **下一个发布版本 R+1** 才**可**移除该族旧名；单个提交、热重启或一轮对话不构成一个发布版本。退役前置条件：发布说明声明版本号、兼容测试通过、在途旧调用排空并经属主迁移确认；未排空则顺延兼容并如实标注“尚未收敛”，严禁为指标删除唯一报告通道。
   - 说明按工具注册、对全部会话相同：拿不到根入口的会话仍可调用的旧工具保留原说明（现为 `a2a_whoami`，路由员与个人助理在用）。
2. **同源执行，不留暗门**：兼容期旧名与新入口调用同一个 canonical 执行器与同一守卫链，不保留“已删公开名但绕开守卫”的旧路由。
3. **自省 7 工具不并入 A2A**：`SELF_REFLECT_TOOLS`（`lesson_write`/`none`/`keep`/`timeline`/`type_propose`、`selfcheck_write`/`conclude`，对应 `dsh-prompt-templates` 的 `LESSON_SELF_TOOLS`）继续由原宿主/插件独立管理，**严禁将 `a2a` 加入 `LESSON_SELF_TOOLS`**。
4. **卡片与预设按结构条件渲染**：仅当当前会话实际具备受守卫 `a2a-tools/1` 且该角色拥有对应动作时，系统指令才渲染新调用示例；否则保留旧示例。必须按结构分段渲染系统自有文本，严禁对用户 project/scope/标题/历史引用做整行正则替换（吸取 `#897` 教训）。
5. **原生与 `run_code` SDK 双面收敛**：`run_code` 仅是传输层，统计与退役必须同时覆盖原生 `tools/list` 与注入 `run_code` 的嵌套 SDK 函数签名/说明。

---

## 4. 收敛指标与机械验收判据（`ade3e1b9` 实测投影）

以下投影以 `ade3e1b9` 实测的 48 项定义为基线，采用候选根定义（**145 字符 / 530 bytes**）与兼容别名模板（最长 **58 字符**）。**所有未来阶段数字均为设计预算投影，非已实现运行结果。**

### 4.1 各角色本插件工具数 / 顶层 `description` 字符数

| 角色 | 基线（`ade3e1b9`） | 两试点兼容期（`blueprint` + `ticket`） | 两试点旧名退役后 | 全部 48 项收敛后 |
|---|---:|---:|---:|---:|
| 路由员（`router`） | 14 / 4,544 | 14 / 4,544 | 14 / 4,544 | **1 / 145** |
| 成员（`member`） | 19 / 9,485 | 20 / 7,379（试点说明净降 84.4%） | 15 / 7,136 | **1 / 145** |
| 观察者（`observer`） | 24 / 12,870 | 25 / 10,396（试点说明净降 85.0%） | 19 / 10,106 | **1 / 145** |
| 组队顾问（`builder`） | 12 / 7,529 | 13 / 5,144（试点说明净降 88.7%） | 10 / 4,986 | **1 / 145** |
| **全局定义全集** | **48 / 22,693** | **49 / 17,689** | **40 / 17,241** | **1 / 145** |

> 注：兼容期**工具数会临时 `+1`**（新入口 + 兼容旧名并存），不可宣称数量已收敛；兼容期以「顶层描述负载大幅下降」验收，旧名按版退役后才计入「数量收敛」。路由员在两试点阶段无新接入动作，不增加空壳入口。

### 4.2 确定性可见工具总数投影（`RoleTools.sync` 内存夹具）

在固定内存注册夹具（共 79 项 = 附录 A 的 48 项本插件定义 + 以下 31 项非 A2A 夹具工具；无额外外部插件、grants/blocks；`run_code` 传输层不计入原生工具表）上执行真实 `RoleTools.sync` 所得可见总数（`C_r` 为未变的非 A2A 工具数，真实节点总数为 `C_r + A_r`，全部收敛后目标为 `C_r + 1`）：

- **31 项非 A2A 夹具精确清单**（均取自 `src/superagent/host/role-tools.ts` 常量，可直接独立复核 `C_r`）：
  - **15 项 work**（`MEMBER_WORK_TOOLS`）：`read`、`write`、`edit`、`read_image`、`glob`、`grep`、`bash`、`pwsh`、`job_output`、`job_list`、`job_kill`、`web_search`、`web_fetch`、`skill`、`todo_write`；
  - **7 项 self-reflection**（`SELF_REFLECT_TOOLS`）：`lesson_write`、`lesson_none`、`lesson_keep`、`lesson_timeline`、`lesson_type_propose`、`selfcheck_write`、`selfcheck_conclude`；
  - **5 项 ygl**（`YGL_WORK_TOOLS`）：`mcp__ygl__read`、`mcp__ygl__trees`、`mcp__ygl__write`、`mcp__ygl__verify`、`mcp__ygl__doctor`；
  - **4 项现代 schedule**（DSH 0.2.2 世代）：`schedule_create`、`schedule_edit`、`schedule_list`、`schedule_view`。
  - 对应 `C_r` 分解：`router` = 4 schedule + 7 self-reflection + 2 `YGL_READ_TOOLS` + 4 `ROUTER_READ_TOOLS` = **17**；`builder` = 4 schedule + 7 self-reflection + 4 `read/glob/grep/skill` = **15**；`member` 与 `observer`（T6 denylist）保留全部 31 项 = **31**。

| 角色 | `C_r`（非 A2A） | 基线完整总数 | 两试点兼容期 | 两试点去旧后 | 全部收敛后（`C_r + 1`） |
|---|---:|---:|---:|---:|---:|
| 路由员（`router`） | 17 | 31 | 31 | 31 | **18** |
| 成员（`member`） | 31 | 50 | 51 | 46 | **32** |
| 观察者（`observer`） | 31 | 55 | 56 | 50 | **32** |
| 组队顾问（`builder`） | 15 | 27 | 28 | 25 | **16** |

显式数组旧口径对照（仅作历史参照，不可替代真实可见集快照）：

| 角色 | 当前数组（`ade3e1b9`） | 两试点兼容期 | 两试点去旧后 | 全部去旧后 |
|---|---:|---:|---:|---:|
| 路由员 | 33 | 33 | 33 | 20 |
| 成员 | 37 | 38 | 33 | 27 |
| 观察者 | 42 | 43 | 37 | 27 |
| 组队顾问 | 29 | 30 | 27 | 18 |

> 另注：若在实施 S0 时同步将 `superagent_net_doctor` 补入 `TEAM_TOOLS`，成员、观察者与非团队普通会话的基线本插件外层允许数将各自 `-1`（成员 19→18、观察者 24→23、普通会话 14→13 / 8,183→7,768 字符；上述夹具下完整总数分别为成员 50→49、观察者 55→54、普通会话 45→44），全部收敛后四角色仍同为 `C_r + 1`（18 / 32 / 32 / 16）。

### 4.3 合入实现前的 6 条机械验收判据

1. **同快照双面计量（按实施当时 HEAD 重测）**：本文数字钉在 `ade3e1b9`，若有在途 PR 修改工具顶层 `description` 或新增工具，实施 PR 合入前必须以同一 AST 测量与 `RoleTools.sync` 快照脚本在**当时 HEAD** 重新采集基线与增量作为验收准绳；固定同一宿主/预设/插件/标志/角色/grant/block 快照，导出实际 `tools/list` 与 `run_code` 注入 SDK，分别报告总工具数、本插件归属数（不得仅按 `a2a_` 前缀计数）、顶层 `description` 字符数、全部参数 schema + SDK 声明的 UTF-8 总字节数。
2. **载荷硬预算**：根入口 `description ≤ 160` 字符、紧凑 JSON 定义 `≤ 700` bytes；两试点长说明合计至少下降 **80%**（投影 84.4%–88.7%），且含参数 schema 在内的初始总 payload 严格低于基线（禁止把长文挪进参数 `description` 或 `_meta` 逃避计数）。
3. **数量上限与非 A2A 不变性**：兼容期本插件工具数上限为 `原定义数 + 1`（不得每域加入口）；全部退役后四角色各 1 个入口、总可见数收敛至 `C_r + 1`，非 A2A 工具集合逐项不变。
4. **权限与等价测试**：每个允许的 canonical 能力具备新旧入口合法参数/输出等价正向断言；去旧前后各角色授权集合逐项相等，新增能力须另案审批。
5. **真实变异击杀**：对 `help` 误执行业务、绕过角色检查、删 owner/P0/D10 检查、丢 `presentationMeta`/`a2aOutboundBody`、整行改写卡片、错改 `TEAM_TOOLS`、改回 `exec.name` 判污染、按卡片展示文本或根名 `a2a` 执行 block、绕过 `already-yours` 整包 grant 逐项构造真实变异反证（禁止以超时或报错字面比较冒充击杀）。
6. **降级与在途安全**：新入口未注册、角色未放行或版本未知时，卡片自动回退合法旧说明；任何退役版本不得留下无法 `report`/`ack`/`handback` 的在途会话。

---

## 5. 代价、非目标与待属主拍板项

- **代价**：按需调用多一次 `help` 往返与结构化分派；需实现 `ActionIdentity`/`ActionJournal` 与新凭据卡绑定（非简单 `switch`）；兼容期工具数先 `+1`。
- **非目标（本案推迟）**：动态注册任意外部插件目录、跨插件通用转发、REST 透传、变更 `ygl-trees` 授权语义、合并自省 7 工具、`#838` 网络配置热加载实现。
- **待属主拍板**：
  1. 确认采用「单入口 `a2a`（`a2a-tools/1`）+ 独立 canonical 能力策略 + `blueprint → ticket` 首批试点 + 至少一版完整兼容」路线；
  2. 指定首个实现版本 `R` 与旧名退役发布窗口 `R+1` 的排空判据；
  3. 确认是否在 S0 同步把 `superagent_net_doctor` 补入 `TEAM_TOOLS`（同步收走成员/观察者的 `memberBoundary` 外层放行**以及**非团队普通会话的 `hideTeamTools` 外层可见面，与内层 `isBuilder` 完全对齐）。

---

## 附录 A：48 个工具定义逐项测量与封闭映射（`ade3e1b9`）

> 所有字节与字符数均由 TypeScript AST 对 `ade3e1b964019970b573d51aca7e51b17f09ee48` 直接实测，可独立加总复核（合计 **48 项 / 22,693 字符 / 22,767 UTF-8 bytes**）。

| 原工具名 / 内部能力 ID | 规范 `domain/action` | `description` 字符 | UTF-8 bytes | 源码位置（`ade3e1b9`） | 主要归属角色 |
|---|---|---:|---:|---|---|
| `a2a_whoami` | `self/whoami` | 477 | 479 | `src/tools/info.ts:224` | 全部角色 + 普通会话 |
| `a2a_teams` | `network/teams` | 1,625 | 1,633 | `src/tools/info.ts:343` | builder、普通会话（member/observer T6 放行） |
| `a2a_status` | `network/status` | 538 | 540 | `src/tools/info.ts:486` | builder、普通会话（member/observer T6 放行） |
| `a2a_tasks` | `network/tasks` | 650 | 650 | `src/tools/info.ts:678` | builder、普通会话（member/observer T6 放行） |
| `a2a_probe` | `network/probe` | 798 | 798 | `src/tools/info.ts:838` | 普通会话（member/observer T6 放行） |
| `a2a_exposure` | `network/exposure` | 460 | 464 | `src/tools/act.ts:75` | 普通会话（团队角色拒绝） |
| `a2a_report` | `network/report` | 474 | 476 | `src/tools/act.ts:124` | 普通会话（团队角色拒绝） |
| `a2a_route` | `network/route` | 542 | 544 | `src/tools/act.ts:193` | 普通会话（团队角色拒绝） |
| `a2a_task_read` | `network/task-read` | 360 | 362 | `src/tools/task-read.ts:21` | 普通会话（member/observer T6 放行） |
| `a2a_file_send` | `file/send` | 845 | 851 | `src/tools/files.ts:104` | 普通会话（团队角色拒绝） |
| `a2a_file_fetch` | `file/fetch` | 388 | 392 | `src/tools/files.ts:268` | member、observer、普通会话 |
| `a2a_file_grants` | `file/grants` | 342 | 342 | `src/tools/files.ts:381` | 普通会话（member/observer T6 放行） |
| `a2a_file_revoke` | `file/revoke` | 269 | 269 | `src/tools/files.ts:402` | 普通会话（member/observer T6 放行） |
| `a2a_ticket_read` | `ticket/read` | 962 | 962 | `src/superagent/host/tools.ts:748` | member、observer（按角色过滤 `kind`） |
| `a2a_ticket_report` | `ticket/report` | 431 | 433 | `src/superagent/host/tools.ts:334` | member、observer |
| `a2a_ticket_ack` | `ticket/ack` | 295 | 295 | `src/superagent/host/tools.ts:827` | member、observer |
| `a2a_ticket_handback` | `ticket/handback` | 197 | 197 | `src/superagent/host/tools.ts:830` | member、observer |
| `a2a_ticket_request` | `ticket/request` | 609 | 609 | `src/superagent/host/tools.ts:552` | member、observer |
| `a2a_ticket_note` | `ticket/note` | 415 | 419 | `src/superagent/host/tools.ts:570` | **仅 observer** |
| `superagent_split` | `team/split` | 408 | 412 | `src/superagent/host/tools.ts:187` | router |
| `superagent_route` | `team/route` | 533 | 535 | `src/superagent/host/tools.ts:210` | router |
| `superagent_read` | `team/read` | 230 | 230 | `src/superagent/host/tools.ts:229` | router |
| `superagent_reply` | `team/reply` | 367 | 371 | `src/superagent/host/tools.ts:267` | router |
| `superagent_note` | `team/note` | 267 | 267 | `src/superagent/host/tools.ts:303` | router |
| `superagent_status` | `team/status` | 128 | 128 | `src/superagent/host/tools.ts:321` | router |
| `superagent_request` | `team/request` | 275 | 275 | `src/superagent/host/tools.ts:406` | router |
| `superagent_assign` | `team/assign` | 319 | 319 | `src/superagent/host/tools.ts:420` | router |
| `superagent_rules_propose` | `team/rules-propose` | 230 | 230 | `src/superagent/host/tools.ts:434` | router |
| `superagent_rules_apply` | `team/rules-apply` | 154 | 154 | `src/superagent/host/tools.ts:454` | router |
| `superagent_decision_propose` | `team/decision-propose` | 247 | 247 | `src/superagent/host/tools.ts:527` | router |
| `a2a_team_message` | `team/peer-message` | 167 | 167 | `src/superagent/host/tools.ts:698` | 条件放行（`peerMessageOf` 团队成员） |
| `a2a_member_rules_propose` | `member/rules-propose` | 158 | 158 | `src/superagent/host/tools.ts:470` | member、observer |
| `a2a_member_rules_apply` | `member/rules-apply` | 125 | 125 | `src/superagent/host/tools.ts:491` | member、observer |
| `a2a_decision_propose` | `decision/propose` | 188 | 188 | `src/superagent/host/tools.ts:538` | observer |
| `a2a_decision_decide` | `decision/decide` | 290 | 290 | `src/superagent/host/tools.ts:719` | member、observer（需属主点名 `approvers`） |
| `a2a_outbound_request` | `outbound/request` | 556 | 556 | `src/superagent/host/tools.ts:679` | router、member、observer |
| `a2a_tool_request` | `tool/request` | 353 | 353 | `src/superagent/host/tools.ts:655` | router |
| `a2a_card_cast` | `card/cast` | 1,471 | 1,471 | `src/superagent/host/tools.ts:588` | observer |
| `a2a_card_draft` | `card/draft` | 735 | 741 | `src/superagent/host/tools.ts:612` | observer |
| `a2a_card_queue` | `card/queue` | 576 | 582 | `src/superagent/host/tools.ts:635` | observer |
| `superagent_blueprint_propose` | `blueprint/propose` | 2,362 | 2,366 | `src/superagent/host/builder-tools.ts:200` | builder |
| `superagent_blueprint_apply` | `blueprint/apply` | 257 | 257 | `src/superagent/host/builder-tools.ts:222` | builder |
| `superagent_blueprint_withdraw` | `blueprint/withdraw` | 69 | 69 | `src/superagent/host/builder-tools.ts:244` | builder |
| `superagent_org_read` | `builder/inventory` | 426 | 428 | `src/superagent/host/builder-tools.ts:168` | builder |
| `superagent_rule_templates` | `builder/rule-templates` | 249 | 253 | `src/superagent/host/builder-tools.ts:176` | builder |
| `superagent_net_doctor` | `builder/net-doctor` | 415 | 419 | `src/superagent/host/builder-tools.ts:190` | builder（未入 `TEAM_TOOLS`，当前外层对 member/observer/普通会话可见但内层拒；待补入 `TEAM_TOOLS`） |
| `superagent_issue_propose` | `builder/issue-propose` | 267 | 267 | `src/superagent/host/builder-tools.ts:289` | builder |
| `superagent_issue_file` | `builder/issue-file` | 194 | 194 | `src/superagent/host/builder-tools.ts:313` | builder |

> 合计：**48 项 / 22,693 字符 / 22,767 UTF-8 bytes**（`a2a_ticket_ack` 与 `a2a_ticket_handback` 由 `takeUpTool` 工厂产生，分别计数）。
