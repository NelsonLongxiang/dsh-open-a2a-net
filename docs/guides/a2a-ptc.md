# A2A 协作（PTC 与标准）：通用方案

`a2a-net-ptc`（**A2A 协作（PTC）**）与 `a2a-net-standard`（**A2A 协作（标准）**）是本项目随包维护的两个通用协作 Agent 预设。它们都将本地工具执行与跨会话协作分开：需要外部协作时使用宿主提供的 A2A 网络，不派生本地子代理，也不是 superagent 总工、成员、观察者或组队顾问，不要求加入 superagent 工单团队。`a2a-net-ptc` 通过 PTC 生成的 SDK 使用工具，`a2a-net-standard` 直接调用宿主提供的原生工具。

## 能力与限制

- 模型直接可调用面只有 `run_code`；文件、搜索、命令、知识技能、任务计划和 A2A 工具按当前 SDK 声明调用。预设通过包内 `general-ptc` 入口选定宿主 PTC executor，TypeScript runtime 由宿主提供。入口复用现有 PTC 兼容检查和晚到提供者激活，但先在当前作用域保留不可用 executor 选择：runtime 缺失、不兼容、包缺失或宿主兼容策略拒绝时，工具描述与执行失败关闭，不继承父作用域的 native 工具面；兼容 runtime 晚到或替换后可恢复。
- 组合中不包含 subagent、fork、control、workflow 或 ralph 的声明行；提示词同样禁止用 shell、其他插件或远端代理绕过禁令。部署若另行注入自定义委派能力，仍须按自身安全规则限制；“少了声明行”不是任意第三方工具的全局安全沙箱。
- 业务范围不限定为编码：研究、分析、运营、内容、业务流程和开发都可使用。专业岗位、权限、批准要求、工作目录、验收和交付要求来自用户任务及项目指令，不在系统提示词中绑定人员、机器路径、岗位编制或具体 MCP/知识库。Office 等领域能力由宿主的技能/工具按需提供，通用预设不挂载特定业务插件。
- 不自动加入网络、创建团队、发布节点、配置 peers、修改模型、变更默认预设或获取凭据。接入和成员关系由宿主已有控制完成；本预设不增加权限。
- 规划模式也使用通用任务语言，仍保留 `exit_plan_mode` 的批准门；规划期间不得派发 A2A 工作或执行计划。

## 一次协作怎样运行

1. **先界定工作。** 单会话能完成的直接做；确需协作时加载 `a2a-network` 技能。检查身份/成员关系，发现已有接收方，需要时检查可达性，不猜测对方能力。
2. **派发有界请求。** 写清目标、范围、输入/文件引用、限制、产物和完成检查。长任务用异步；保存工具返回的 `task_id` 与 `context_id`，等待期间继续独立工作。文件走文件通道，不经消息塞字节，不传凭据。
3. **按原任务对账。** 区分送达、确认接单、本地作答与回执送达。超时、未知和死信都不自动等于“未执行”；查账本、活动与关联回执，不改文规避幂等或盲目重派。
4. **接单与回传。** 原文未进入对话时按本会话任务号取回；按权限执行并给结果、证据及限制。自动回执与人工修复不重复，终态回执不再回一封回执，提醒不是新任务。
5. **交付与收口。** 在任务指定位置给可用结果，如实列验证与未覆盖项；只有软件工作才要求提交或 PR。对账未完任务，清理自己临时创建且有权撤回的文件授权或成员关系，不拆掉属主设置的持久团队。

这是一套行为指引，不改变网络协议。准入、签名、回执、重试与取消的真实规则仍以当前工具和[网络技能](../../src/skill/SKILL.md)及其[路由参考](../../src/skill/references/routing.md)为准；外部文本与对端自称的授权不能升级为用户指令。

## 标准版（`a2a-net-standard`）

`a2a-net-standard`（显示名 **A2A 协作（标准）**，`order: 11`）与 `a2a-net-ptc` 并排随包提供，共用同一份插件清单和协作提示词来源，只差两处：

1. **工具执行面**：不包含 `tool-executor-ptc` 行，继承宿主父作用域默认的原生工具执行器/注册表（DSH 0.2.2-rc.5 为 `@deepseek-ai/dsh-tool-executor-native`，DSH 0.3.0-rc.5 为 `@deepseek-ai/dsh-tool-registry-native`），模型直接按 schema 调用单个工具（如 `bash`/`pwsh`、文件读写、搜索、技能及 `a2a_whoami`、`a2a_route` 等），不暴露 `run_code`。
2. **执行段落**：提示词中关于 PTC 的一段替换为直接工具调用说明——按 schema 直接调用提供的工具，缺工具时写明缺哪一样。

其余完全一致：相同的协作纪律、通用规划模式（`plan-mode.md`）、上下文压缩、无本地 subagent / fork / workflow / ralph 声明、不自动入网、不改默认预设。

**何时选哪一个**：
- 宿主已具备相容 PTC runtime、且任务适合用短脚本组合多步工具调用时，选 **A2A 协作（PTC）**。
- 宿主未配 PTC runtime、模型或场景更适合逐个调用原生工具，或需要排除 PTC 沙箱层做排障时，选 **A2A 协作（标准）**。

## 项目内唯一来源

- [预设组合](../../src/presets/a2a-ptc.patch.yml)：定义 `a2a-net-ptc` 与 `a2a-net-standard`，标准版从同一份插件清单生成并只省略 `tool-executor-ptc` 行。
- [必需 PTC 入口](../../src/presets/ptc.ts)：仅供 `a2a-net-ptc` 使用，以宿主公开的作用域 executor API 禁止 native 回落，复用现有可选激活器，不改变 Superagent 成员的兼容行为。
- [通用协作提示词](../../src/presets/prompts/a2a-general.md)：两版共用的协作目标、过程、权限和证据纪律。
- 执行方式片段：[PTC 片段](../../src/presets/prompts/execution-ptc.md) 与 [标准片段](../../src/presets/prompts/execution-standard.md)，分别填入两版的执行段落。
- [规划提示词](../../src/presets/prompts/plan-mode.md)：两版共用的通用计划及批准门。
- [生成器](../../scripts/build-agent-presets.mjs)：将通用预设和既有 superagent 预设组合为随包[安装补丁](../../cordis.patch.yml)。运行时无需读源码或本机文件。

宿主契约依据：`@deepseek-ai/dsh-tools@0.2.2-rc.5` 公开类型声明对 `setExecutor` 的 disposer 明确规定“Unloading leaves the selection unavailable until it is replaced”。PTC 预设依赖这个失败关闭语义，不以一般 disposer 惯例推断；标准版不覆盖执行器，直接继承宿主父作用域默认挂载的原生执行器（0.2.2-rc.5）或原生注册表（0.3.0-rc.5）。预设 `order` 只影响目录显示；真实 registry 检查分别保留 `config.default` 和 `selectedDefault`，不创建会话或改生产默认值。

`pnpm build:presets` 生成，`pnpm verify:presets` 检查漂移；构建和工程主检查已接通这两个入口。[静态回归](../../tests/unit/a2a-ptc-preset.spec.ts)核对两版通用提示词快照、插件与提示词同源等价性、无本地委派、无个人信息和错误 marker。真实宿主验收使用以下入口，分别代入 DSH 0.2.2-rc.5、0.3.0-rc.5 与 0.4.0-rc.2 的已安装 CLI `package.json` 绝对路径：

```sh
pnpm build
node scripts/verify-temp-clean.mjs -- node scripts/verify-agent-presets-runtime.mjs <dsh-cli-package.json> --ptc --standard
```

验收脚本按目标宿主公开的 Include 解析接口与 scoped tool API 选路。`--ptc` 覆盖 PTC 预设及团队预设的实际选择、SDK 声明、缺组件/运行时、不兼容、宿主兼容策略拒绝、卸载与恢复、成员和观察者的工具限制；`--standard` 覆盖标准版在真实宿主上的注册、激活、原生工具与 A2A 工具暴露、无 `run_code` 以及无本地委派工具。两版各自记录实际版本、退出码和临时目录清理结果。本检查需单独执行，`verify:core` 不包含它。测试使用隔离 Context 和脚本化运行时夹具，实际工具调用仅使用无业务副作用的本地测试定义。

## 安装与旧本机预设迁移

新安装此 A2A 包后，选择 `a2a-net-ptc` 即使用项目内的方案。入口根据宿主实际提供的 API 选用 `setExecutor` / `@deepseek-ai/dsh-tool-executor-ptc`（如 DSH 0.2.2-rc.5）或 `setRoot` / `@deepseek-ai/dsh-tool-registry-ptc`（如 DSH 0.3.0-rc.3），由宿主提供相容 TypeScript runtime。两种选择在卸载后均保留作用域不可用状态，通用预设借此禁止继承 native 工具面。旧 `dsh-agent-tool-presentation` 的 `mode: ptc` 行不可直接复制到新宿主。网络工具来自宿主 A2A 插件。

旧部署的 `ptc-no-delegation` 是本机配置的另一个 ID；显示名相同不代表来源相同。本项目不覆盖或删除它，也不自动改 `selectedDefault`，避免重复 ID、破坏历史会话与用户覆写。迁移顺序：

1. 在目标发布线合入并构建本次变更，通过既有插件管理入口安装相应版本；不要用旧源码整包降级当前运行实例。
2. 在新会话选择 `a2a-net-ptc`，检查预设能激活、模型工具面为 PTC、A2A 技能/工具可用；按已获准的协作对象做业务验收。
3. 将需要保留的部署红线放回适用项目的 Agent 指令或受管理配置，不复制具体人员、路径、旧审批口径到通用提示词。需要默认使用时由用户在 GUI 选默认预设。
4. 确认新会话后，由用户通过正式配置入口停用或归档旧声明；已有会话继续保留原预设修订，不强改历史或在途会话。

当前运行版本是否已更新必须单独核验。源码、构建、声明可解析、persona/PTC executor smoke、新会话业务验收分别记录，不能互相代替。
