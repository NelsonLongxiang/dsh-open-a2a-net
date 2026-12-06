/**
 * #852 option D-2: tell the proposing session what the owner decided on its structured-consent proposal.
 *
 * Today the owner clicks 同意 on the confirmation card and then has to go to the session and say something so that it calls
 * `*_apply`; the typed words only trigger it. This note does that triggering. It is **not** consent: the gate still checks
 * the exact content hash when the tool is called, the note carries no credential and none of the proposal's text (only the
 * kind, the id, the first 12 characters of the hash and the decision), and delegates, agents and models still cannot decide.
 * A session that is not loaded, or a note that cannot be delivered, changes nothing about the decision: it stands.
 */
import { MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { ConsentDecision, ConsentKind, ConsentRecord } from './consent-gate.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** #852 D-2: the host tells a session what the owner decided on its proposal. Host-set only; never the owner's own words, never consent. */
    'consent-notice': { kind: 'consent-notice'; consentKind: string; proposalId: string; decision: string }
  }
}

/** The tool that carries each kind of proposal out. */
export const CONSENT_APPLY_TOOL: Readonly<Record<ConsentKind, string>> = {
  blueprint: 'superagent_blueprint_apply',
  issue: 'superagent_issue_file',
  'router-rules': 'superagent_rules_apply',
  'member-rules': 'a2a_member_rules_apply',
}

const clean = (text: string): string => text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim().slice(0, 80)

/** The note for one decision. Its id is fixed by the proposal and the decision, so a repeat is the same message. */
export function buildConsentNotice(record: Pick<ConsentRecord, 'kind' | 'proposalId' | 'contentHash'>, decision: ConsentDecision): UserMessage {
  const id = clean(record.proposalId)
  const sha = record.contentHash.slice(0, 12)
  const tool = CONSENT_APPLY_TOOL[record.kind]
  const text = decision === 'approve'
    ? `[宿主提示 · 属主已在界面批准 ${record.kind} ${id}（内容哈希 ${sha}）]\n这只是通知，不是确认：现在可以调用 ${tool}；宿主在执行时仍会核对内容哈希，内容变了就不会执行。你不需要再等属主说话。`
    : `[宿主提示 · 属主已在界面拒绝 ${record.kind} ${id}（内容哈希 ${sha}）]\n这只是通知：不要调用 ${tool} 执行它；需要的话，改好后重新提案。`
  return {
    id: MessageId(`consent-notice-${record.kind}-${id}-${decision}`),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'consent-notice', consentKind: record.kind, proposalId: id, decision },
  }
}

export type NoticeOutcome = 'delivered' | 'no-session' | 'failed'

/** Hand the note to the proposing session if it is loaded. Never throws and never alters the decision. */
export function deliverConsentNotice(
  agentOf: (session: string) => { followup(message: UserMessage): void } | undefined,
  record: Pick<ConsentRecord, 'kind' | 'proposalId' | 'contentHash' | 'session'>,
  decision: ConsentDecision,
  log: (message: string) => void,
): NoticeOutcome {
  let agent: ReturnType<typeof agentOf>
  try { agent = agentOf(record.session) } catch { agent = undefined }
  if (agent === undefined) { log(`consent notice for ${record.kind} ${record.proposalId} not delivered: session ${record.session} is not loaded`); return 'no-session' }
  try {
    agent.followup(buildConsentNotice(record, decision))
    return 'delivered'
  } catch (error) {
    log(`consent notice for ${record.kind} ${record.proposalId} not delivered: ${String((error as Error)?.message ?? error)}`)
    return 'failed'
  }
}
