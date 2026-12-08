/**
 * #1281: whether a report's summary speaks of the ticket it is filed on. Asked only about a ready from a seat that took
 * an owner-side prompt outside this ticket while holding it, so it errs towards yes: the ticket's id, one of the numbers
 * the ticket names, or one of the words of its title and scope is enough, and a ticket with nothing to compare is not asked.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/report-subject
 */

/** Words and pairs of characters that most reports carry whatever they are about. */
const COMMON = new Set([
  'this', 'that', 'with', 'from', 'into', 'when', 'then', 'have', 'been', 'will', 'also', 'ticket', 'report', 'done', 'ready', 'test', 'tests', 'docs', 'feat', 'chore', 'merge', 'merged', 'pass', 'fail', 'work', 'main', 'next', 'head', 'base', 'pull', 'request', 'issue', 'http', 'https', 'github', 'draft', 'verify', 'update', 'check',
  '完成', '验证', '修复', '问题', '处理', '工单', '用例', '测试', '更新', '检查', '核查', '报告', '结果', '回报', '增加', '支持', '实现', '通过', '失败', '现在', '已经', '本单', '一个', '一次', '进行', '相关', '需要', '内容', '情况', '目前', '没有', '可以', '提交', '合入', '分支', '评审', '复核', '派单', '团队', '成员', '宿主', '说明', '记录',
])

const numbers = (text: string): Set<string> => new Set([...text.matchAll(/(?:#|\/(?:pull|issues)\/)(\d{1,7})\b/g)].map(m => m[1]!))

function words(text: string): Set<string> {
  const out = new Set<string>()
  const lower = text.toLowerCase()
  for (const m of lower.matchAll(/[a-z][a-z0-9_-]{3,}/g)) out.add(m[0])
  for (const m of lower.matchAll(/\p{Script=Han}{2,}/gu)) for (let i = 0; i + 2 <= m[0].length; i++) out.add(m[0].slice(i, i + 2))
  for (const common of COMMON) out.delete(common)
  return out
}

/** What a ticket was asked as: its title and scope, and the messages and pull requests that reached it. */
export interface TicketFace { readonly named: readonly string[]; readonly referred: readonly string[] }

/**
 * Whether `text` plainly names the ticket: its id, or one of the numbers the ticket names. The title's words are not
 * enough here: this also decides whether an owner-side prompt is told it is not the ticket's.
 */
export function namesTicket(text: string, ticketId: string, about: TicketFace): boolean {
  if (text.toLowerCase().includes(ticketId.slice(0, 8).toLowerCase())) return true
  const asked = numbers([...about.named, ...about.referred].join('\n'))
  return [...numbers(text)].some(n => asked.has(n))
}

/** Whether `text` also names a number the ticket does not know: naming the ticket does not make such a line only its own. */
export function namesOtherNumbers(text: string, about: TicketFace): boolean {
  const asked = numbers([...about.named, ...about.referred].join('\n'))
  return [...numbers(text)].some(n => !asked.has(n))
}

/**
 * @param summary - the member's own words.
 * @param ticketId - the ticket reported on.
 * @param about - the ticket's face.
 */
export function speaksOfTicket(summary: string, ticketId: string, about: TicketFace): boolean {
  if (namesTicket(summary, ticketId, about)) return true
  const asked = numbers([...about.named, ...about.referred].join('\n'))
  const topic = words(about.named.join('\n'))
  if (asked.size === 0 && topic.size === 0) return true
  const said = summary.toLowerCase()
  return [...topic].some(word => said.includes(word))
}
