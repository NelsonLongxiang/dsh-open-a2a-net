/**
 * superagent: the team page search over one team's records (moved out of host/index.ts for the #570 line ratchet).
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/search
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { Engine, UserError, reasonText, ticketStage, type Assessor, type Candidate, type Outbox, type Reason, type Ticket, type Trigger, type ReceiveResult } from '../upstream/dsh-superagent/src/core/index.ts'
import { JsonRepositories, type StoredMessage } from './store.ts'
import { A2aSource } from './a2a-source.ts'
import { MemberExecutor, transientError, type MemberTurn, type PrepareRunner } from './executor.ts'
import { ReviewRequests } from './review-requests.ts'
import { RuleChanges, memberScope, type RuleScope } from './rule-changes.ts'
import { SettingsHistory } from './settings-history.ts'
import { HealthReminders, HEALTH_TICK_MS, type HealthProblem } from './health-reminders.ts'
import { DECISION_FILES_MAX, DecisionBook, oneClick, parseDecision, ticketCardId, type DecisionFile, type DecisionSpec, type StoredCard } from './decisions.ts'
import { parseFileRef } from '../../blob-store.ts'
import { GITHUB_SOURCE, PrFollower, defaultGh, parsePullRequest, type GhRun } from './pr-follow.ts'
import { IssueSource } from './github-issues.ts'
import type { ReportState } from '../upstream/dsh-superagent/src/core/index.ts'
import { MEMBER_PRESET, OBSERVER_PRESET, ROUTER_PRESET, type Role } from './role-tools.ts'
import { CLI_HANDLE_RE } from '../../cli-deposit.ts'
import { DEFAULT_SETTINGS, WORKBENCH_CLI, WORKBENCH_OWNER, OBSERVER_OPEN_MAX, PROMPT_MAX, observerActor, observerOfActor, parseSettings, parseStoredSettings, policyEffects, policyVersion, teamPolicy, teamScope, type RemoteMember, type TeamSettings } from './policy.ts'
import { agentLedEnd, clip, TEXT_CAP, presetRefusal, notTakenText, OTHER_TICKETS_SHOWN, ORIGIN_LINE_NOTE, OBSERVER_LINE, candidateCard, YGL_WRITE, YGL_CARD_LINES } from './cards.ts'
import type { SuperagentHostDeps, PersonMessage, WorkbenchVia } from './deps.ts'

/**
 * The team page's 搜索 (upstream's search): a person looks for a request, a thread, a ticket, or a decision card by
 * words, an id, a link or a #number. This team's records only (the page names the team it is showing).
 * @param query - what the person typed, already trimmed.
 * @param decisions - optional decision book so team search also finds decision cards and supersede lineage (#1125).
 * @returns the matching items, newest activity first, at most 30.
 */
export function searchTeam(store: JsonRepositories, query: string, decisions?: DecisionBook): Record<string, unknown> {
  const q = query.trim()
  if (q === '') return { ok: true, results: [] }
  if (q.length > 200) return { ok: false, code: 'query', error: 'the search text is at most 200 characters' }
  const needle = q.toLowerCase()
  // #tail: a ticket id's short tail (the ids are hex), as a person reads them off a card; either case.
  const hash = /^#([0-9a-fA-F]{1,8})$/.exec(q)?.[1]?.toLowerCase()
  const has = (...texts: ReadonlyArray<string | undefined>): boolean => texts.some(text => text !== undefined && text.toLowerCase().includes(needle))
  const results: Array<Record<string, unknown>> = []
  const push = (kind: 'request' | 'thread' | 'ticket' | 'card', id: string, title: string, at: string | undefined, extra: Record<string, unknown>): void => {
    if (results.length >= 30 || results.some(row => row.kind === kind && row.id === id)) return
    results.push({ kind, id, title, ...(at !== undefined ? { at } : {}), ...extra })
  }
  const matchedTickets = store.tickets.where((ticket) => {
    const thread = ticket.channels[0]?.thread
    const numbered = hash !== undefined && ticket.id.endsWith(hash)
    return numbered || has(ticket.id, ticket.title, ticket.mandate?.scope, ticket.attention?.question, thread)
  }, 30)
  for (const ticket of matchedTickets) {
    const thread = ticket.channels[0]?.thread
    push('ticket', ticket.id, ticket.title, ticket.updatedAt, { stage: ticket.ended !== undefined ? 'ended' : ticketStage(ticket).stage, thread })
  }
  if (decisions !== undefined && results.length < 30) {
    const cards = decisions.list()
    for (let i = cards.length - 1; i >= 0 && results.length < 30; i -= 1) {
      const card = cards[i]!
      const numbered = hash !== undefined && card.id.toLowerCase().endsWith(hash)
      if (!numbered && !has(card.id, card.supersedes, card.supersededBy?.cardId, card.supersededBy?.reason, card.question, card.reason, card.decided?.text, card.withdrawn?.reason, card.relatedTicketId, card.ticketId)) continue
      const state = card.supersededBy !== undefined ? 'superseded'
        : card.withdrawn !== undefined ? 'withdrawn'
        : card.decided !== undefined ? 'decided'
        : 'open'
      const at = card.supersededBy?.at ?? card.withdrawn?.at ?? card.decided?.at ?? card.at
      const ticket = card.relatedTicketId ?? card.ticketId
      push('card', card.id, clip(card.question, 120), at, {
        state,
        source: card.source,
        ...(card.supersededBy !== undefined ? { supersededBy: card.supersededBy.cardId } : {}),
        ...(card.supersedes !== undefined ? { supersedes: card.supersedes } : {}),
        ...(card.decided !== undefined ? { decided: card.decided.text.split('\n')[0] } : {}),
        ...(ticket !== undefined ? { ticket } : {}),
      })
    }
  }
  const ticketIdForThread = (threadId: string): string | undefined => store.tickets.findNewestId(t => t.channels.some(c => c.thread === threadId))
  const threads = results.length < 30 ? store.threads.list() : []
  if (results.length < 30) {
    for (const thread of threads) {
      if (results.length >= 30) break
      const texts = [...new Set([...thread.pending, ...(thread.evaluating?.triggerIds ?? []), ...store.decisions.byThread(thread.key).flatMap(d => d.triggerIds)])]
        .map(id => store.triggers.get(id)).filter((t): t is Trigger => t !== undefined)
      const hit = texts.find(t => has(t.id, t.text))
      if (hit === undefined && !has(thread.key, thread.ref.id)) continue
      const text = hit?.text ?? store.triggers.get(thread.pending[0] ?? '')?.text ?? ''
      push('request', thread.ref.id, clip(text, 120), thread.lastAt ?? thread.createdAt, { key: thread.key, ticket: ticketIdForThread(thread.ref.id) })
    }
  }
  // A trigger id the person pasted: name the thread it belongs to (the trigger list itself is not enumerable).
  const byTrigger = /^wb-[0-9a-f-]{36}$/.test(q) || /^\d+$/.test(q) ? q : undefined
  if (byTrigger !== undefined && results.length < 30) {
    for (const thread of threads) {
      if (results.length >= 30) break
      const ids = [...new Set([...thread.pending, ...(thread.evaluating?.triggerIds ?? []), ...store.decisions.byThread(thread.key).flatMap(d => d.triggerIds)])]
      if (ids.includes(byTrigger) && !results.some(row => row.id === thread.ref.id)) {
        const text = store.triggers.get(byTrigger)?.text ?? ''
        push('request', thread.ref.id, clip(text, 120), thread.lastAt ?? thread.createdAt, { key: thread.key, ticket: ticketIdForThread(thread.ref.id) })
      }
    }
  }
  results.sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')))
  return { ok: true, results: results.slice(0, 30) }
}
