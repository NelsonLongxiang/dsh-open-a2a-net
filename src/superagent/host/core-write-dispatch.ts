/**
 * #909 Slice 3f (S3f) — remaining `s3-core` write/side-effect actions on the progressive-disclosure dispatcher:
 * `network/task-read` (`a2a_task_read`), `network/exposure` (`a2a_exposure`), `network/report` (`a2a_report`),
 * `builder/issue-propose` (`superagent_issue_propose`), and `builder/issue-file` (`superagent_issue_file`).
 *
 * Paired with wiring S3c (`file-dispatch.ts`: `file/fetch`, `file/grants`, `file/revoke`), this completes all 16
 * `s3-core` wave actions on `A2aToolDispatcher` behind `superagentProgressiveDisclosure` (default `false`).
 *
 * Each canonical action delegates directly to the already-registered legacy tool's `execute` under the same
 * capability id so legacy and root paths cannot drift apart; `ctx.signal` is forwarded untouched so cancellation
 * on `builder/issue-file` (and `file/fetch`) matches direct legacy calls identically. `peerContent` marking comes
 * strictly from `A2A_TOOL_MANIFEST` via the dispatcher (`network/task-read` is `remote-capable` -> `a2aPeerContent: true`;
 * the other four are `local`).
 *
 * Opt-in only behind `superagentProgressiveDisclosure` (default `false`).
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/core-write-dispatch
 */
import type { ActionHelpSpec, A2aToolDispatcher, DispatchCallerContext, EnrolledHandlerResult } from './tool-dispatch.ts'
import { resolveCanonicalAction } from './tool-manifest.ts'
import type { RegisteredLegacyTool } from './ticket-dispatch.ts'

export const CORE_WRITE_PILOT_ACTIONS = [
  ['network', 'task-read'],
  ['network', 'exposure'],
  ['network', 'report'],
  ['builder', 'issue-propose'],
  ['builder', 'issue-file'],
] as const
export type CoreWritePilotAction = typeof CORE_WRITE_PILOT_ACTIONS[number]
export type CoreWriteKey =
  | 'network/task-read'
  | 'network/exposure'
  | 'network/report'
  | 'builder/issue-propose'
  | 'builder/issue-file'

const str = { type: 'string' } as const

/** L2/L3 help per action: params mirror `src/tools/task-read.ts`, `src/tools/act.ts`, and `src/superagent/host/builder-tools.ts`. */
export const CORE_WRITE_ACTION_HELP: Readonly<Record<CoreWriteKey, ActionHelpSpec>> = Object.freeze({
  'network/task-read': Object.freeze({
    summary: 'Read the full original text of an inbound A2A task delivered to this session (kept 72h; counts as peer content).',
    requiredParams: ['task_id'],
    paramsSchema: {
      type: 'object',
      properties: { task_id: str },
      required: ['task_id'],
    },
    preconditions: ['Only the session the task was delivered to may read its body.'],
    sideEffects: 'Marks the inbound task delivery as consumed; result counts as peer content.',
    example: { task_id: 'direct-0123456789ab' },
  }),
  'network/exposure': Object.freeze({
    summary: 'Set this joined session\'s network exposure tier (linked floor or voluntary opt-up fleet).',
    requiredParams: ['tier'],
    paramsSchema: {
      type: 'object',
      properties: { tier: { type: 'string', enum: ['linked', 'fleet'] } },
      required: ['tier'],
    },
    preconditions: ['Session must be joined to the A2A network.'],
    sideEffects: 'Updates this session\'s persisted exposure tier.',
    example: { tier: 'linked' },
  }),
  'network/report': Object.freeze({
    summary: 'Report a one-way status message to this host\'s A2A reports ring (exempt from join gate; rate-limited 1/30s, <=4000 chars).',
    requiredParams: ['message'],
    paramsSchema: {
      type: 'object',
      properties: {
        message: str,
        level: { type: 'string', enum: ['info', 'warning', 'error'] },
        task: str,
      },
      required: ['message'],
    },
    sideEffects: 'Appends one report entry to this host\'s bounded reports ring.',
    example: { message: 'Worker session needs re-join.', level: 'warning' },
  }),
  'builder/issue-propose': Object.freeze({
    summary: 'Team builder only: draft a GitHub issue for a team-configured repository (sends nothing until owner approves and builder/issue-file runs).',
    requiredParams: ['repo', 'title', 'body'],
    paramsSchema: {
      type: 'object',
      properties: { repo: str, title: str, body: str },
      required: ['repo', 'title', 'body'],
    },
    preconditions: ['Team builder session only.', 'repo must be configured on a team on this host.'],
    sideEffects: 'Records an in-memory issue draft (and registers structured consent when enabled); sends nothing externally.',
    example: { repo: 'owner/repo', title: 'Short bug title', body: 'Steps to reproduce and expected behavior.' },
  }),
  'builder/issue-file': Object.freeze({
    summary: 'Team builder only: file your own drafted issue via host gh after owner approval in this session (or structured consent).',
    requiredParams: ['id'],
    paramsSchema: {
      type: 'object',
      properties: { id: str },
      required: ['id'],
    },
    preconditions: ['Team builder session only.', 'Owner must have approved the draft in this session (D10) or via structured consent.'],
    sideEffects: 'Creates a GitHub issue on the configured repository via host gh; each draft is filed at most once.',
    example: { id: 'is-01234567' },
  }),
})

/** The capability id each action resolves to on the closed manifest (never a hand-written tool name). */
export function coreWriteCapabilityId(domain: string, action: string): string {
  const entry = resolveCanonicalAction(domain, action)
  if (entry === undefined || !CORE_WRITE_PILOT_ACTIONS.some(([d, a]) => d === domain && a === action)) {
    throw new Error(`${domain}/${action} is not an S3f core-write action`)
  }
  return entry.capabilityId
}

function callerExec(ctx: DispatchCallerContext): { readonly agent?: { readonly id: unknown }; readonly signal?: AbortSignal } {
  const agent = ctx.agent !== undefined && typeof ctx.agent === 'object' && ctx.agent !== null
    ? ctx.agent as { readonly id: unknown }
    : (ctx.executorSession !== undefined ? { id: ctx.executorSession } : undefined)
  return {
    ...(agent !== undefined ? { agent } : {}),
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
  }
}

function wrap(key: CoreWriteKey, raw: unknown): EnrolledHandlerResult {
  const value = (raw !== null && typeof raw === 'object' ? raw : { ok: false, code: 'bad-result', error: 'the tool returned no object' }) as Record<string, unknown>
  const ok = value.ok === true
  const errorCode = !ok && typeof value.code === 'string' ? value.code : undefined
  return {
    ok,
    value,
    presentationMeta: { card: 'generic', title: key, kind: key === 'network/task-read' ? 'read' : 'other', rawInput: {} },
    // peerContent comes strictly from A2A_TOOL_MANIFEST via the dispatcher (`network/task-read` is remote-capable).
    ...(errorCode !== undefined ? { errorCode } : {}),
  }
}

/** Enroll the five remaining `s3-core` actions from already-registered legacy tools. */
export function enrollCoreWritePilot(
  dispatcher: A2aToolDispatcher,
  lookup: (capabilityId: string) => RegisteredLegacyTool | undefined,
): readonly CoreWriteKey[] {
  const enrolled: CoreWriteKey[] = []
  for (const [domain, action] of CORE_WRITE_PILOT_ACTIONS) {
    const key = `${domain}/${action}` as CoreWriteKey
    const capabilityId = coreWriteCapabilityId(domain, action)
    const tool = lookup(capabilityId)
    if (tool === undefined) continue
    dispatcher.enroll({
      capabilityId,
      help: CORE_WRITE_ACTION_HELP[key],
      execute: async (params, ctx) => wrap(key, await tool.execute({ ...params }, callerExec(ctx))),
    })
    enrolled.push(key)
  }
  return enrolled
}
