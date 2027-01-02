# 共享盘第 1 步 · Windows 单机

[总单 #1789](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/1789) 的第一步用同一台机器上的两个模拟成员验收。每队由一个节点管理一个团队目录。节点调用 [TeamDisk](../../src/disk/team.ts)，只有它持有团队名单、LayerFS 安装位置和库目录。开发者可以在隔离目录运行下面的验收。安装插件不会启用盘。[第 2 步的签名身份、CLI、MCP 与宿主入口](shared-disk-members.md)在同一台 Windows 机器上复用本步的五个动作。

## 一个文件，两个作者

启用签名宿主时，参见[团队盘的容量与保留](shared-disk-capacity.md)。下文的直接模块试验不经过宿主准入。

假设节点把 Alice 和 Bob 绑定到 `trial`。Alice 调用 `write({ at: 'demo/note', text: 'A', ifVersion: null })` 新建自己的第一版，收到地址 `a2a://trial/alice/demo/note@<版本>`。版本是主机上 LayerFS 返回的完整标识。

Bob 从 Alice 的工作目录地址 `a2a://trial/alice/demo@<版本>` 调用 `open({ piece: 'demo', from })`。他改的是自己目录里的 `note`。Alice 仍可同时改她的那份。各自 `save({ work })` 后，两人都能看见对方保存的版本。未经保存的编辑不会出现在对方的 `look` 里。

| 成员操作 | 约定 |
|---|---|
| `look({ at?, find? })` | 不带地址列出在册成员各件工作的最新保存。给出地址后列目录或返回文件字节。`find` 在文本中按字面量找，返回路径、行号和行内容。 |
| `write({ at, text, ifVersion, message? })` | 修改本人一处并立即保存。`null` 仅用于新建一件工作，已有工作必须提供读到的版本。过期返回 `conflict` 和当前版本。地址也带版本时必须相符。 |
| `open({ piece, from?, ifVersion? })` | 返回 `work`、实际文件夹 `path`、本人的 `version` 和来源 `openedFrom`。第一次可以从同队成员已保存的工作开始。恢复本人旧版时还须给出当前版本。 |
| `save({ work, message? })` | 将变化保存为本人的版本。已保存且内容不变时沿用原版本。旧版恢复同样要显式保存，另存一版，原历史仍可按地址读。 |
| `close({ work })` | 从已保存版本重新挂只读盘比对文件内容和目录。未保存会报 `dirty` 并列路径，禁止的文件报 `blocked`。文件夹丢失、状态不明或检查失败时拒绝关闭。停止外部编辑后再关闭。 |

`piece` 是路径的第一段，1 至 20 个小写字母、数字或内部连字符。成员和团队标识各自整体按 URI 分段转义，例如 `@` 写成 `%40`，姓名不拼入磁盘路径或分支名。地址不能指定任意盘符、流、设备名或父目录。`work` 只用于继续本人的编辑，不能当作版本号。

## 保存和中断

- 盘内固定目录为 `files`。本次 WinFsp 下，空盘根目录的属性存在，Node 的 `readdir` 却可能报 `ENOENT`。普通空子目录能返回空列表。显式建子目录保留了真缺失和空目录的区别。
- [适配器](../../src/disk/layerfs.ts)只调用指定的 `layerfs.exe`，要求相邻同版 `layerfs-service.exe`。每队一套私有 Home 和 SQLite Store。先从 `main` 派生分支，`workspace mount --host` 使用回执中的盘符和工作区 ID。编辑加 `--writable`。签名宿主为成员工作区分配普通盘符，暂存和内部读回另加 `--volume-only`，不占盘符。同一进程同一 Home 的 CLI 命令串行，多个文件夹可同时编辑。单条命令启动后限时 60 秒，到时终止该 CLI 进程并释放排队位置。中断不能证明底层操作已取消。
- 大目录保存时，如果 `workspace commit` 超时，当前节点只用原分支和原尝试号查一次 `commit get`。查询也有独立的 60 秒时限。查到新提交且分支、起点等都吻合，才继续正常卸载暂存盘和发布。没有查到、查询本身超时或提交内容未变却丢失首答时，仍可能得到 `unresolved`。没有第二次提交，其他命令超时也不重发。
- 遇到 `unresolved` 请保留工作稿、团队目录和尝试号，先停下对该份工作的写入，不要连续点保存。若未确认，停止受理新请求，等旧写入者停止，在节点重新启动时先调用 `recover()`，核对恢复结果和版本，再继续编辑。查不到仍须保留原记录。
- 每次打开都有独立的 `work-…` 分支。保存时另从已确认的起点派生 `v-…` 分支。[文件检查](../../src/disk/files.ts)遍历当前视图，按路径、类型和 SHA-256 比较，复制变化的普通文件，处理删除和空目录。复制完成后，重新扫描暂存区，再读一次来源。暂存结果必须和前后两次来源扫描都相符，盘根也不能多出 `files` 之外的项目。发现差异会在 Commit 前报 `dirty`，列出相对路径，保留原稿和上一版。已经看到的文件或目录若在打开前被移走或换了类型，也按这个规则报告，根目录用 `.` 表示。WinFsp 读取目录可能返回 `EINVAL`。这时只核对一次条目类型，文件依然存在且类型没变就保留原错误，不重读内容。来源因此多读一遍，代价随目录和内容增长。两次扫描无法保证原子快照，最后一次检查之后仍可能有写入。请先停写，再保存或关闭。
- [版本记录](../../src/disk/history.ts)按成员和工作名分组。调用 Commit 前先在私有 NTFS 目录写入 `pending`，包含此次尝试号和工作区 ID。收到确认的提交后才发布完整记录。通过 NTFS 硬链接独占下一个序号。同一位置最多一个人成功，已提交但争用失败的候选留在 `conflicts` 和原私有分支，成员看不到它。过期编辑仍留在原文件夹，先把需要的内容另存，再处理冲突。
- 节点重启后，在上一个写入者已停止且尚未受理新请求时调用 `recover()`。先处理较小的版本序号。同一成员、同一件工作争同一序号时，后来的尝试会记录它看到的待确认顺序，恢复时优先核实后一次。已经发布的版本不会被替换。没有顺序字段的旧记录排在新记录之后。互不可见的并发尝试和同为旧格式的记录之间没有先后保证。损坏的记录仍会导致恢复报错。只按原分支和尝试号查询 `commit get`，从初始层开始用 `base`，从提交开始用 `parent` 核对。匹配到仍在的暂存挂载才正常卸载。已发布的同一尝试可再次核对，未确认返回 `unresolved` 并保留记录。不会重发 Commit，也不会仅凭盘符卸载。
- 服务退出后，失效编辑报告 `unavailable` 和本件工作已知的最后版本。已存内容能重开。未保存内容、尚未产生尝试记录的暂存挂载和断电恢复没有保证。保留原目录用于排查。客户端关闭只释放盘符和活动工作区文件，加密启动回执、调用日志、分支和版本历史仍占空间。当前 Windows CLI 没有压库或删分支的命令。

## 适用边界

在同一个 Windows 用户下，可信的节点给出名单和当前成员。成员接口拒绝冒填作者、写别人的工作或使用他人的 `work`。陌生团队、陌生成员和不存在的工作都返回 `not-found`。能直接操作同一用户的盘、库文件或 CLI 的进程可以绕过这层防误改。本步没有安全隔离、远程授权或跨机离线同步。

拒绝常见凭据名（如 `.env`、`.ssh`、`id_ed25519`、`*.key`）、常见私钥头（包括 PGP 私钥块和 PuTTY 头）、链接、多硬链接普通文件和 `node_modules` 等本地依赖目录。返回相对路径。规则无法识别任意伪装的秘密，测试只用生成的数据。依赖和临时材料放在盘外。

## 复验

在 A2A-NET 仓库根目录用 Node 24 运行下列命令，Windows、macOS 和 Linux 都不需要安装驱动。

```sh
node scripts/verify-temp-clean.mjs -- node node_modules/vitest/vitest.mjs run tests/unit/disk-host.spec.ts tests/unit/disk-team.spec.ts
```

[成员操作用例](../../tests/unit/disk-team.spec.ts)用[普通目录模拟命令行](../../tests/fixtures/disk-cli.ts)，运行实际的成员接口、适配器、文件检查和发布逻辑。在读第二个文件时替换全部文件或新增一份，核对拒绝路径、原版本、工作稿和下一次主动保存。中断用例按操作位置触发，不依赖等待时长。另有一次完整保存的逐参数核对、提交超时后查回与保留、外部终止、排序和恢复对损坏记录的不同处理，以及检查和读取之间发生改名或类型变化的用例。

下方的单机观测保留原实现与设备信息。当前联调还使用了 [Windows 内部卷与条件卸载](shared-disk-handoff.md) 功能，需要配套的 CLI 和服务程序，原版不认识新增参数。直接运行联调版的 TypeScript 源码时，Node 24 的默认类型剥离无法处理部分构造函数。仅在该隔离测试进程设置 `NODE_OPTIONS=--experimental-transform-types`，以便派生的恢复用例也能加载源码。编译后的 JS 用不到此选项。

早期实挂用例使用 Windows 11 x64 普通用户、Node 24、WinFsp 2.2.26323、[Windows 原生 LayerFS e2723ae38fb2](https://github.com/NelsonLongxiang/layerfs/tree/e2723ae38fb263a30496bb96c65899a23e384b4c) 的 release 配对程序及新的本地私有 NTFS 目录。测试目录及其子目录只允许本账户和 SYSTEM 访问，权限须能继承。依赖装在 A2A-NET 的源码目录，盘内只放测试数据。示例中的两个路径按实际环境填写。不要复用旧的样本目录。机器须有多个空闲盘符。命令保留样本和证据，不操作已安装的宿主。

```powershell
$exe = 'D:\tools\layerfs\layerfs.exe'
$root = 'D:\private\disk-trial'
$env:LAYERFS_CONSTRUCTION_WORKERS = '1'
foreach ($item in 'empty','workflow','tree','conflict','pending','retained','interrupted','wal') {
  node scripts/verify-shared-disk.mjs $exe $root $item
  if ($LASTEXITCODE) { throw $item }
}
```

[实挂用例](../../scripts/verify-shared-disk.mjs)每次创建新目录，以 JSON 行打印结果。等待前一项退出后再开始下一项，失败后先核实样本和挂载状态。三个中断用例只结束脚本自己创建的发布子进程。`pending` 在提交前停止，确认没有新版本，测试再卸载它已知未提交的盘。`retained` 在确认提交后、卸载前停止，`interrupted` 在卸载后、发布前停止。两者重新连接后都从原尝试恢复，新旧版本均能读回。

`conflict` 用两次连接模拟本地仍在编辑时主机已有新版。必须拒绝旧稿、保留本地内容、读回主机新版，并能将旧稿另存。另外强制两个实际 Commit 都完成才争同一发布位置，复读双方的内容。在隔离副本中仅把 `save` 的预期版本从打开时记录的 `draft.seen` 换成保存时现查的最新版本，原用例应在第一处预期冲突时报 `Missing expected rejection`。这条反例不需要改测试本身。

`wal` 使用 Node 内置 SQLite 在 NTFS 和 WinFsp 上各建独立应用库。确认 WAL 和 SHM 非空，第二个连接看不到未提交的第二行，提交后可见。关闭两个连接后保存，卸载后重挂，核对两行内容、WAL 模式及完整性。只覆盖同进程双连接和关库后保存。

## 单机观测

[macOS 原表](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/1789#issuecomment-8256554512)由项目方提供。Windows 列为[首次评审版本](https://github.com/NelsonLongxiang/dsh-open-a2a-net/commit/6410a351bdcf50998847434a8e359eee3d8899ac)的历史观测，未包含保存时增加的来源复读。使用 Node 24.14.0，单次工程观测，系统缓存未控制。数据、挂载方式和命令边界有差异，不能用两列之比评价平台。

| 项目 | macOS 小试 | Windows 实挂 |
|---|---:|---:|
| 首次打开 / 再次打开 | 220 / 约 100 ms | 229 / 226 ms |
| 列目录 / 读一处 / 写一处 | 75–105 / 53–66 / 59–80 ms | 228 / 258 / 354 ms |
| 保存 / 关闭 | 68–93 / 85–117 ms | 449 / 316 ms |
| 整套仓库检查，普通目录 / 挂盘 | 916 / 898 s | 无可比的成功计时。普通目录在 Git 根目录别名测试停止 |
| 合成项目 256 项 Node 测试，普通目录 / 保存后重挂 | 未提供 | 373 / 663 ms，双方各 256 项通过 |
| 同一份合成代码连续存 200 版 | 库增长 3.9 MiB | 库增长 0.273 MiB，整个团队目录增长 0.781 MiB |
| 290 MiB 代码入库 / 多开一个工作区 | 118 / 0.09 MiB | 86.59 / 0.133 MiB |
| 强制结束服务后重开 | 约 3.5–4 s | 359 ms，含首次文件读回 |

[观测脚本](../../scripts/measure-shared-disk.mjs)的 `calls` 逐个计成员方法。`ntfs` 和 `disk` 对两套独立生成的 256 个模块运行同一个 `node --test`，只计测试进程。与仓库的 `pnpm verify` 分开报告。`generate` 和 `ingest` 用 290 个各 1 MiB、每行带确定性摘要的生成文件测 LayerFS 导入，挂载后核对文件数和首、中、尾三个文件的每个字节。大小取文件逻辑长度，不含文件系统分配开销。工作区大小在枚举前记录，正常卸载后工作区运行目录为 0 字节。

`versions` 每次改同一份约 8 KiB 文件的一行，一条链分 20 段，逐段核验前一版，最后由另一成员读回。每个十版片段只运行一次。200 个版本不同，前后连续。这次目录从 314,031 增至 1,132,748 字节。其中库增长 286,720 字节，成员版本记录增长 62,828 字节。另有调用日志和 220 次挂载的[加密启动回执](https://github.com/NelsonLongxiang/layerfs/blob/e2723ae38fb263a30496bb96c65899a23e384b4c/docs/architecture/control/README.md#windows-winfsp-control)。活动工作区数据库剩 0 个，历史仍在。

```powershell
foreach ($item in 'calls','ntfs','disk','generate','ingest') {
  node scripts/measure-shared-disk.mjs $exe $root $item
  if ($LASTEXITCODE) { throw $item }
}
for ($first = 1; $first -lt 200; $first += 10) {
  node scripts/measure-shared-disk.mjs $exe $root versions $first
  if ($LASTEXITCODE) { throw $first }
}
```

服务退出一行是额外的受控故障检查。独立进程保存，原盘再写未存内容，仅在核实本次服务的工作区、分支、映像及创建时间后结束该进程。观察到原盘和控制进程退出，旧 `work` 报告最后保存的版本。另一成员核对两份已保存内容后，再计新开和读回。上面的通用脚本不按进程号结束任何现有服务。
