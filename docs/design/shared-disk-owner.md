# 主人只读看团队盘

这是 Windows 试验版给市场页面的 HTTP 接口。每台宿主只报告自己管理的盘和工作副本。页面从获授权的宿主分别取得清单。请求不能指定远端主机、盘符或本机路径，也不能开工作区、写入、删除、交接、回退或修改限额。

## 开通和撤回

1. 按[单机试用](shared-disk-members.md#单机试用)建立私有 NTFS 目录，启用 WinFsp 盘。宿主启动时须已启用共享盘。
2. 主人在该宿主的 `a2a/shared-disks.json` 里给特定的 `teams[完整队名]` 加 `"ownerRead": true`。不写、设为 `false` 或写成字符串都不开通。其他队各自授权。
3. 沿用看会话文件的控制入口。浏览器由原宿主检查 Host、Origin、登录和主人身份。委托须在本机发放时明确选择 `disk.read`。沿用已有的委托范围检查，单项委托可以独立打开对应控制路由。旧的无范围委托、`session.files`、`team.read`、普通 API 密钥、队员和智能体签名都不代替这项授权。主人的网页权限也不能代替盘成员签名。
4. 去掉本队开关，或撤回委托。读取结束、发出内容或失败原因前再次核对配置和登录或委托。中途撤权时也隐藏满额和挂载状态。目标审计只写请求标识、视图、动作、结果和目标摘要，不写文件路径、内容或私有工作区号。审计写不进去就不给内容。

以下是给已有配置中的一个队增加的字段。保留现有的 `directory`、对端绑定和签名设置。不同机器上的同一个队分别开通。

```json
{
  "ownerRead": true,
  "quotaMiB": 256
}
```

## 三个 GET

统一前缀为 `/__dsh_a2a/user`，时间用 Unix 毫秒，大小用字节。`team` 使用盘所属画布名单上的完整团队名，例如 `dsh/canvas/trial`。`member` 保留完整 handle。`piece` 是这位成员公开的份名。`host` 与会话一样，能确认时给 `{id, name}`，不确定时给 `null`。`hostName` 仅供显示，本机同名不能据此合并。不要用文件名把两人的工作混在一起。

### 哪台机器、用了多少

`GET /disks` 返回 `{ok, items, asOf}`。每项含 `team, host, hostName, scope, state, measuredAt, usedBytes, limitBytes, warningBytes, pauseBytes, level, softLimit, breakdown, growthBytes, since, changedAt`。`scope` 为 `local`，`softLimit` 为 `true`。

| state | 在这台宿主上 |
| --- | --- |
| `authority` | 管理这个队的已发布版本 |
| `cache` | 只有工作副本，不能代读原盘的文件或历史 |
| `empty` | 已开通，还没有建盘。只读请求不会建盘 |
| `unknown` | 目录、归属或计量无法核清。用量未知，不作零处理 |

`level` 和 `quotaState` 同值。`normal` 正常，`warning` 提醒，`paused` 暂停新开和导入，`full` 拒绝新增，`unknown` 未核清。默认上限 256 MiB，192 MiB 提醒，224 MiB 暂停新开和导入。**软限额不能拦住已挂载工作区的直接写入。** [计量口径、例外和保留方案](shared-disk-capacity.md)另有说明。

给页面第一眼显示本机用量、限额和增长最多的项目。`breakdown` 是当前分项，`growthBytes` 是最近一次观察到变化时各项的有符号差额，`since` 和 `changedAt` 是对应两次观察时间。刚启动、还没有两次数值可比或计量失败时，增长不确定。安静的一分钟不会清掉上次变化。

| 字段 | 含义 |
| --- | --- |
| `versions` | 版本库和版本记录，包括随保存建立的文件索引 |
| `temporary` | 临时文件、WAL、共享内存文件等 |
| `workspaces` | 工作区运行数据 |
| `handoffs` | 待交接内容 |
| `outbox` | 工作副本的待发包和底版目录 |
| `receipts` | 请求、停机和启动回执 |
| `records` | 其他挂载、交接、未决和冲突记录 |
| `traces` | LayerFS 调用日志 |
| `other` | 该目录内其他文件 |

### 文件、版本、冲突和未存项

`GET /disk?team=dsh%2Fcanvas%2Ftrial&section=files&limit=20`

返回 `{ok, team, host, hostName, section, items, nextCursor, asOf, incomplete}`。默认每页 20 项，允许 1 到 100。下一页原样传回 `cursor`，保持团队、视图、目录筛选不变。末页为 `null`。游标只指向仍存在的上一页末项，不能作为权限或长期快照。`files` 的游标还绑定当前全队各份的已存版本，翻页时任一份更新，原游标失效并返回 400。页面可提示重新查看。`incomplete: true` 表示证据不全，不能把空列表理解成没有。

- `files` 按每人每份的最新版本列当前文件。每行含 `member, piece, path, at, savedAt, sizeBytes, kind`。`path` 从份内根目录起，`kind` 为 `text`、`image` 或 `binary`。可加 `prefix=图纸/` 筛选整个子树，目录按完整路径段匹配。`at` 是这一版文件的固定地址，后续保存不会改变它。`savedAt` 指该份的发布时间。初次保存、从另一人继承和缺少前序索引时记录完整文件清单，其后只记有变化的文件和删除标记。清单只使用已发布记录。旧版没有文件索引时，该份暂缺并标 `incomplete: true`。下一次有内容变化的保存会补全，不在刷新时挂载旧盘。
- `versions` 按最近发布在前，含 `member, piece, version, at, savedAt, basedOn, changes, changesTotal, changesTruncated`。`at` 指向整份。`changes` 是相对实际暂存底版的文件变化，每项含 `path` 和 `kind`（`added`、`modified`、`deleted`）。仅展示最前 256 项且不超过 48 KiB。展示限制不影响保存或当前文件清单。旧账没有依据的时间、底版和改动记为 `null`。
- `conflicts` 按明确的分歧记录列出涉及的文件。含 `path, base, leftAt, rightAt, leftMember, leftSavedAt, rightMember, rightSavedAt, leftPieceAt, rightPieceAt`。`published` 的两份分别指向冲突发生时的版本，后来再改也不跟着移动。单边删除的文件没有该侧文件地址。`retained` 表示本机发布竞争时保留了尚未公开的另一份，不能按私有分支预览。接手终端另存的 `held-…` 名字本身不能证明冲突。
- `drafts` 普通条目给 `member, piece, host, state, observedAt, source`，不发未存正文、路径和私有编号。`dirty` 有改动，`pending` 待交或待存，`unknown` 无法核实。活动卷要在检查前后核对身份，不能确认的不得报干净。远端签出的副本只有所在宿主知道是否修改。断联、正在结算和本机还没有可比底版时都保留不确定性。只读观察不能授权保存或关闭。
- 乙机已经关闭的签出副本仍保留 `.copy` 和保存回执。只有对应租约已撤销、没有未决发送，并且私有索引能把原请求、乙机成功关闭回执、配对宿主和这份记录逐一对上时，才排除该副本。旧版残留、证据缺失或错配继续返回 `incomplete: true`。这项检查不挂盘，不联系对端，不补写凭据。见[双宿主收尾](shared-disk-link.md)。

### 待收提议和主版历史

只向 `GET /disks` 中报告 `state: "authority"` 的宿主查询。没有看到这个队时，页面写“未获可见信息”。清单缺项无法说明是否已建盘或是否开了 `ownerRead`。工作副本宿主不代查。以下请求只读已存记录，不挂载工作区，不写回决定。

| 请求 | 页面显示 |
| --- | --- |
| `GET /disk?team=dsh%2Fcanvas%2Ftrial&section=proposals` | 等待处理的提议，按申请时间从新到旧。已收和已拒的提议不再列入 |
| 同一查询加 `&proposal=提议号` | 一项提议的摘要和分页改动，逐项给 `path, kind, type`。命中冲突的路径另有 `conflict: true` |
| `GET /disk?team=dsh%2Fcanvas%2Ftrial&section=main-history` | 只列主版，按 `order` 从大到小。每项有 `version, previous`，收录过的还给 `proposedBy, acceptedBy, acceptedAt`。回退产生的版本另有 `restoredFrom`。初始版为 0，`previous` 为 `null` |
| 同一查询加 `&version=目标主版` | 从当前主版回到目标版的净变化。给 `version, order, changeCount, needsApproval, assessment` 和分页改动。改过又改回原样的路径不列，按完整记录计算，超过 256 项时继续翻页 |

保留原有分页和授权。两个分区另有 `currentMain`（当前完整版本号）、`revision`（当前主版序号）、`unsettled`（有未决的主版提交或无法确认它已结束）和 `brokenAt`（从哪个序号起需要核查，正常为 `null`）。提议号为 64 位小写十六进制，目标版本为 66 位小写十六进制。翻页时保留原筛选，查询结果或所选主版变化可能使旧游标返回 400。不可把提议号传给其他分区，也不可用个人版本号代替目标主版。

提议摘要给 `proposal, proposedBy, proposedAt, operation, baseMain, baseOrder, changeCount, needsApproval, assessment`。详情把摘要放在顶层，`items` 改列变化。操作为 `publish` 或 `restore`，改动的 `kind` 为 `added`、`modified` 或 `deleted`，`type` 为 `file` 或 `directory`。涉及删除文件时 `needsApproval` 为真。统计包含目录。

| assessment | 页面提示 |
| --- | --- |
| `no-conflict` | 未发现路径冲突。实际收录仍须核对成员身份、当前主版和收录权限 |
| `approval-required` | 涉及删除，按[主版规则](shared-disk-main.md)由项目主人确认。这里不查询或签发批准 |
| `conflict` | 起点之后有冲突，哪怕后来改回了原样。回退提议的起始主版已变也算冲突，即使没有具体路径命中 |
| `unknown` | 暂时无法核实。不能显示“有冲突”或“可以收” |

例如已有第 1、2、3 版，第 2 版记录损坏，历史页仍可列出第 3、1、0 版，给出 `incomplete: true` 和 `brokenAt: 2`。末版也无法辨认时，`currentMain` 和 `revision` 为 `null`。链条断开或存在未决的主版提交时，回退预览返回 `assessment: "unknown"`、`changeCount: null` 和 `needsApproval: null`，不能把空数组画成“无需更改”。

主版还没有初始化时，清单可能已显示托管宿主，这两个分区仍返回 404。页面可显示“暂未获得主版信息”。单查不存在、已收录或已拒绝的提议也返回 404。已获准查看的提议文件存在但内容损坏时，单查返回 503（`unavailable`），列表略过损坏项并标记 `incomplete`。权限不够或路径被禁止时仍沿用原有的隐藏规则。

提议还可以证明末版曾经存在。例如记录只到第 2 版，却有一条提议从第 3 版发起。此时整页 `incomplete` 为真，所有提议的判断和回退预览都是 `unknown`，`currentMain` 与 `revision` 均为 `null`。仍可查看保留下来的历史。未留下任何佐证的末版丢失无法由读取方独立发现。若主版目录存在无法归入任何序号的文件，`brokenAt: 1` 表示从头核查整条链，可读的第 1 版仍照常列出。

下面的示例使用清单中已有的完整队名及返回的原始编号。实际请求沿用宿主的登录或委托。

```js
function diskPage(team, section, filter = {}) {
  const query = new URLSearchParams({ team, section, ...filter })
  return '/__dsh_a2a/user/disk?' + query
}
const waiting = diskPage(team, 'proposals')
const changes = diskPage(team, 'proposals', { proposal: row.proposal })
const history = diskPage(team, 'main-history')
const rollback = diskPage(team, 'main-history', { version: prior.version })
```

### 打开一个版本

`GET /disk/file?team=…&at=…` 需要清单给出的完整文件版本地址。将整个地址作为一个查询值交给 `URLSearchParams`，保留地址内部已有的百分号编码。没有版本、目录、其他队、禁入路径、链接和私有分支均不能读。

- 文字返回 JSON，带 `at, version, kind: "text", sizeBytes, text, truncated, redacted`。有遮盖时才带 `hidden` 次数。按会话的规则遮住可识别的密钥和令牌。最多预览前 256 KiB，截断时只留完整行。HTML 和 SVG 只按文字展示，页面应使用文本节点，不执行其中的脚本。
- PNG、JPEG、GIF、WebP 同时核对后缀和文件签名。图片直接返回原字节，带 `Content-Type`、`Content-Length`、`ETag`、`Last-Modified`、`Accept-Ranges`、`Content-Disposition: attachment`、`X-Disk-Version`、`X-DSH-Request-Id` 及会话文件的防嗅探、沙箱和禁缓存头。支持一个 `Range` 和 `If-Range`，响应 200 或 206。单次最多 64 MiB，超过回 413，不可满足的范围回 416。ETag 绑定完整文件地址。
- 其他二进制只给元数据，含 `kind: "binary", type, sizeBytes`，无文件字节和正文。

### 拒绝、刷新和边界

授权先于目标查找。有效委托少 `disk.read` 回 403 `owner-delegate-scope`。未开通的队与不存在的目标同为 404 `not-found`。过期、无效委托和缺少主人身份也回同一 404，宿主在请求到达应用前的来源和登录检查仍有效。非法参数回 400，审计或状态不可用回 503。满额仍能读清单，点文件需要临时只读挂载，满额时回 507 `quota`。

建议仅在页面打开时每分钟取一次用量和所需列表。点开文件才按版本临时挂载，读取后卸载。文件清单、版本和冲突不会为每一版挂盘。未存项要读本机活动工作区做比对，身份查询会留下调用日志。已满时跳过活动卷查询，未核清的工作区标 `unknown`，仍可见已冻结的交接状态。主人的访问审计在宿主目录另记。查看不会发成员命令、重发保存、自动交接或收回终端。

## 尚未确认关闭的盘

已保存的原工作区仍占用十分钟时，`drafts` 多一条 `source=workspace`、`state=pending` 的收尾记录。`cleanup` 内有关闭请求号 `requestId`、已存 `version`、`requestedAt`、`confirmedAt`、`elapsedMs`、`overdue`、`state` 和 `heldBy`。没有关闭确认时 `confirmedAt` 为空。`root-directory` 表示盘根，`directory` 表示子目录，`file` 表示文件，`unknown` 表示占用类别未核实。字段无法确定具体的进程。

确认已保存但关闭仍报忙时，页面显示“已保存，盘还没收掉”。保留交班结果，不从页面重发关闭请求。关闭结果无法确认时直接列出 `unknown`，不必等十分钟。确认关闭后移出清单。期间有新写入时保留工作区，按实际内容显示未存项。无论是否打开页面，都由盘主机自行负责收尾。主人接口仍只读，不接收关闭请求，不给出盘符、工作区号或核对标记。

## Windows 实测入口

按[单机步骤](shared-disk-members.md)先构建。在普通用户、全新私有 NTFS 测试父目录中使用隔离宿主。每个命令单独限时 120 秒以内，失败后保留记录并查明原因。

```powershell
node scripts/verify-disk-owner.mjs $layerfsExe $privateTestRoot
node scripts/verify-disk-owner-link.mjs $layerfsExe $privateTestRoot
node scripts/verify-disk-owner-limits.mjs $layerfsExe $privateTestRoot
```

在隔离的 DSH 0.3 和 0.4 上，按[终端合验的宿主布局](shared-disk-handoff.md#windows-测试宿主)准备对应版本的组件。读盘脚本还需要同一宿主的 `dsh-session-data-persisted`、`dsh-session-store` 和 `dsh-session-projection`，在加载系统提示服务前启用。除上述脚本外，复制 `scripts/disk-owner-client.mjs`、`scripts/verify-disk-members.mjs`、`scripts/verify-disk-link.mjs` 和 `scripts/terminal-test-holder.mjs`。不运行模型。

第一项检验委托、开关、真实保存、多版本、图片范围、脱敏和审计失败。第二项让独立宿主持有同一成员的旧工作副本，再推进原盘，核对冲突两侧和重启后读回。第三项覆盖 261 个文件的改动展示、260 个当前文件的分页、64 MiB 单段读取和超出一字节的拒绝。页面本身和已登录用户的真实浏览器不在这三项的验收范围。
