/**
 * Sessions the host unloads for being idle: since when one sleeps, and why another does not (the state's `asleepSince`
 * and `awake`, #990). Work, or anything said to it, loads a sleeping one again; any other session that is not loaded
 * is cold.
 * @module nexus-stage/sleep
 */

export interface SleepFacts {
  readonly live?: boolean
  /** Since when it sleeps (ms). */
  readonly asleepSince?: number
  /** Why the host's last look, every five minutes, left it loaded; empty for one whose turn comes next. */
  readonly awake?: readonly string[]
}

const WHY: Readonly<Record<string, string>> = {
  busy: '正在干活',
  archived: '已归档',
  'below-threshold': '空闲还不够久',
  'queue-non-empty': '有消息在排队',
  'active-shell-jobs': '有命令在后台跑',
  'executor-background-jobs': '工单的后台任务在跑',
  materializing: '正在加载',
  unloading: '正在卸载',
  'unloads-stuck': '有两个会话一直卸不完，先不卸别的',
  'open-tickets': '手上有工单',
  'pending-outbox': '工单有消息没发出',
  'pending-decisions': '有决策卡在等',
  'subagent-running': '子代理在跑',
  'armed-release': '有定时投递在等',
  'open-in-page': '网页开着',
  'unsettled-tasks': '有任务没结清',
  'goal-active': '目标进行中',
  'wake-excluded': '设置里不让自动唤醒它',
  'wake-log-too-large': '日志太大，睡了叫不醒',
  'wake-heap-expansion': '日志太大，睡了叫不醒',
}

/** A code without words of its own is a reading that failed, or an unload that did; which one, the state says. */
const inWords = (code: string): string => WHY[code] ?? (code.startsWith('release-') ? '卸载没成' : code.endsWith('-unknown') ? '有状态读不出' : code)

export const asleep = (row: SleepFacts): boolean => row.live !== true && row.asleepSince !== undefined

/** One line on a local member's sleep; empty when the host said nothing about it (no member, an older host, cold). */
export function sleepLine(row: SleepFacts): string {
  if (asleep(row)) {
    const since = new Date(row.asleepSince!)
    const clock = [since.getHours(), since.getMinutes()].map(n => String(n).padStart(2, '0')).join(':')
    return `睡着（${since.getMonth() + 1}月${since.getDate()}日 ${clock} 起），有活或有人找就醒`
  }
  if (row.live !== true || row.awake === undefined) return ''
  return row.awake.length === 0 ? '空闲够久，轮到它就睡' : `上次查看没睡：${[...new Set(row.awake.map(inWords))].join('、')}`
}

/** The same line where only what stands out belongs: a sleeping member, and one idle long enough that something keeps awake. */
export function sleepNote(row: SleepFacts): string {
  return !asleep(row) && (row.awake ?? []).some(code => code === 'busy' || code === 'below-threshold') ? '' : sleepLine(row)
}
