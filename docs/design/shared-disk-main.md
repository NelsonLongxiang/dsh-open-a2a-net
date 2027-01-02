# 团队主版与个人稿

[#1789](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/1789#issuecomment-8285592762) 的 Windows 隔离试验沿用[原有签名成员](shared-disk-members.md)、[双宿主传输](shared-disk-link.md)和[终端工作号](shared-disk-terminal.md)。共享盘默认关闭。试用只在全新、隔离的 Windows 团队目录进行。本文不授权改动在用的盘。

## 成员怎样用

1. 用 `disk open` 打开自己的工作。省略 `from` 时，宿主取当下的主版，首次取初始空版。回执的 `openedFrom` 是实际起点，`baseMain` 是合并时比对的主版，`version` 是打开时这件个人工作的已有版本，可能为空。
2. 要继续上次的个人稿，给 `from` 完整的已存工作地址和 `ifVersion` 个人当前版本。用 `look` 查整件工作的地址。单个文件的地址不能拿来打开目录。没有可验证主版起点的旧稿可以读，不能直接收录。
3. 结束写入，执行 `save`，核对 `version` 和 `at` 后用原工作号 `close`。未保存的编辑不会进入提议。单文件的 `write` 也只推进个人版本。终端交班的成功条件仍是保存成功，收盘结果另报。
4. `disk publish` 提交自己的确切已存版本。持有人本人也要提议。保留提议号和原始请求号。
5. 持有人先用 `review` 核对，按 `nextCursor` 翻完清单，然后 `accept` 或附一句原因 `reject`。成员仍能读到被退回的原稿。遇到路径冲突，先从最新主版重新打开，再合入自己的改动并保存为新版。即使写回的内容和被退回的个人稿完全相同，只要与这次打开的主版不同，就能得到基于该主版的新版本。原稿和原退回记录保留。打开后若个人版已在别处推进，保存仍会报冲突。

每次 CLI 请求使用 `a2a-net disk 动作 --data JSON`。MCP 同名工具收同一个 JSON 对象。每个对象都要有完整 `team`。建议准备小写 UUID v4 的 `requestId`，一次决定用一个编号，遇到不确定结果保留原号。

| 动作 | 额外参数 | 回执要核对的内容 |
| --- | --- | --- |
| `publish` | `piece, version` | `proposal, source, baseMain, changeCount, needsApproval` |
| `review` | `proposal?` 或 `view: "history"`，可带 `cursor` | 主版和页内的提议、逐项清单或历史。持有人看待办，成员也能看自己的处理结果 |
| `accept` | `proposal` | `state`。收录后返回 `previous, version, proposedBy, acceptedBy, source`。冲突会得到 `rejected` 和冲突路径 |
| `reject` | `proposal, reason` | `decidedBy, reason`。保留当时主版，拒绝空原因 |
| `restore` | `version, ifVersion` 分别为目标旧主版和看到的当前主版 | 内容回到旧版，历史追加新版本。含删除时生成待确认提议，仍须持有人收录 |

待办和历史按页读取，每页最多 64 项。冲突回执里 `paths` 最多列 64 个路径。用同一提议的 `review` 查看清单里的 `conflict` 标记。请区分收到处理结果和收录成功，只有 `state: "accepted"` 且返回完整新版本号，才确认收录。主版未变时不创建空版本。

收录完成后，下一轮改动请先从最新主版重开，再保存和提议。继续在旧目录里写、用 `write` 续写个人版本或指定 `from` 重开旧稿，都会保留当时的主版起点。这样不会把别人的新文件悄悄覆盖。若再次提交的改动含已收录的路径，系统仍会按冲突处理。

## 谁能决定

在管理团队盘的宿主上，使用同一份画布团队名单。隔离验收只在测试宿主停止时向新建的 `a2a/canvas.json` 中既有的 `teams[]` 对象补字段。保留其他字段、原有成员和密钥绑定。不要把密钥写入名单。

| 字段 | 含义 |
| --- | --- |
| `lead` | 明确指定一个完整成员地址。首次认领时固定地址和身份绑定，成员顺序、断线或换密钥均不能转让权限。没有指定时提议留在待办 |
| `projectOwner` | 名单里的负责人。首版只接受这台宿主已经能验证的登录主人。其本机标识为 `dsh-owner:` 加宿主公开节点密钥编码字符串的 SHA-256 小写十六进制值。名单必须明确写入该值 |

识别人用宿主既有的浏览器本人确认入口。API 密钥、委托和 CLI 签名都不能替人确认。未指定负责人拒绝含删除的收录以及换人。指定了其他人返回 `owner-unverified`，并提示「这位现在还核不了」。本机标识用来做精确匹配，单独持有它没有批准权。跨宿主真人身份核验留待后续接入。

由已登录的主人向 `POST /__dsh_a2a/canvas` 提交 JSON，公共字段为 `action: "disk-main"` 和完整 `team`。浏览器本人动作不进入 CLI、MCP、对端转发或[网页只读看盘](shared-disk-owner.md)接口。

- `act: "inspect"` 查看持有人、修订号和可交接的身份。名单未填负责人时，本人可以在拒绝回执里查看 `localOwner`。给 `proposal` 可核对含删除的清单和 `expectedMain, changeDigest`。每个后续请求都要核验登录。
- `act: "approve-delete"` 带 `confirm: true, proposal, expectedMain, changeDigest`。许可仅对这个团队、提议、完整变更摘要、负责人和精确主版生效。批准后持有人再调用 `accept`。主版前进后须重新确认。
- `act: "set-holder"` 带 `confirm: true, holder, expectedHolder, revision`。从核对结果选定新人的完整 `{handle, binding}`，照抄旧人的身份或 `null` 及修订号。换人不改 `lead`，同一次旧确认不能再用。

## 一致性和中断

宿主用单独的主版历史保存每次决定。打开工作时记下主版，发布时用那一版和确切已存版本生成差异。收录前检查从起点以来每次主版改过的路径，包括改后又改回的文件。大小写别名和文件覆盖子树也会冲突。两个成员只是在同一个新目录下增加不同文件时可以合入。

只将经过比对的改动应用到最新主版的私有暂存分支，再检查来源和完整结果。主版版本记录和收录依据在同一个历史槽位发布。回退同样生成新版本，不改历史。访客端只有私人编辑副本，主版、提议、决定和审批都存放在主管宿主，一并计入[团队用量](shared-disk-capacity.md)。

丢失应答时，用 `review` 看提议或历史。出现 `unsettled`、`unresolved` 时保留请求号，等待宿主按原尝试号核实。未决期间拒绝继续改变主版。原请求重取回执时核验签名身份、参数与原决定，只查记录，不再提交。缺证据保持未决。不要换新号重发同一决定。

### 提交被拒和旧记录

只有在主版暂存区收到本次 `workspace commit` 的明确拒绝，且暂存工作区已确认卸载后，才结束这一次待定记录。当前 Windows CLI 的结构化拒绝须以退出码 125 返回，标准输出为空。容量不足回 `quota`，占用回 `busy`，服务明确表示未发布的特定拒绝回 `unavailable`。提议与个人稿保留，主版号不前进。用原请求号取回拒绝结果不会再次提交。排除原因后，持有人可重新作出决定。

超时、断线、回执残缺、普通的 `Unavailable`、查询不到提交或暂存区未确认关闭，都不能据此清除待定记录。旧版若已经留下未决项，由持有人暂停该队的写入，交宿主管理员保全团队目录、原请求号和尝试号。按同一团队、分支、父版和尝试号查原始提交结果，确认发布的由启动恢复流程核验。只有能另行核实原始拒绝和暂存区已关闭、版本历史及提议均未变化时，才能由负责人和管理员离线隔离该次待定记录，保留原始材料并复核主版。没有这些证据就保持未决。不要仅凭 `NotFound` 改账本或重发请求。

## 单机复验

在隔离的 Windows 普通用户测试环境准备已构建的宿主模块、匹配的 LayerFS CLI 与服务程序、WinFsp 和全新的本地 NTFS 目录。按[成员测试](shared-disk-members.md)设置模块。每条命令给出独立临时根，运行时不连接外部模型。

```powershell
node scripts/verify-disk-main.mjs $LayerFS $SingleRoot
node scripts/verify-disk-main-owner.mjs $LayerFS $OwnerRoot
node scripts/verify-disk-main-link.mjs $LayerFS $LinkRoot
node scripts/verify-disk-main-terminal.mjs $LayerFS $RelayRoot $DshModules $GitBash $Python
```

第一条走签名 CLI 和 MCP。第二条走实际控制路由，用测试登录服务提供本人身份判断。另需复制 `scripts/disk-owner-client.mjs`，在同一测试宿主下用临时 `disk.read` 委托核对[待收提议和主版历史](shared-disk-owner.md#待收提议和主版历史)、回退预览与分页，确认查看没有批准删除。第三条在同一台机器建立两套私有宿主和回环连接。第四条还需[共享终端的测试环境](shared-disk-terminal.md)，验证省略目录时在本人的工作根目录交班、停止后接手者保存并提议、主版收录和重新打开。起始目录只防误操作，能在该终端输入命令的人仍可访问当前系统用户能访问的内容。两台机器和两家真实成员的结果另行验收。
