# 共享盘第 2 步 · 签名成员

[第 1 步](shared-disk.md)的五个动作现在可以由同一台 Windows 上的不同客户端调用。[总单 #1789](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/1789) 的这一阶段用两个本机 CLI 身份、真实客户端程序和本地模拟模型验证。[第 3 步](shared-disk-terminal.md)单独验证共享终端。跨机同步和每轮自动保存尚未验收。只有明确的 `write`、`save` 会发布版本。

团队主版另见[收录和回退](shared-disk-main.md)。`disk open` 省略来源时从主版打开。要续写上次的个人稿，传入版本化的工作目录地址 `from` 和个人当前版本 `ifVersion`。主版只收已保存并明确提交的提议。

## 单机试用

请用单独的测试宿主和合成文件。节点、WinFsp 和成员运行在同一 Windows 用户下。能操作这个系统账户的进程可能直接打开其他盘符或读库。签名和名单保护的是下面的请求入口。

1. 用支持 Windows 原生 WinFsp 的 [LayerFS](https://github.com/NelsonLongxiang/layerfs/tree/e2723ae38fb263a30496bb96c65899a23e384b4c)，把同一构建的 `layerfs.exe`、`layerfs-service.exe` 放在同一个受信任目录中。不要用可由团队编辑的路径。
2. 选一个新的私有 NTFS 父目录。示例中 `D:\PrivateTrial` 已存在，只有本用户和 SYSTEM 有权访问。`team-a` 还不存在。不要共用团队目录，不要放在共享盘里。
3. 在宿主 home 的 `a2a/shared-disks.json` 中填入实际路径和完整画布队名。确认后才把 `on` 改为 `true`。首次启用时启动测试宿主。缺少配置、读取失败、默认设置和非 Windows 平台都不注册入口。已启用的节点会在处理请求时重新检查配置。关闭开关前先停下编辑，保存并关闭文件夹。

```json
{
  "on": false,
  "executable": "D:\\TrustedBuild\\layerfs.exe",
  "teams": {
    "dsh/canvas/trial": { "directory": "D:\\PrivateTrial\\team-a", "quotaMiB": 256 }
  }
}
```

4. 每位成员单独设置 `A2A_CLI_HOME`，使用节点的本机回环 `A2A_HOME`，有控制密钥的宿主通过环境提供 `A2A_KEY`。各自用 `init` 和 `publish` 登记。由队伍管理员把完整 handle 加入该画布队。两个人不要共用身份文件。保留在队中且仍持有原公钥的离线成员，其已存版本可供队友读取。本人发请求时须有有效寄存。
5. 按 [CLI 说明](../../src/skill/references/cli.md#shared-disk) 操作。MCP 启动 `node /absolute/path/to/cli/a2a.mjs disk mcp`，给该进程传入同一成员的环境。参数不能指定作者、密钥、可执行文件、库或磁盘路径。只把返回的 `a2a://` 地址放进消息。`open` 返回的盘符路径仅供同机编辑。

## 运行带原生依赖的 Node 项目

双机接力先选只含源码、没有原生模块的工程。Windows 上从共享盘加载 `.node` 时，即使进程已经退出，盘也可能仍报 `Busy`。请把与当前 Node 和 Windows 架构匹配的依赖放在各自机器上可信的私有 NTFS 目录里。共享盘里只放源码、测试数据和项目配置。每台机器各自准备依赖，不传输本地路径。

例如，已在盘外的 `D:\PrivateTrial\deps\node_modules` 备好本项目所需包时，在工作目录打开 PowerShell，仅在当前进程运行脚本期间设置模块搜索路径。下例中的 `test` 和 `native` 是示例项目已有的两个脚本。

```powershell
$previousNodePath = $env:NODE_PATH
try {
    $env:NODE_PATH = 'D:\PrivateTrial\deps\node_modules'
    pnpm.cmd run test
    if ($LASTEXITCODE -ne 0) { throw 'test failed' }
    pnpm.cmd run native
    if ($LASTEXITCODE -ne 0) { throw 'native failed' }
} finally {
    $env:NODE_PATH = $previousNodePath
}
```

这条路径只验证了 CommonJS 的 `require('koffi')`。示例在 Node 24.24.0、pnpm 11.28.5、Koffi 3.1.1 下运行，根目录和子目录均能从盘外加载。项目内已有同名依赖时，不能假定它会用盘外版本。可用 `require.resolve('koffi')` 核对实际来源。原生 ESM 的包查找、在盘内安装依赖和依赖 `realpathSync.native` 的工具未由这次验证覆盖。

脚本执行、原生模块加载、工作区登记仍可查询、工作区已关闭是四个独立结果。已确认保存的交班仍然成立。关闭报忙时请保留工作区，页面显示“已保存，盘还没收掉”。不要反复发关闭请求或强制卸载。

## 请求与回执

`quotaMiB` 是主人给本机这支队伍设的软限额。默认在 192 MiB 提醒、224 MiB 暂停新开和导入、256 MiB 拒绝新增。遇到 `quota` 保留原工作区和请求号，请主人核对[本机容量、明细及释放条件](shared-disk-capacity.md)。不要靠换请求号重新提交。

`POST /a2a/disk` 只接受本机签名 CLI 的 JSON 正文。CLI、MCP 共用序列化逻辑。仅在 `write` 新建一件工作时，`ifVersion` 使用 JSON 空值 `null`，也接受精确的小写字符串 `"null"`。客户端在签名前将这个字符串转为空值，原始的签名协议仍只接受空值或完整版本号。在已有工作中新增文件同样要给出该工作的当前版本。省略该参数、空字符串和其他拼写均不能表示新建。宿主正文在动作参数上增加 `act` 和本次 `requestId`，上限 256 KiB。需要大文件时用 `open` 交给本机编辑器。节点核验主机密钥、原始正文的 v3 签名、寄存卡、完整 handle、席位公钥和当前画布队名单。代理、转发和只给控制密钥都不能代签。盘的五个动作都不属于属主委托权限。

签名缺失、冒名、正文被改、离队、指定别人的草稿、向别人那一支写，以及合法但不存在的地址，均答 HTTP 404 和相同的 `not-found`。成员正常收到的成功回执含 `ok`、`act`、`team`、`caller` 和 `requestId`。保存、写入会带完整版本与地址。拒绝时看 `code` 和 `next`，遇到 `dirty`、`blocked` 时检查返回的相对路径。返回 `conflict` 时保留自己的编辑，先读对方最新版本。

节点用团队、成员和 UUID 在本机独占本次请求。修改操作只执行一次。留存的是参数指纹和结果，不保存签名、私钥或写入正文。再次收到相同请求时按现行成员资格核验，只能读取既有结果。重复打开还要检查原工作区和盘符，不能把已关闭的路径交给新调用方。修改参数复用编号会报 `duplicate`，占位后未收到完整结果则报 `unresolved`。客户端断线没有回执时保留请求编号，按下文核对，切勿换编号再发。节点首次接受变更前按已有尝试号查询待定 Commit。一个团队目录只能有一个负责该盘的宿主实例。

## 核对写入结果

`write` 或 `save` 遇到 `unresolved` 或者丢了答复，保留原请求号、尝试号（如有）和草稿。由原成员在原宿主用原签名身份发一次新的只读查询。CLI、MCP、签名请求都用 `look`，传入原请求的 UUID 作为 `check`，不带 `at` 和 `find`。查询的 `requestId` 是这次读取自己的编号。

```text
a2a-net disk look --data '{"team":"dsh/canvas/trial","check":"原写入请求的 UUID"}'
```

- 成功结果带 `kind: receipt`、`check`、完整的 `at` 和 `version`。用这个地址核对内容。即使有人又存了新版，查回来的也是原来那次的版本。
- `unresolved` 且 `pending: true` 表示主机还留有对应的待处理记录。向主人报告原请求号和尝试号。新宿主在首次变更前按已有规则核对底层结果。查询本身不恢复、不挂盘、不重发，也不会把一条待处理记录删掉。
- `conflict` 时保留自己的草稿。若返回 `kept`，另存的那一版可按地址读回。原序号被占、只在主机留底时没有可读地址，不能把胜者当成自己的结果。
- 没有文件、看不到回执或没有待处理标志，都不能证明没提交。不同身份、换了密钥或宿主、旧版缺少身份凭据的记录，只读查询不会披露原结果。

写入前先记录成员、工作、版本序号和尝试号的对应关系。提交后暂存盘若无法卸载，主机保留待处理记录，在该成员的这份工作结算前拒绝换号再次写入。成员和工作相同就拦，改文件名也不绕过。其他成员和其他工作仍可用。相同请求、相同参数仍按原签名核验，只有该次尝试确实进入自己的版本序号，才能把原先未定的结果补成已发布。

## 独立复验

普通 Windows 11 测试用户，Node 24，WinFsp 2.2，单独的应用配置和私有 NTFS 测试根。先按仓库约定装依赖并跑 `pnpm build`。以下脚本不部署到在用宿主。

```powershell
node scripts/verify-disk-members.mjs D:\TrustedBuild\layerfs.exe D:\PrivateTrial
node scripts/verify-disk-clients.mjs D:\TrustedBuild\layerfs.exe D:\PrivateTrial D:\Clients\claude.exe D:\Clients\codex.js
```

第一个脚本在回环上加载插件，签发临时身份，核对并发重复写入、加载前后回执、未保存草稿、读写权限、移出队与关闭配置。重载的是测试宿主插件，保留挂载服务。杀掉服务及保存中断的验收见[第 1 步](shared-disk.md#复验)。

第二个脚本使用本机已安装的 Claude Code 可执行文件与 Codex CLI 的 Node 入口。模拟模型只在回环上依次发出五个工具调用，根据实际回执选择下个参数。脚本模拟本机编辑器，修改两个客户端各自拿到的真实文件夹。两方交叉读回。无需外部模型、个人账户或改动已安装客户端的配置。

`look` 只读，`open` 新建草稿，`write` 和 `save` 影响可见版本，`close` 释放盘符。Claude Code 测试仅允许指定的五个工具。Codex 的临时配置保留只读沙箱。实测在无人确认时，默认允许读，但拒绝写。测试操作者仅为新建的测试 MCP 服务指定 `write`、`save` 和 `close` 的[逐工具授权](https://developers.openai.com/codex/config-reference/)。不要把试验授权写进日常设置。测试脚本、宿主输出和合成数据留在测试目录，运行结束后核对盘符恢复。
