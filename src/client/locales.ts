/** Locale dictionaries for the A2A network sidebar control (namespace `a2aNet`). */

/** Dictionary keys owned by the `a2aNet` namespace. */
export type A2aNetKey =
  | 'a2a.label'
  | 'a2a.title'
  | 'a2a.activity'
  | 'a2a.activityEmpty'
  | 'a2a.inFlight'
  | 'a2a.inFlightStale'
  | 'a2a.tasks'
  | 'a2a.tasksNote'
  | 'a2a.tasksStale'
  | 'a2a.taskCancel'
  | 'a2a.taskCancelling'
  | 'a2a.taskCancelledRemoved'
  | 'a2a.taskCancelledSteered'
  | 'a2a.taskCancelledUnreachable'
  | 'a2a.taskCancelledSettled'
  | 'a2a.jump'
  | 'a2a.stageTitle'
  | 'a2a.stageWorkbench'
  | 'link.archived'
  | 'link.missing'
  | 'team.addFiles'
  | 'team.removeFile'
  | 'team.fileTooBig'
  | 'team.tooManyFiles'
  | 'team.dropHint'
  | 'team.cardFiles'
  | 'team.noFileTarget'
  | 'team.noFolders'
  | 'team.sentRemote'
  | 'team.sentList'
  | 'team.sentWaiting'
  | 'team.sentUnverified'
  | 'team.sentQuestion'
  | 'team.remoteHint'
  | 'team.remoteBadge'
  | 'team.charCount'
  | 'team.decisions'
  | 'team.decisionsGuide'
  | 'team.noDecisions'
  | 'team.decisionsDenied'
  | 'team.decisionsUnreadable'
  | 'team.decisionsStale'
  | 'team.recommended'
  | 'team.approve'
  | 'team.confirmChoice'
  | 'team.decisionNote'
  | 'team.decisionWrite'
  | 'team.fromRouter'
  | 'team.fromObserver'
  | 'team.fromMember'
  | 'team.fromHealth'
  | 'team.autoAcked'
  | 'team.autoApproved'
  | 'team.fromTool'
  | 'team.fromOutbound'
  | 'team.fromSender'
  | 'team.fromStaffing'
  | 'team.healthTitle'
  | 'team.healthMore'
  | 'team.healthRouter'
  | 'team.healthRouterFailed'
  | 'team.healthHostPackageMismatch'
  | 'team.healthCodeModeOff'
  | 'team.healthCodeModeOffSeat'
  | 'team.healthCodeModeOffSeatMode'
  | 'team.healthSessionLogOversized'
  | 'team.healthSessionLogTotalOversized'
 | 'team.healthOrphanSubprocess'
  | 'team.healthMcpNoSeat'
  | 'team.healthMcpUnavailable'
  | 'team.healthExtraToolMissingServer'
  | 'team.healthExtraToolMissingTeamServer'
  | 'team.healthExtraToolNotRegistered'
  | 'team.healthExtraToolScope'
  | 'team.healthExtraToolUnknownScope'
  | 'team.healthExtraToolRegistryUnavailable'
  | 'team.healthExtraToolPolicy'
  | 'team.healthMember'
  | 'team.healthWakeRefused'
  | 'team.healthReplyUndelivered'
  | 'team.healthQuiet'
  | 'team.healthDeliverableConflict'
  | 'team.healthDeliverableConflictArchive'
  | 'team.healthQueued'
  | 'team.healthQueuedBusy'
  | 'team.healthQueuedAbsent'
  | 'team.healthQueuedNoRepo'
  | 'team.healthQueuedExcluded'
  | 'team.healthQueuedRepoBusy'
  | 'team.healthQueuedCap'
  | 'team.healthQueuedRefused'
  | 'team.healthQueuedStalled'
  | 'team.healthQueuedAllBusy'
  | 'team.decisionsCount'
  | 'team.observerDecision'
  | 'team.approverDecision'
  | 'team.observerCorrect'
  | 'team.observerCorrection'
  | 'team.observerState.pending'
  | 'team.observerState.attempting'
  | 'team.observerState.applied'
  | 'team.observerState.failed'
  | 'team.observerState.unknown'
  | 'team.needsInput'
  | 'team.countNeedsInput'
  | 'team.countDirect'
  | 'team.inputNoFileTarget'
  | 'team.tab'
  | 'team.guide'
  | 'team.pick'
  | 'team.request'
  | 'team.placeholder'
  | 'team.send'
  | 'team.sending'
  | 'team.sent'
  | 'team.failed'
  | 'team.none'
  | 'team.denied'
  | 'team.unreadable'
  | 'team.loading'
  | 'team.open'
  | 'team.consentTitle'
  | 'team.consentApprove'
  | 'team.consentReject'
  | 'team.consentHash'
  | 'team.consentGroup'
  | 'team.consentApproveGroup'
  | 'team.consentGroupConfirm'
  | 'team.consentGroupCancel'
  | 'team.consentGroupGo'
  | 'team.consentGroupDone'
  | 'team.consentKind.blueprint'
  | 'team.consentKind.issue'
  | 'team.consentKind.router-rules'
  | 'team.consentKind.member-rules'

/** Simplified Chinese dictionary. */
export const zh: Record<A2aNetKey, string> = {
  'team.addFiles': '添加文件',
  'team.removeFile': '移除 {name}',
  'team.fileTooBig': '{name} 超过 64 MB，发不了',
  'team.tooManyFiles': '一次最多 {max} 个文件',
  'team.dropHint': '也可以把多个文件一起拖到这里',
  'team.cardFiles': '卡上的文件',
  'team.noFileTarget': '这张卡的团队没有画布地址，不能附文件',
  'team.noFolders': '不能拖入文件夹，请选择里面的文件',
  'team.sentRemote': '已发给 {team}，由对方团队按自己的规则决定。发送者是 {sender}；回执显示在下面，不进入会话',
  'team.sentList': '发往其他实例的需求',
  'team.sentWaiting': '等待对方回执',
  'team.sentUnverified': '未核实：发回这条的不是这项任务的对方',
  'team.sentQuestion': '对方提问：{question}',
  'team.remoteHint': '这支团队在其他实例上：这条消息算当前会话发的，不算你本人。对方要把这个会话列入名单，并开 auto 和对应规则，才会开单。',
  'team.remoteBadge': '跨实例',
  'team.charCount': '{used} / {max}',
  'team.decisions': '待决策',
  'team.decisionsGuide': '各团队等你拍板的事，附推荐选项',
  'team.noDecisions': '现在没有等你决定的事。',
  'team.decisionsDenied': '这个页面没有权限读取待决策（这台 DSH 设了控制密钥）。待决策没有消失，请到 A2A 工作台的「团队」页处理。',
  'team.decisionsUnreadable': '暂时读不到待决策，这不代表没有等你决定的事；稍后会自动重试。',
  'team.decisionsStale': '下面是上次读到的内容，可能已过期。',
  'team.recommended': '推荐',
  'team.approve': '批准推荐',
  'team.confirmChoice': '确认选择',
  'team.decisionNote': '补充说明（可选）',
  'team.decisionWrite': '写下你的决定',
  'team.fromRouter': '总工提出',
  'team.fromObserver': '观察者提出',
  'team.fromMember': '成员提问',
  'team.fromHealth': '健康自检',
  'team.autoApproved': '已自动采纳「{option}」：{minutes} 分钟内没有人处理，宿主已于 {at} 按你的设置采纳推荐项（不是你本人的决定）。仍可改判。',
  'team.autoAcked': '知道了（超时自动）：{minutes} 分钟内没有人处理，宿主已于 {at} 按「知道了」结卡。仍可改判。',
  'team.fromTool': '工具申请',
  'team.fromOutbound': '对外请求',
  'team.fromSender': '名单外的需求',
  'team.fromStaffing': '编制变更',
  'team.healthTitle': '团队有 {count} 个问题',
  'team.healthMore': '另有 {count} 个问题，请打开团队页查看全部',
  'team.healthRouter': '总工会话 {session} 没有加载，也叫不醒（例如已离开网络、会话记录不在了，或日志太大），需求送不到它：让它重新入网，或给团队换一个总工',
  'team.healthRouterFailed': '总工会话 {session} 上一回合失败（{detail}），需求在等它判断；常见原因是模型额度用完或服务中断',
  'team.healthHostPackageMismatch': '宿主包 {pkg} 启动位置的磁盘版本与运行中宿主不一致（{detail}），可能导致 run_code 报 bootstrap protocol mismatch；只读检测不会自动回装，请按回装命令对齐版本',
  'team.healthCodeModeOffSeat': '成员会话 {session} 最近一次请求用的是原生工具（{detail}），而它的预设本该带 code mode。原因看宿主日志里以 superagent: 开头的警告（optional PTC activation skipped、waiting for a compatible provider 等），见 docs/design/superagent-ptc-activation.md；它下一次请求带上 run_code 后，这一行自动消失',
  'team.healthCodeModeOffSeatMode': '本团队 {count} 个预设本该带 code mode 的席位，最近一次请求用的是原生工具（{detail}）。这一版宿主（DSH 0.2.1）的工具按宿主配置里 tools 行的 mode 给所有会话呈现工具，默认是 native。推荐换到 DSH 0.2.2 或 0.3.0：本插件在那里只给成员、办公模式成员和观察者开 code mode，宿主要有相容的 PTC runtime。tools 行设成 ptc 会让总工、组队顾问在内的所有会话都换成 code mode，没有 PTC runtime 时这些会话建不出请求。见 docs/design/superagent-ptc-activation.md；这些席位下一次请求都带上 run_code 后，这一行自动消失',
  'team.healthCodeModeOff': '团队席位用的是原生工具，code mode 没开：宿主的工具服务没有本插件认得的 code mode 接口（{detail}）。换装支持这一版宿主的 a2a-net，或换回本插件支持的宿主（DSH 0.2.2 的 setExecutor、0.3.0 的 setRoot，见 docs/guides/a2a-ptc.md）',
  'team.healthSessionLogOversized': '会话 {session} 日志过大（{detail}），长期加载会推高宿主 V8 堆内存并引发 OOM',
  'team.healthSessionLogTotalOversized': '宿主已加载会话日志总量过高（{detail}），多个中型长活会话叠加会推高宿主 V8 堆内存并引发 OOM',
  'team.healthOrphanSubprocess': '已退出的宿主 {hosts} 遗留了 {count} 个 run_code 子进程 scope（{detail}）；只读检测不会自动清理，请确认无会话在用后人工处理',
  'team.healthMcpNoSeat': '团队 MCP 服务器 {server} 还用不了：团队里还没有带席位 id 的成员，市场只给名册里的席位发令牌',
  'team.healthMcpUnavailable': '团队 MCP 服务器 {server} 换不到席位令牌，成员对它的调用会失败（详情见团队页健康）',
  'team.healthExtraToolMissingServer': 'extraTools 引用的 MCP 服务器 {server} 没有已注册工具（{detail}）；配置与连接状态未知，请核对 DSH MCP 设置及工具发现状态',
  'team.healthExtraToolScope': 'extraTools 工具 {tool} 已注册但不在成员会话作用域（{detail}）；请核对会话工具绑定',
  'team.healthExtraToolUnknownScope': 'extraTools 工具 {tool} 的会话作用域未知，尚未确认为生效（{detail}）；请加载会话后核验',
  'team.healthExtraToolRegistryUnavailable': 'extraTools 工具 {tool} 尚未确认生效：宿主工具注册表不可用（{detail}）；请核对工具发现并重新读取团队状态，MCP 配置与连接状态未知',
  'team.healthExtraToolPolicy': 'extraTools 工具 {tool} 被现有角色或团队策略拒绝（{detail}）；请核对配置中的工具名',
  'team.healthExtraToolMissingTeamServer': 'extraTools 引用了未配置的团队 MCP 服务器 {server}（{detail}）；请在团队设置的 mcp 列表添加该服务器或改用已注册的工具名',
  'team.healthExtraToolNotRegistered': 'extraTools 中的工具 {tool} 未在宿主注册（{detail}）；请核对已注册的工具公开名',
  'team.healthMember': '成员会话 {session} 没有加载，也叫不醒（例如已离开网络、会话记录不在了，或日志太大），工单派不给它：让它重新入网，或请总工改派',
  'team.healthWakeRefused': '会话 {session} 睡着，来活时唤醒失败（{detail}），它的活可能还在等。失败 10 分钟后的下一次交接会再试：内存类原因要等宿主内存回落，单是它的日志就超过上限的，要请属主调大 wakeMemoryBudgetMiB 或宿主的堆；派给成员的活，也可以请总工改派给已加载的成员',
  'team.healthReplyUndelivered': '给 {session} 的 {count} 条请求回复尚未送达，会话未加载或远端未接收，系统会继续重试',
  'team.healthQuiet': '工单「{title}」已经 {minutes} 分钟没有动静',
  'team.healthDeliverableConflict': '拆分工单「{title}」的各子单声明的交付在结果、收件方或成员上不一致（{detail}），要总工整合：总工用 superagent_reply 发最终结果（purpose 为 result，带这张工单的 ticket_id 和整合后的 deliverable）；各子单出自同一成员时，交付表记下整合后的交付{archive}',
  'team.healthDeliverableConflictArchive': '。父单结束满保留期（superagentStateKeepDays，默认 2 天）后会归档，约 {at} 起，整合要在这之前做',
  'team.healthQueued': '{count} 张工单排队超过 {minutes} 分钟（最久的是「{title}」）：{why}',
  'team.healthQueuedBusy': '在等成员 {session}，它手上的工单没结束；可让总工改派给空闲成员',
  'team.healthQueuedAbsent': '在等成员 {session}，它已不在团队里；请总工改派',
  'team.healthQueuedNoRepo': '只能派给负责仓库 {repo} 的成员，团队里没有这样的成员',
  'team.healthQueuedExcluded': '可派的成员都被排除了（属主在凭据审计卡上停掉了 {session} 的这项工作）；请加成员或手动处理',
  'team.healthQueuedRepoBusy': '只能派给负责仓库 {repo} 的成员，他们都在忙',
  'team.healthQueuedCap': '团队已到同时运行的上限',
  'team.healthQueuedRefused': '派给成员 {session} 时被拒绝，还在重试；看看这个成员的会话或它所在主机是否接收',
  'team.healthQueuedStalled': '有空闲成员，但这些工单一直没派出去，原因不明；可请总工改派',
  'team.healthQueuedAllBusy': '所有成员都在忙',
  'team.decisionsCount': '待你决定（{count}）',
  'team.approverDecision': '审批人代决 · {name} · {at} · {option} · {state}',
  'team.observerDecision': '观察者代决 · {name} · {at} · {option} · {state}',
  'team.observerCorrect': '记录改判，不撤回原动作',
  'team.observerCorrection': '属主改判：{option}',
  'team.observerState.pending': '待处理',
  'team.observerState.attempting': '执行中',
  'team.observerState.applied': '已应用',
  'team.observerState.failed': '未应用',
  'team.observerState.unknown': '结果未知',
  'team.needsInput': '需你填写',
  'team.countNeedsInput': '需填写 {count}',
  'team.countDirect': '可直接定 {count}',
  'team.inputNoFileTarget': '这个选项要附文件，但团队没有绑定画布，现在附不了',
  'team.tab': '团队',
  'team.guide': '处理团队等你决定的事，或给团队提需求，不用离开当前对话',
  'team.pick': '团队',
  'team.request': '需求',
  'team.placeholder': '写清要做什么、为什么。Ctrl/⌘ + Enter 发送',
  'team.send': '提交',
  'team.sending': '提交中…',
  'team.sent': '已提交给 {team}，等总工决定',
  'team.failed': '没有提交成功：{reason}',
  'team.none': '这台 DSH 还没有能接需求的团队。先在 A2A 工作台建队，绑定总工。',
  'team.denied': '这台 DSH 设了控制密钥，这个页面没有权限读取团队。请到 A2A 工作台的「团队」页提交。',
  'team.unreadable': '暂时读不到团队，会自动再试。',
  'team.loading': '正在读取团队…',
  'team.open': '打开团队页',
  'team.consentTitle': '待你确认执行（{count}）',
  'team.consentApprove': '同意执行',
  'team.consentReject': '拒绝',
  'team.consentHash': '内容哈希：{hash}',
  'team.consentGroup': '会话 {session}：{count} 项待确认',
  'team.consentApproveGroup': '逐项同意本组 {count} 项…',
  'team.consentGroupConfirm': '确认逐项同意以下 {count} 项（每项按各自的内容哈希提交，只含这里列出的）',
  'team.consentGroupCancel': '取消',
  'team.consentGroupGo': '同意这 {count} 项',
  'team.consentGroupDone': '本组 {ok} 项已同意，{failed} 项未成功',
  'team.consentKind.blueprint': '蓝图执行',
  'team.consentKind.issue': '提报 Issue',
  'team.consentKind.router-rules': '总工规则',
  'team.consentKind.member-rules': '成员规则',
  'a2a.label': 'A2A 网络',
  'a2a.title': 'A2A 网络动态',
  'a2a.activity': '最近动态',
  'a2a.activityEmpty': '暂无网络动态——加入网络即可开始协作',
  'a2a.inFlight': '进行中的路由',
  'a2a.inFlightStale': '等待回执超时（对端处理慢或回执丢失）；180 秒后自动解除并按已送达处理',
  'a2a.tasks': '欠回执的异步任务',
  'a2a.tasksNote': '异步欠账分三段：未决（等回执）→ 死信（超期自动标注，目标恢复后仍可补回执结算）→ 归档（结算留痕不蒸发）',
  'a2a.tasksStale': '对话式已送达未答（非欠账，24h 自动死信）',
  'a2a.taskCancel': '撤回',
  'a2a.taskCancelling': '撤回中…',
  'a2a.taskCancelledRemoved': '对方还没读，拿掉了',
  'a2a.taskCancelledSteered': '对方已经在做，叫它停了',
  'a2a.taskCancelledUnreachable': '对方那台联系不上',
  'a2a.taskCancelledSettled': '这条已经了结了',
  'a2a.jump': '点击跳转到该会话',
  'a2a.stageTitle': 'A2A 工作台（目录 · 台账 · 活动 · 规划）',
  'a2a.stageWorkbench': '打开工作台',
  'link.archived': '这个会话已归档：在会话列表里筛选已归档会话，可以找到它',
  'link.missing': '这台宿主上没有这个会话',
}

/** English dictionary. */
export const en: Record<A2aNetKey, string> = {
  'team.addFiles': 'Add files',
  'team.removeFile': 'Remove {name}',
  'team.fileTooBig': '{name} is over 64 MB and cannot be sent',
  'team.tooManyFiles': 'At most {max} files at a time',
  'team.dropHint': 'Or drag several files here at once',
  'team.cardFiles': 'Files on this card',
  'team.noFileTarget': 'this card\'s team has no canvas address to send files to',
  'team.noFolders': 'Folders cannot be added. Choose the files inside',
  'team.sentRemote': 'Sent to {team}, whose own rules decide. The sender is {sender}; receipts show below, not in the conversation',
  'team.sentList': 'Requests to other instances',
  'team.sentWaiting': 'Waiting for the team\'s receipt',
  'team.sentUnverified': 'Unverified: this came from someone other than the task\'s team',
  'team.sentQuestion': 'The team asks: {question}',
  'team.remoteHint': 'This team is on another instance. The message counts as this session\'s, not yours. That team opens a ticket only if it lists this session and runs auto with a matching rule.',
  'team.remoteBadge': 'Remote',
  'team.charCount': '{used} / {max}',
  'team.decisions': 'Decisions',
  'team.decisionsGuide': 'What your teams need you to decide, each with a recommendation',
  'team.noDecisions': 'Nothing is waiting for your decision.',
  'team.decisionsDenied': 'This page cannot read the decisions (this DSH has a control key). They are still waiting: open the Team page of the A2A workbench.',
  'team.decisionsUnreadable': 'The decisions cannot be read right now. That does not mean none is waiting; this tries again shortly.',
  'team.decisionsStale': 'Below is what was read last; it may be out of date.',
  'team.recommended': 'Recommended',
  'team.approve': 'Approve recommendation',
  'team.confirmChoice': 'Confirm choice',
  'team.decisionNote': 'Add a note (optional)',
  'team.decisionWrite': 'Write your decision',
  'team.fromRouter': 'From the router',
  'team.fromObserver': 'From an observer',
  'team.fromMember': 'From a member',
  'team.fromHealth': 'Health check',
  'team.autoApproved': 'Taken automatically: 「{option}」. Nobody decided within {minutes} minutes, so the host took the recommendation at {at} on your setting (not your own decision). You can still decide it.',
  'team.autoAcked': 'Acknowledged (timed out): nobody decided within {minutes} minutes, so the host closed it as 「知道了」 at {at}. You can still decide it.',
  'team.fromTool': 'Tool request',
  'team.fromOutbound': 'Outbound request',
  'team.fromSender': 'Request from an unlisted sender',
  'team.fromStaffing': 'Staffing change',
  'team.healthTitle': 'The team has {count} problem(s)',
  'team.healthMore': '+{count} more problem(s) — open the team page to see all',
  'team.healthRouter': 'Router session {session} is not loaded and cannot be woken (for example, it left the network, its log is gone, or its log is too large), so requests cannot reach it. Have it join again, or give the team another router',
  'team.healthRouterFailed': 'Router session {session}\'s last turn failed ({detail}); requests wait for its judgement. A used-up model quota or an outage is the usual cause',
  'team.healthHostPackageMismatch': 'Host package {pkg} at its launch path on disk disagrees with the running host ({detail}), which can make run_code fail with bootstrap protocol mismatch; read-only check never auto-reinstalls',
  'team.healthCodeModeOffSeat': 'Member session {session} used native tools on its latest request ({detail}), though its preset carries code mode. For the cause, see the host log warnings that start with superagent: (optional PTC activation skipped, waiting for a compatible provider, and so on) and docs/design/superagent-ptc-activation.md. The row clears when that session next sends a request with run_code',
  'team.healthCodeModeOffSeatMode': '{count} seat(s) of this team whose presets carry code mode used native tools on their latest request ({detail}). The tools of this host (DSH 0.2.1) present tools to every session by the mode field on the tools row of the host config, native by default. Move to DSH 0.2.2 or 0.3.0, where this plugin turns code mode on for members, member-work seats and observers only, given a compatible PTC runtime. Setting the tools row to ptc switches every session to code mode, the router and builder included, and without a PTC runtime those sessions cannot build a request. See docs/design/superagent-ptc-activation.md. The row clears when each of those seats next sends a request with run_code',
  'team.healthCodeModeOff': 'Team members use native tools and code mode is off: the host\'s tools offer no code-mode API this plugin knows ({detail}). Install an a2a-net that supports this host, or go back to a DSH this plugin supports (0.2.2 with setExecutor, 0.3.0 with setRoot; see docs/guides/a2a-ptc.md)',
  'team.healthSessionLogOversized': 'Session {session} log is oversized ({detail}); keeping large logs loaded grows V8 heap toward OOM',
  'team.healthSessionLogTotalOversized': 'Combined loaded session logs are oversized ({detail}); multiple medium live sessions together grow V8 heap toward OOM',
  'team.healthOrphanSubprocess': 'Exited host {hosts} left {count} run_code subprocess scope(s) behind ({detail}); read-only check never cleans up, confirm no session uses them and handle by hand',
  'team.healthMcpNoSeat': 'Team MCP server {server} is not usable yet: no team member has a seat id, and the market issues tokens only to seats in the roster',
  'team.healthMcpUnavailable': 'Team MCP server {server}: no seat token can be had, so members\' calls to it fail (details in the team health)',
  'team.healthExtraToolMissingServer': 'extraTools MCP server {server} has no registered tools ({detail}); configuration and connection state are unknown; check DSH MCP settings and tool discovery',
  'team.healthExtraToolScope': 'extraTools entry {tool} is registered but outside the member session scope ({detail}); check session tool bindings',
  'team.healthExtraToolUnknownScope': 'extraTools entry {tool} has unknown session scope and is not confirmed effective ({detail}); load the session to verify',
  'team.healthExtraToolRegistryUnavailable': 'extraTools entry {tool} is not confirmed effective: the host tool registry is unavailable ({detail}); check tool discovery and read team state again; MCP configuration and connection state are unknown',
  'team.healthExtraToolPolicy': 'extraTools entry {tool} is refused by existing role or team policy ({detail}); check the configured tool name',
  'team.healthExtraToolMissingTeamServer': 'extraTools references unconfigured team MCP server {server} ({detail}); configure it in team settings -> mcp or use a registered public tool name',
  'team.healthExtraToolNotRegistered': 'extraTools entry {tool} is not registered on this host ({detail}); check the registered public tool name',
  'team.healthMember': 'Member session {session} is not loaded and cannot be woken (for example, it left the network, its log is gone, or its log is too large), so tickets cannot reach it. Have it join again, or ask the router to reassign',
  'team.healthWakeRefused': 'Session {session} is asleep, and waking it for work failed ({detail}), so its work may still be waiting. The next handover at least 10 minutes after the failure tries again: for a memory reason it needs host memory to fall first, and one whose log alone is over the limit needs the owner to raise wakeMemoryBudgetMiB or give the host a larger heap. You can also ask the router to reassign a member\'s work to a loaded member',
  'team.healthReplyUndelivered': '{count} request reply(ies) to {session} have not been delivered yet; the session is not loaded or its host did not accept them, and the host will keep retrying',
  'team.healthQuiet': 'Ticket “{title}” has had no activity for {minutes} minutes',
  'team.healthDeliverableConflict': 'The parts of split ticket “{title}” declared deliverables that differ in result, recipient or member ({detail}): the router integrates them by sending the final result with superagent_reply (purpose result, with this ticket\'s ticket_id and the integrated deliverable), and the deliverables table records it when every part came from one member{archive}',
  'team.healthDeliverableConflictArchive': '. The router has to integrate them before state retention archives the parent, from about {at} (superagentStateKeepDays, 2 days by default, after the parent ended)',
  'team.healthQueued': '{count} ticket(s) queued for over {minutes} minutes (oldest: “{title}”): {why}',
  'team.healthQueuedBusy': 'waiting for member {session}, whose current ticket has not ended; the router can reassign to an idle member',
  'team.healthQueuedAbsent': 'waiting for member {session}, who is no longer on the team; ask the router to reassign',
  'team.healthQueuedNoRepo': 'only members working in {repo} can take them, and the team has none',
  'team.healthQueuedExcluded': 'every member who could take them is excluded (the owner took this work off {session} on a credential card); add a member or handle it by hand',
  'team.healthQueuedRepoBusy': 'only members working in {repo} can take them, and they are all busy',
  'team.healthQueuedCap': 'the team is at its limit of tickets running at once',
  'team.healthQueuedRefused': 'delivery to member {session} was refused and is being retried; check that member\'s session or its host',
  'team.healthQueuedStalled': 'a member is free, yet these tickets have not gone out; the cause is not known, the router can reassign',
  'team.healthQueuedAllBusy': 'every member is busy',
  'team.decisionsCount': 'Waiting for your decision ({count})',
  'team.approverDecision': 'Approver decision · {name} · {at} · {option} · {state}',
  'team.observerDecision': 'Observer decision · {name} · {at} · {option} · {state}',
  'team.observerCorrect': 'Record correction without undoing the original action',
  'team.observerCorrection': 'Owner correction: {option}',
  'team.observerState.pending': 'Pending',
  'team.observerState.attempting': 'Applying',
  'team.observerState.applied': 'Recorded',
  'team.observerState.failed': 'Could not apply',
  'team.observerState.unknown': 'Outcome unknown',
  'team.needsInput': 'Needs your input',
  'team.countNeedsInput': 'Need input: {count}',
  'team.countDirect': 'Can decide directly: {count}',
  'team.inputNoFileTarget': 'This option needs a file, but the team has no canvas to send it to',
  'team.tab': 'Team',
  'team.guide': 'Decide what your teams wait for, or send them a request, without leaving this conversation',
  'team.pick': 'Team',
  'team.request': 'Request',
  'team.placeholder': 'What needs doing, and why. Ctrl/⌘ + Enter to send',
  'team.send': 'Send',
  'team.sending': 'Sending…',
  'team.sent': 'Sent to {team}. Waiting for the router to decide',
  'team.failed': 'Not sent: {reason}',
  'team.none': 'This DSH has no team that can take a request yet. Compose one in the A2A workbench and bind its router.',
  'team.denied': 'This DSH has a control key, and this page cannot read its teams. Send the request from the Team page of the A2A workbench.',
  'team.unreadable': 'The teams cannot be read right now. This tries again by itself.',
  'team.loading': 'Reading the teams…',
  'team.open': 'Open the team page',
  'team.consentTitle': 'Pending owner confirmations ({count})',
  'team.consentApprove': 'Approve execution',
  'team.consentReject': 'Reject',
  'team.consentHash': 'Content hash: {hash}',
  'team.consentGroup': 'Session {session}: {count} pending',
  'team.consentApproveGroup': 'Approve these {count} one by one…',
  'team.consentGroupConfirm': 'Confirm approving the {count} items below (each is sent with its own content hash; only the items listed here)',
  'team.consentGroupCancel': 'Cancel',
  'team.consentGroupGo': 'Approve these {count}',
  'team.consentGroupDone': '{ok} approved in this group, {failed} not',
  'team.consentKind.blueprint': 'Blueprint apply',
  'team.consentKind.issue': 'File issue',
  'team.consentKind.router-rules': 'Router rules',
  'team.consentKind.member-rules': 'Member rules',
  'a2a.label': 'A2A network',
  'a2a.title': 'A2A network activity',
  'a2a.activity': 'Recent activity',
  'a2a.activityEmpty': 'No network activity yet — join sessions to the network to start collaborating',
  'a2a.inFlight': 'Routes in flight',
  'a2a.inFlightStale': 'Reply wait past 120s (slow or lost receipt); auto-releases as delivered at 180s',
  'a2a.tasks': 'Owed receipts',
  'a2a.tasksNote': 'Async debts in three tiers: pending (awaiting receipt) → dead-lettered (auto-flagged past the stale TTL; a revived target can still settle late) → archived (settled records kept for audit)',
  'a2a.tasksStale': 'Delivered conversationally, no formal receipt (not debt; auto-dead-letters at the TTL)',
  'a2a.taskCancel': 'Cancel',
  'a2a.taskCancelling': 'Cancelling…',
  'a2a.taskCancelledRemoved': 'Removed before read',
  'a2a.taskCancelledSteered': 'Already running; stop sent',
  'a2a.taskCancelledUnreachable': 'Peer unreachable',
  'a2a.taskCancelledSettled': 'Already settled',
  'a2a.jump': 'Click to open this session',
  'a2a.stageTitle': 'A2A workbench (directory · ledger · activity · plan)',
  'a2a.stageWorkbench': 'Open workbench',
  'link.archived': 'This session is archived: filter the list of sessions for archived ones to find it',
  'link.missing': 'There is no such session on this host',
}
