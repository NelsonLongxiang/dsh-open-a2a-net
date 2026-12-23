# superagent 团队的 MCP 接入（运维指南）

**交付对象**：在宿主机上配置 superagent 团队的属主或管理员
**适用版本**：next/0.8 线（`@nelsonlongxiang/dsh-open-a2a-net` 0.8.x）、workbench-market 含 #474（PR #478）之后的版本、ygl-trees 0.122.x 起（0.126.0 起团队 kb 笔记按团队分 scope）
**范围**：两件事——(1) 团队会话经工作台市场的 MCP 使用工具；(2) 不在团队预设里、自己挂载 ygl-trees MCP 的宿主怎么配。

> 本页所有地址、令牌、目录都是占位符：`<market-url>`、`<admin-token>`、`<team-ygl-home>` 等按本机替换。不要把真实令牌写进任何会提交到仓库的文件。

---

## 1. 团队会话使用工作台市场的 MCP

### 1.1 市场这一侧的事实

- 市场的 MCP 入口是 `<market-url>/mcp`（Streamable HTTP）。网关开启时（生产缺省开），**每个调用都要带 `Authorization: Bearer <会话令牌>`**；不带或令牌无效，返回 **401**。
- 会话令牌由管理员在市场的控制面建；新会话的授权（grants）是空的，也就是默认拒绝，要再单独授权工具。
- 市场可以把上游 MCP 的工具并进自己的 `/mcp`，名字是 `<前缀>__<工具>`。#474 起，上游可以是 ygl-trees：市场自己在服务端启动 `ygl-trees mcp`，工作区由配置指定，并入 `read` / `write` / `verify` / `doctor` 四个工具（`read` 归读类，其余按写类）。
- 市场启动的 ygl-trees 子进程：不继承市场的口令和密钥；`HOME` 指向团队工作区；`YGL_VERIFY_ALLOW_CMD` 显式置空，所以 verify 的 command 型检查一律判 ERROR；同一前缀只有一个子进程，调用串行。

### 1.2 管理员：配置 ygl-trees 上游（只做一次）

1. 在市场所在的机器上选一个**团队专用**的工作区目录（绝对路径，必须已存在，不能是市场服务端自己的 `YGL_HOME`，即属主个人的工作区），先建库：

   ```bash
   YGL_HOME=<team-ygl-home> ygl-trees db init
   ```

2. 先读出现有的上游列表。`PUT /api/mcp/upstreams` 是**整体替换**，只传新的一项会把其它上游删掉：

   ```bash
   curl -s -H "X-Admin-Token: <admin-token>" <market-url>/api/mcp/upstreams
   ```

3. 把 ygl-trees 这一项加进列表，整体写回（`<现有上游…>` 原样保留）。ygl-trees 上游只接受 `prefix`、`kind`、`ygl_home`、`enabled`、`toolCallTimeoutMs`，写了 `url`、`headers`、`command`、`args`、`env` 会被 400 拒绝：

   ```bash
   curl -s -X PUT -H "X-Admin-Token: <admin-token>" -H 'Content-Type: application/json' \
     -d '{"upstreams":[<现有上游…>, {"prefix":"ygllc","kind":"ygl-trees","ygl_home":"<team-ygl-home>"}]}' \
     <market-url>/api/mcp/upstreams
   ```

   `prefix` 规范是 `[a-z][a-z0-9]{0,15}`；下文用 `ygllc` 举例。

> **2026-11-13 起的做法（属主定）：团队成员用席位令牌，不再用 1.3/1.4 的长期令牌。**
> - 在团队设置的 `mcp` 里加市场：`[{ "name": "market", "url": "<market-url>/mcp" }]`，需要主人身份。
> - 宿主按成员的席位，用节点私钥签名换 1 小时的令牌，只放在内存里，到期前重换；成员的工具叫 `team__market__<工具名>`。
> - 换不到令牌时调用直接报错，不会退回长期令牌。授权和审计记在市场的席位主体 `seat-<host>-<12 位>` 上，每个席位用新令牌重新申请工具。
> - 设计见 [superagent-team-mcp](../design/superagent-team-mcp.md) 的 2026-11-13 修订。
> - 下面 1.3/1.4 的长期会话令牌只适用于还没升级的宿主；团队全部切过来后，管理员吊销旧会话。

### 1.2a 个人助理：独立声明宿主市场工具

团队 `mcp` 只负责成员的 `team__<server>__<tool>` 连接，不会授权个人助理调用同名宿主 `mcp__<server>__<tool>`。主人需在团队设置的独立字段按助理会话声明认可的宿主市场服务器，例如 `"assistantMcpServers": { "<assistant-session-id>": ["market"] }`。这不会启动新的团队 MCP 连接，也不会继承成员服务器或 `extraTools.member`。宿主服务器仍需由管理员按该助理个人身份的市场配置安装，确认卡和市场侧授权规则不变。

未声明的会话/服务器默认拒绝，不能声明 `ygl`；空数组撤销该助理许可，字段设 `null` 清除整个映射，省略字段保持当前映射。名称只匹配明确声明的宿主服务器；`blockedTools` 仍可收窄。运行时调用守卫与工具目录同步都使用这一独立声明，更新或撤销后下一次同步刷新目录，不靠团队同名服务器推导许可。

### 1.3 管理员：给每个团队建会话令牌

每个团队建自己的市场会话，**不要用属主个人的令牌**。会话名是小写字母开头、小写字母/数字/连字符，≤64 字符：

```bash
curl -s -X POST -H "X-Admin-Token: <admin-token>" -H 'Content-Type: application/json' \
  -d '{"name":"team-<团队名>"}' <market-url>/api/mcp/sessions
```

应答里的 `token` **只出现这一次**（库里只存 sha256，没有取回接口），立刻交给团队所在宿主的管理员保管。丢了就吊销（`DELETE /api/mcp/sessions/<id>`）再建一个。

然后授权。`PUT …/grants` 也是**整体替换**，传完整的工具名数组：

```bash
curl -s -X PUT -H "X-Admin-Token: <admin-token>" -H 'Content-Type: application/json' \
  -d '{"grants":["ygllc__read","ygllc__write","ygllc__verify","ygllc__doctor"]}' \
  <market-url>/api/mcp/sessions/<id>/grants
```

- 只读的会话（例如只给总工用的令牌）只授 `ygllc__read`。
- 市场的其它工具（工作台、SOP、技能等）按需加进同一个数组。
- 会话自己可以调免授权的 `access_info` 查看已授权的工具和完整目录，缺工具时用 `access_request` 提申请，管理员在市场「MCP 网关」页批准。

### 1.4 宿主：在 DSH 里把市场加成 MCP 服务器

用 DSH 自带的 `@deepseek-ai/dsh-mcp-client`，传输选 `streamable-http`，令牌放在请求头里。令牌从环境变量读，不要明文写进配置文件：

```yaml
- id: mcp-market
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: market
    transport: streamable-http
    url: <market-url>/mcp
    headers:
      Authorization: !!js `Bearer ${process.env.MARKET_MCP_TOKEN}`
```

- 工具在会话里叫 `mcp__<serverName>__<市场工具名>`，例如 `mcp__market__ygllc__read`。
- `serverName` 取短名（只能是 `[A-Za-z0-9_-]`，≤32 字符），**不要取 `ygl`**：`mcp__ygl__*` 是团队预设直连 ygl-trees 用的名字，宿主按角色收窄这个前缀的工具（见 1.5）。
- `MARKET_MCP_TOKEN` 设在启动 DSH 服务的环境里（服务文件或宿主的环境配置），值是 1.3 发给这个团队的令牌。
- 自检：不带令牌请求 `<market-url>/mcp` 应得 401；带上团队令牌调 `access_info` 应列出 1.3 授的工具。

> 一台宿主上的预设是共用的。若这台宿主服务多个团队，它们共用同一个令牌，市场看到的是同一个会话身份；要按团队分开审计，就按团队分宿主，或分别挂载。

### 1.5 团队角色怎么看到这些工具

**成员和观察者默认放行**：宿主的角色守卫（`src/superagent/host/role-tools.ts`）对成员和观察者不再是白名单。挂上市场 MCP、配好令牌之后，`mcp__market__*` 对他们**直接可见、可调**，不需要再逐个填写工具名。

- 一律拦住的只有跨出团队的工具：开会话和子代理、改插件（`plugin_manager`）、在界面里等人回答（`ask_user_question`）、对外发 A2A 和入队退队、别的角色的团队工具、超出本角色的 `mcp__ygl__*`。
- 想再收紧：团队设置 →「成员和观察者禁用的工具」里一行一个工具名，比如只读成员不该发布时写上 `mcp__market__…publish`。这一块要在已登录的界面里保存。
- **总工仍按白名单**：它只用自己的那组工具。要让总工用市场的只读工具，在「总工额外放行的工具」里填，如 `mcp__market__ygllc__read`；总工调到名单外、可以放行的工具时，宿主会给属主提一张 P0 决策卡。
- 市场侧的授权仍然有效：宿主放行了，市场没授权的工具照样被拒。要让某个团队只读，就让它的令牌只授读工具。

### 1.6 单团队试接市场 ygl-trees

先由市场管理员为该团队配置独立的 `ygl_home` 与专用前缀，并确认上游仍提供兼容 `read`；成员要写时还须提供 `write`。两者用同一团队工作区，工作区不与其他团队或个人共用。市场侧给总工和观察者席位只授对应读工具，给获准写入的成员席位授相应写工具。席位令牌沿 1.2 的方式交换。实际目录归属由市场管理员核验。

在现有属主团队设置接口 `POST /__dsh_a2a/superagent` 的 `action: "settings"` 请求中，传对应 `teamId`，并把下列条目加入该队 `settings.mcp`。该列表整体替换，保留其他原有条目。一个团队可以配置一个试接条目：

~~~json
{
  "name": "market-ygl",
  "url": "https://market.example/mcp",
  "marketYgl": { "prefix": "ygllc", "scope": "bench:example-team" }
}
~~~

- `team__market-ygl__ygllc__read` 接受 `{ "domain": "kb", "action": "search", "query": "…" }`。总工还须在「总工额外放行的工具」中填实际注册的读工具名。已有工单绑定的成员及观察者用各自席位读取。
- `team__market-ygl__ygllc__write` 接受 `{ "domain": "kb", "action": "add", "name": "…", "body": "…" }`，只供有工单绑定且获市场授权的成员调用。宿主注入已保存的 scope。兼容 KB 工具在团队工作区按 scope 操作，因此调用方无需提供 project 或 scope。
- 市场只暴露聚合 `trees` 时，团队 MCP 状态会显示缺兼容读工具。现有团队默认直连照常使用；本节配置只增加试接入口。回退时从该队 MCP 列表移除试接条目。验证生产工作区和切换预设由原维护流程办理。

### 1.7 整台宿主切到市场：团队预设的 `ygl` 改走 Streamable HTTP（可选）

1.6 是**按团队**加一个试接入口。另一种做法是把**这台宿主上团队预设自带的 `ygl` 服务器整体**改成连市场：会话不再在本机启动 `ygl-trees mcp`，而是连市场的 `/mcp`，由市场在自己那侧启动 ygl-trees（1.2 配置的上游）。预设把选定上游的工具名映射到 `mcp__ygl__*`。例如市场列出 `ygllc__read` 时，会话注册 `mcp__ygl__read`，调用时仍向市场发送 `ygllc__read`。宿主继续按原工具名应用角色权限。

两种模式由启动 DSH 服务的**环境变量**决定，改完重启 DSH 服务生效：

| 模式 | 配置 | 什么时候用 |
|---|---|---|
| **本地（默认）** | 不设 `SUPERAGENT_YGL_MCP_URL`，或留空 | 宿主自己能跑 `ygl-trees`、要读写本机的团队工作区。每个团队预设在有会话载入时，在本机启动一个 `ygl-trees mcp`（stdio），同一预设的会话共用，最后一个会话卸载后停掉。 |
| **经市场** | `SUPERAGENT_YGL_MCP_URL=<market-url>/mcp` | 想让市场的身份、授权和审计管到 ygl 的调用；或宿主上装不了 ygl-trees。ygl 的工作区在市场那侧（1.2 的 `ygl_home`）。 |

经市场时可选配置上游前缀和访问令牌。

- `SUPERAGENT_YGL_MCP_PREFIX` 默认为 `ygllc`（见 1.2）。如果市场给 ygl-trees 上游用了其他 `prefix`，这里填相同的值。预设只映射该前缀下的 `trees`、`read`、`write`、`verify` 和 `doctor`。

- `SUPERAGENT_YGL_MCP_TOKEN=<令牌>`：有则随每个请求发 `Authorization: Bearer <令牌>`；不设则不带 Authorization。令牌放在启动 DSH 服务的环境里（服务文件或宿主的环境配置），**不要写进任何会提交的文件**。团队成员优先用席位令牌（见 1.2 的 2026-11-13 做法：在团队设置的 `mcp` 里加市场，宿主按席位签名换短期令牌）；这里的长期令牌只给没有席位的会话、或还没切到席位令牌的宿主。

几点要知道：

- 地址只接受完整的 `http://` 或 `https://` 地址，不能带空格、用户名密码、查询串或片段。写错了**宿主启动时直接报错**。启动错误只列出 `SUPERAGENT_YGL_MCP_URL` 和校验原因。
- 两边的工具面可以不一样：市场默认只暴露 `read`（管理员可加 `trees`），本机直连是完整的 read/write/verify/doctor。经市场时成员要写，须管理员在市场那侧放开对应工具并授权。
- 同一时刻只有一种模式在用：设了地址，预设里的两行本地启动（`mcp-ygl` / `mcp-ygl-win`）就不再加载。
- **回退**：把 `SUPERAGENT_YGL_MCP_URL` 去掉或留空，重启 DSH 服务，即回到本地模式；本机的工作区原样还在。

自检：不带令牌请求 `<market-url>/mcp` 应得 401；读取宿主只读状态 `GET /__dsh_a2a/state` 中的 `superagentYgl` 字段，可直接回读宿主当前模式（`hostPreset.mode` 为 `"market"` 或 `"local"`、`urlConfigured` / `urlStatus`、`upstreamPrefix`、`tokenConfigured`、以及进程内已挂载的 `activeMarketMounts`，绝不输出令牌明文、原始 URL 或上游错误原文）以及每支团队总工的运行态预设与工具面（`teams[].router.loaded` / `preset` / `effectiveYglMode` / `registeredYglTools` / `allowedYglTools` / `grantedMarketYglTools` 与 1.6 团队试接状态 `teamMarketYglPilot`，失败时仅报固定枚举 `problemCode`）；再在会话里调一次 `mcp__ygl__*` 的读工具（例如 `mcp__ygl__trees` 的 `kb` / `search`），应答应来自市场那侧的团队工作区——市场的 401/403 会原样报成工具错误，不会退回本机数据。

---

## 2. 在团队预设之外挂载 ygl-trees MCP

团队预设（`cordis.patch.yml` 里的 `superagent-router` / `superagent-member` / `superagent-observer`）已经自带 `ygl` 这个 MCP 服务器。下面针对**不用这些预设**、自己挂 `ygl-trees mcp` 的宿主，例如跑 `web` 配置并带自有 overlay 的宿主。

### 2.1 每个进程要有自己的 `YGL_SESSION`

ygl-trees 的「当前项目」按 `YGL_SESSION` 分桶记录。DSH 启动 MCP 子进程时会清掉 `DSH_*` 变量，若不另设 `YGL_SESSION`，**所有进程共用默认桶**：一个代理 `project use` 切了项目，并行的其它代理也跟着被切走，写进错误的项目。

所以不要直接把命令写成 `ygl-trees mcp`，用团队预设同样的包装，让每个进程有自己的会话名：

```yaml
# macOS / Linux
- id: mcp-ygl
  name: '@deepseek-ai/dsh-mcp-client'
  disabled: !!js process.platform === 'win32'
  config:
    serverName: ygl
    transport: stdio
    command: sh
    args: ['-c', 'YGL_SESSION="superagent-$$" exec ygl-trees mcp']
    env:
      YGL_HOME: <team-ygl-home>
# Windows
- id: mcp-ygl-win
  name: '@deepseek-ai/dsh-mcp-client'
  disabled: !!js process.platform !== 'win32'
  config:
    serverName: ygl
    transport: stdio
    # 直接用运行 DSH 的 node 跑 ygl-trees 的入口脚本（#900）：中间不经过 cmd 和 .cmd 垫片，不会弹控制台窗口
    command: !!js process.execPath
    args: ['<npm 全局目录>\\node_modules\\ygl-trees\\dist\\bundle\\bin.cjs', 'mcp']
    env:
      YGL_HOME: <team-ygl-home>
      YGL_SESSION: !!js '`superagent-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`'
      ELECTRON_RUN_AS_NODE: '1'
```

`$$` 是 shell 的进程号，`exec` 之后就是 ygl-trees 自己的进程号。Windows 上每次加载配置时用时间加随机数生成会话名。前缀 `superagent-` 只是惯例，可换成本宿主自己的名字，关键是每个进程不同。

Windows 不要用 `cmd /c … ygl-trees mcp`：`windowsHide` 只隐藏直接启动的那一层，`cmd` 下面经 `.cmd` 垫片启动的 node.exe 会为每个会话弹出一个控制台窗口（#900）。入口脚本的位置取 `ygl-trees` 包 `package.json` 的 `bin` 字段，npm 全局目录可以用 `npm prefix -g` 查。

团队预设在 Windows 上会在这一行配置加载时自己找入口脚本，找到就直接用 node 启动。不由宿主在启动时预先设置，是因为团队会话在宿主插件启动之前就已唤醒。查找顺序：

1. 环境变量 `SUPERAGENT_YGL_BIN`
2. PATH 上 `ygl-trees.cmd` 所在目录
3. 运行 DSH 的 node 所在目录
4. `%APPDATA%\npm`

- 自动找不到时，可以手动把 `SUPERAGENT_YGL_BIN` 设成入口脚本的绝对路径。
- 都没有时退回 `cmd` 包装，功能照常，只是会弹窗。

`ELECTRON_RUN_AS_NODE=1` 让桌面版 DSH 的 `process.execPath` 也按 node 运行脚本；普通 node 会忽略它。

### 2.2 `YGL_HOME`：团队用自己的工作区

- 团队的工作区和属主个人的工作区分开。团队预设的取值是：环境变量 `SUPERAGENT_YGL_HOME`，没设则 `<用户主目录>/.ygl-trees-superagent`。自己挂载时，在 `env` 里显式写 `YGL_HOME`，和团队预设指向同一处即可共享团队记忆。
- 工作区第一次使用前要建库：`YGL_HOME=<team-ygl-home> ygl-trees db init`。用团队预设时宿主会在启动时自动做这一步；自己挂载、不用预设的宿主要手动做一次。
- `ygl-trees` 要在 DSH 服务的 `PATH` 上；找不到命令时 MCP 服务器起不来，会话里就没有 `mcp__ygl__*` 工具。

### 2.3 先 `project use`，再 `agent brief`

> ygl-trees 0.123.0 起已修复（#260）：`agent brief` 认显式传入的 `project`，用团队预设的宿主会读出版本，派单卡里不再有这一步。下面只对 0.122.x 及更早的版本适用。

工作区里有不止一个项目时，0.122.x 的 MCP `read` 在 `agent brief` 上**不认显式传入的 `project`**（ygl-trees#260，0.122.0 可复现）：没有选中项目时报 `ambiguous project`，已经选中别的项目时**静默返回那个项目的结果**。在修复它的 ygl-trees 版本发布前，按这个顺序调用：

1. `write {"domain":"project","action":"use","name":"<项目名>"}`——应答里 `scope` 为 `session`、`session` 是本进程的会话名，说明只改了自己的选择；
2. 再 `read {"domain":"agent","action":"brief"}`。

这一步只有在 2.1 的包装生效时才安全：共用默认桶时，`project use` 会把其它进程的选择一起改掉。

---

## 3. 检查清单

| 项 | 判据 |
|---|---|
| 市场拒绝匿名 | 不带令牌请求 `<market-url>/mcp` → 401 |
| 团队令牌授权 | 带团队令牌调 `access_info`，`granted` 含 1.3 授的工具 |
| 上游在位 | `access_info` 目录里有 `ygllc__read` 等四个工具 |
| 宿主放行 | 成员和观察者默认可用；总工需在「总工额外放行的工具」里列出；没有被「禁用的工具」拦掉 |
| 进程隔离 | 两个会话分别 `project use` 不同项目，各自 `agent brief` 返回自己的项目 |
| 宿主预设回读 | `GET /__dsh_a2a/state` 的 `superagentYgl` 显示 `hostPreset.mode === "market"`、`teams[].router.preset === "superagent-router"`、`effectiveYglMode === "market"`、`allowedYglTools` 仅含只读工具且响应无令牌泄露 |
| 工作区分开 | 团队工作区 ≠ 属主个人工作区；团队工作区里有 `ygl-trees.db` |
