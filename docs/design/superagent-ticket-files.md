# 本机指定接收席的普通工单附件（#983）

## 来源与范围

沿 [#983 原需求及核定](https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/983#issuecomment-7223749580) 实现已批最小契约。普通成员回报与同队宿主转交只复用一份 TicketFiles 记录和既有 BlobStore，不新增通用发送工具或第二套传输。

实施只到独立 PR。安装、部署、发版另批；本契约不动旧 SDK 母本，不开放跨队、跨节点或远端 serving，不修改成员角色及问题卡、出站卡原有授权。

## 取得当前交付资格

- 发送者必须是本机当前持有原票 running assignment 的成员，只能 progress 或 ready；文件读取、授权创建、报告落盘前都重核该绑定。
- file_to 是不可信的选择值。Host 解析为原票已有正式批准 peer grant 的精确本机接收席，核 team、原票、assignment、发送/接收 membership generation、撤销和期限；未获该批准的另一同队席也拒绝。它不发起或自动批准 peer 申请。
- 新附件能力的许可来自 #983；复用现存批准记录确定唯一受众，不把消息许可变成任意文件读取或泛发件能力。无原批准、上下文缺失、暂停或 serving 时均关闭本入口。
- Host 在原 assignment 派发前捕获并持久化规范化工作目录；成员后来改变 cwd 只影响相对路径解析，不能扩大允许根。旧 assignment 无快照时拒绝，不从当前 cwd 回填；旧版交付日志也不迁移放行。该原派工根内须能定位项目（Git/项目入口标记），只读取该项目 tmp/<原票ID>/，或 .worktrees/<原票ID>/tmp/<原票ID>/。工作目录本身为该票工作树时，使用其 tmp/<原票ID>/。原派工根下该票自己的目录 a2a-tickets/<年月>/<原票ID>/（#1420）也可读，不论该票绑定哪个仓；路径上有链接、隐藏段的拒绝；别的票的目录以 source-ticket-mismatch 拒绝。容器工作目录只检查所给路径涉及的一个项目，不枚举其他项目。
- 宿主工作目录祖先的系统别名或符号链接先规范化为物理根；工作目录自身叶节点若为符号链接仍拒绝。相对路径、该宿主已知工作目录拼写下的绝对路径及物理绝对路径归位到同一物理根，再检查项目、本票目录与源文件的全链路；工作区内部的符号链接、硬链接和读取竞态校验不放宽。路径拒绝保留 source-path-denied，无法定位根才报 project-root-unknown。
- 原票若已有结构化 repo 绑定，再核项目名一致；项目入口标记用于定位，实际读取边界仍是 Host 工作目录和本票临时命名空间。未知项目不接受成员自填根目录来放宽。
- 保护目录、隐藏文件、数据库/凭据类扩展、链接跳出、硬链接、非普通文件、重复路径和读取中变动均拒绝。所有源文件在建立任何 grant 前校验并读完；最多16件，单件64 MiB，沿原通道总容量和24小时 grant 期限。

## 一个制品身份贯穿回报与派工

成员在已获资格的原票回报：

~~~json
{
  "ticket_id": "<held-ticket>",
  "state": "progress",
  "summary": "本票合成制品已生成",
  "files": ["tmp/<held-ticket>/artifact.tgz", "tmp/<held-ticket>/manifest.json"],
  "file_to": "<approved-local-receiver>"
}
~~~

不附问题，也不需要给属主造决策卡。回报结果带 delivery.id、逐文件正式 [A2A file] 引用、SHA-256/大小及真实状态。原报告摘要持有相同引用；Host 只向该接收席排入机器生成的引用通知，不把它当新任务或读取成功。

Root 首次 accept 可在原路由项设置 delivery_from，并具名 member；后续 superagent_assign 同样接受 delivery_from。两者核实际接收席完全相同，再把同一引用写入真正派工卡，不新复制制品、不新增受众或 grant。无匹配受者先拒绝；接受/派工已提交但记录链接失败时，结果明确 assignmentCommitted，原报告引用保留，不能重试成第二张工单。

接收席用既有 a2a_file_fetch。内部授权目标以 local-ticket: 命名，既非画布也非外部 A2A 地址；公共 HTTP/CLI 授权判定一律拒绝，只有本机真实 Agent 所属 Host 可按持久交付记录和当前接收资格放行。多队会话逐 Host 核原记录，不因同队或同一 zone 默认共享。

## 三态与失败边界

| state | 可证明的事实 |
| --- | --- |
| not-authorized | 未取得有效读取授权；referenceGenerated=false 表示没有生成引用，true 时另看各文件 storedGrant，不能谎称此前从未暂存 |
| granted | 有当前有效授权和正式引用，但至少一件尚未被取件；不是已交付/业务验收 |
| fetched | 该批全部授权内容对象均有通道实际取件记录；同 SHA 的别名共享对象记录，取件工具仍核 SHA-256、大小与落盘 |

批次 complete 与逐文件 state 分列；失败若保全了并发有效 grant，会如实返回存留授权/引用。notificationQueued 只证通知排入，reportAccepted 只证原票 Host 报告被接受，均不等同 fetched 或业务通过。

- 相同上下文/文件或显式 delivery_key 幂等，不扩受众、不续期、不重复通知。显式同 key 的内容变更拒绝；撤销/到期后同 key 不自动再授权，必须另给新 key 并重新完整核权。
- 报告异常先核原 assignment 的真实持久报告；已写入成功而随后通知抛错时保全已接受授权，回执明确 reportCommitted=true，不假称当前调用全成功。未证实提交的拒绝或暂存中途失败才条件撤回本次 fresh grant。lease 比较实际写入对象身份，已有授权、同时间戳的并发更新、其他 to/by 及已被更新的取件记录都不被误删。失败结果保留真实状态，不声称条件回撤一定成功。
- 原票成功 ready 后，已接受的交付可在原授权期限内由原指定接收席消费；原票结束不许再创建新交付。接收席移除/重入、队身份变化、peer 或文件 grant 撤销、过期均拒取，不能把旧引用交给替换的另一席。
- 日志先保存绑定及制品身份，成功后保存 accepted；若后一步写失败，可按原 assignment 中真实 Host report 的 state/summary 摘要回验，不能用自由文本路径或消息自述作授权。
- 重启只恢复明确记录，不扫描旧目录或自动重发。损坏日志原件留存、能力关闭；若无法证明一致性，则明确失败或 UNKNOWN，不新授/伪报成功。

## 必须保留的回归与 NOT_RUN

隔离合成文件验收须覆盖报告→真实指定席 fetch→字节/SHA→同身份派工，以及未获准同队/外队、旧 assignment、项目/链接边界、撤销过期、批次失败、并发 fresh 保全和恢复。问题卡、出站卡、普通文件通道、原成员 file_send 禁项各自回归。

上述是契约判据，不是测试通过记录。真实母本、真实远端、安装部署发版及生产数据均不在本片；提交审前另附当前 head、动态 next/0.8 的真实合成树、完整 pnpm verify 与明确 NOT_RUN。
