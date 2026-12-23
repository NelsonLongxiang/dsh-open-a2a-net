/**
 * docs/design/superagent-builder.md TB2 (BS1): the team builder's read-only tools — the instance's organisation as an
 * inventory, and the built-in rule templates. Nothing here writes.
 *
 * The inventory is built field by field from what a builder needs to advise (teams, their router and members by seat,
 * presets, roles and intake rules with their revisions, root teams and their children, the sessions on no team, the
 * staffing ledger). It never carries anything in #626 W3's list: credentials, MCP servers, tool grants and blocks, bots,
 * the A2A allow-list, GitHub settings, file paths or system users — it copies only named fields, never a settings object.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/builder-tools
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { randomBytes } from 'node:crypto'
import { splitCanvasOwner } from '../../canvas-id.ts'
import { suggestAdmissionFixes, type AdmissionSuggestion } from '../../net-doctor.ts'
import type { VerifiedUnadmittedRow } from '../../verified-unadmitted.ts'
import { RULE_TEMPLATES } from './rule-templates.ts'
import { cleanName } from './health-reminders.ts'
import { consentPayloadHash, type StructuredConsentGate } from './consent-gate.ts'
import { ASSISTANT_PRESET } from './role-tools.ts'
import { networkEffect, type StaffingChange, type StaffingEntry, type StaffingExecutor } from './staffing.ts'
import { enrollBlueprintPilot, type BlueprintHandlers } from './blueprint-dispatch.ts'
import type { A2aToolDispatcher } from './tool-dispatch.ts'
import { legacyAliasDescription, type DescriptionAlias } from './tool-manifest.ts'

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

/** One team as the host knows it; the inventory picks the fields it may show. */
export interface InventoryTeam {
  readonly ref: string
  readonly settings: {
    readonly canvas?: string
    readonly router?: string
    readonly members: readonly string[]
    readonly observers: readonly string[]
    readonly approvers?: readonly string[]
    readonly sources?: { readonly a2a?: boolean }
    readonly progressOff?: boolean
    readonly decisionPush?: boolean
    readonly reviewer?: string
    readonly rules: ReadonlyArray<{ readonly name: string; readonly text: string; readonly enabled: boolean }>
    readonly dispatch: string
    readonly profiles: Readonly<Record<string, { readonly role?: string; readonly rules?: ReadonlyArray<{ readonly name: string; readonly text: string; readonly enabled?: boolean }> }>>
    readonly repos: Readonly<Record<string, string>>
    readonly acceptMode: string
  }
  readonly revisions: Readonly<Record<string, number>>
  readonly seatOf: (session: string) => string | undefined
  readonly children: ReadonlyArray<{ readonly ref: string; readonly slots: number }>
}

/** One plain (non-team) canvas on this host (#968 I1). */
export interface InventoryCanvas {
  readonly name: string
  readonly label?: string
  readonly members: ReadonlyArray<{ readonly ref: string; readonly kind: 'local' | 'remote' | 'cli'; readonly name?: string }>
}

export interface InventoryInput {
  readonly teams: readonly InventoryTeam[]
  /** Plain local canvases (non-team canvases) and their members (#968 I1). */
  readonly canvases?: readonly InventoryCanvas[]
  /** Joined local sessions (the builder picks members among those on no team). */
  readonly sessions: readonly string[]
  /** Unjoined live local sessions available for `session.join` (#968 I1). */
  readonly unjoinedSessions?: readonly string[]
  readonly nameOf: (session: string) => string
  readonly presetOf: (session: string) => string | undefined
  readonly seatNameOf?: (session: string) => string | undefined
  readonly titlePinnedOf?: (session: string) => boolean | undefined
  readonly staffing: ReadonlyArray<{ readonly id: string; readonly state: string; readonly source: string; readonly summary?: string; readonly at: string; readonly ops: ReadonlyArray<{ readonly op: string }> }>
}

const rulesOf = (rules: ReadonlyArray<{ name: string; text: string; enabled?: boolean }> | undefined): JsonValue => (rules ?? []).map(r => ({ name: r.name, text: r.text, enabled: r.enabled !== false }))

/** The builder's inventory (TB2, #968 I1): named fields only, nothing from W3. */
export function orgInventory(input: InventoryInput): { [key: string]: JsonValue } {
  // #861 review: names are shown to the builder; cleaned like every other shown member name, the session id when nothing is left.
  const nameOf = (session: string): string => cleanName(input.nameOf(session)) ?? session
  const sessionFlags = (session: string): Record<string, JsonValue> => {
    const pinned = input.titlePinnedOf?.(session)
    return {
      ...(input.seatNameOf !== undefined ? { seatNameSet: typeof input.seatNameOf(session) === 'string' && input.seatNameOf(session) !== '' } : {}),
      ...(pinned !== undefined ? { titlePinned: pinned } : {}),
    }
  }
  const placed = new Set<string>()
  const teamCanvases = new Set<string>()
  const teams = input.teams.filter(t => t.settings.canvas !== undefined).map(t => {
    const s = t.settings
    teamCanvases.add(s.canvas!)
    const member = (session: string): JsonValue => {
      placed.add(session)
      const profile = s.profiles[session]
      const seat = t.seatOf(session)
      return {
        ...(seat !== undefined ? { seatId: seat } : {}), session, name: nameOf(session), preset: input.presetOf(session) ?? null,
        kind: s.observers.includes(session) ? 'observer' : input.presetOf(session) === ASSISTANT_PRESET ? 'assistant' : 'member',
        ...sessionFlags(session),
        ...(typeof profile?.role === 'string' ? { role: profile.role } : {}),
        rules: rulesOf(profile?.rules), revision: t.revisions[`member:${session}`] ?? 0,
        ...(typeof s.repos[session] === 'string' ? { repo: s.repos[session]! } : {}),
      }
    }
    if (s.router !== undefined) placed.add(s.router)
    return {
      team: t.ref, canvas: s.canvas!,
      router: s.router === undefined ? null : { session: s.router, name: nameOf(s.router), preset: input.presetOf(s.router) ?? null, ...sessionFlags(s.router) },
      members: s.members.map(member),
      approvers: (s.approvers ?? []).map(session => ({ session, name: nameOf(session) })),
      a2aSettings: {
        sources: { a2a: s.sources?.a2a === true },
        progressOff: s.progressOff === true,
        decisionPush: s.decisionPush === true,
        reviewer: typeof s.reviewer === 'string' && s.reviewer !== '' ? s.reviewer : null,
      },
      rules: { team: rulesOf(s.rules), teamRevision: t.revisions.team ?? 0, dispatch: s.dispatch, dispatchRevision: t.revisions.dispatch ?? 0 },
      acceptMode: s.acceptMode,
      ...(t.children.length > 0 ? { root: { children: t.children.map(c => ({ ref: c.ref, slots: c.slots })) } } : {}),
    } satisfies JsonValue
  })
  const canvases = (input.canvases ?? []).filter(c => !teamCanvases.has(c.name)).map(c => ({
    canvas: c.name,
    ...(typeof c.label === 'string' && c.label !== '' ? { label: cleanName(c.label) ?? c.label } : {}),
    members: c.members.map(m => ({
      member: m.ref,
      kind: m.kind,
      ...(m.kind === 'local' ? { name: cleanName(m.name ?? input.nameOf(m.ref)) ?? m.ref } : {}),
    })),
  }))
  const joinedSet = new Set(input.sessions)
  const joinedCandidates = input.sessions.filter(id => !placed.has(id)).map(id => ({ session: id, name: nameOf(id), preset: input.presetOf(id) ?? null, joined: true, ...sessionFlags(id) }))
  const unjoinedCandidates = (input.unjoinedSessions ?? []).filter(id => !placed.has(id) && !joinedSet.has(id)).map(id => ({ session: id, name: nameOf(id), preset: input.presetOf(id) ?? null, joined: false, ...sessionFlags(id) }))
  const candidates = [...joinedCandidates, ...unjoinedCandidates]
  const staffing = input.staffing.slice(-20).map(e => ({ id: e.id, state: e.state, source: e.source, at: e.at, ...(e.summary !== undefined ? { summary: e.summary } : {}), ops: e.ops.map(o => o.op) }))
  // `staffing` is only the newest 20 entries; `staffingTotal` says how many the ledger holds, so a reader can tell it was cut short.
  return { teams, canvases, candidates, staffing, staffingTotal: input.staffing.length, note: 'Teams by id (primary for the primary team); members by seatId. Plain canvases and unjoined local live sessions (joined: false) are included for reading. Credentials, MCP servers, tool grants, bots, allow-lists, GitHub settings and file paths are never shown.' }
}

/** One team builder session as the owner's user scope lists it (#903 S1). */
export interface BuilderRow { readonly session: string; readonly name: string; readonly live: boolean; readonly joined: boolean; readonly awaiting: number; readonly recent: number }

/**
 * #903 S1: this host's team builder sessions — the sessions under the builder preset that hold no team role — with how
 * many of their blueprints await the owner and how many they drafted in all (the newest 200 ledger entries).
 */
export function builderSessions(input: {
  readonly sessions: ReadonlyArray<{ readonly id: string; readonly live: boolean; readonly joined: boolean }>
  readonly isBuilder: (session: string) => boolean
  readonly nameOf: (session: string) => string
  readonly staffing: ReadonlyArray<{ readonly state: string; readonly by: { readonly session?: string } }>
}): BuilderRow[] {
  const recent = input.staffing.slice(-200)
  return input.sessions.filter(s => input.isBuilder(s.id)).map(s => ({
    session: s.id, name: cleanName(input.nameOf(s.id)) ?? s.id, live: s.live, joined: s.joined,
    awaiting: recent.filter(e => e.by.session === s.id && e.state === 'awaiting').length,
    recent: recent.filter(e => e.by.session === s.id).length,
  }))
}

const githubLine = (g: { enabled?: unknown; allowed?: unknown; repos?: unknown; intake?: unknown }): string => {
  const parts: string[] = []
  if (g.enabled !== undefined) parts.push(`来源${g.enabled === true ? '开' : '关'}`)
  if (g.allowed !== undefined) parts.push(`算作人的账号：${Array.isArray(g.allowed) && g.allowed.length > 0 ? g.allowed.join('、') : '（无）'}`)
  if (g.repos !== undefined) parts.push(`跟随仓库：${Array.isArray(g.repos) && g.repos.length > 0 ? g.repos.join('、') : '（无）'}`)
  if (g.intake !== undefined) parts.push(`接收：${g.intake === 'all' ? '全部 issue' : '提到团队的 issue'}`)
  return parts.join('；')
}

/** Extra host context `blueprintDiff` uses to render external requester changes clearly (#856). */
export interface BlueprintDiffContext {
  readonly hostId?: string
  readonly teamOfCanvas?: (canvas: string) => string | undefined
  readonly canvasRequesters?: (canvas: string) => readonly string[]
  readonly canvasesOfHandle?: (handle: string) => readonly string[]
  readonly cliHomeOf?: (handle: string) => string | undefined
}

const requesterListText = (list: readonly string[]): string => list.length > 0 ? list.join('、') : '（空）'

/** Current team state supplied to `blueprintDiff` so the owner reads both current and proposed values (#968 I2). */
export interface DiffTeamState {
  readonly canvas?: string
  readonly rules: ReadonlyArray<{ readonly name: string; readonly text: string }>
  readonly dispatch: string
  readonly approvers?: readonly string[]
  readonly settings?: {
    readonly sources?: { readonly a2a?: boolean }
    readonly progressOff?: boolean
    readonly decisionPush?: boolean
    readonly reviewer?: string | null
  }
  /** Actual rules per member (keyed by seatId or session id) for `member:<seatId>` diff (#968 I2). */
  readonly memberRules?: Readonly<Record<string, ReadonlyArray<{ readonly name: string; readonly text: string }>>>
}

/** Optional current host state for canvas and session operations in `blueprintDiff` (#968 I2). */
export interface DiffContext extends BlueprintDiffContext {
  /** #838 E: the host the blueprint names as its target; shown as the first line of the diff. */
  readonly targetHost?: string
  readonly canvases?: Readonly<Record<string, readonly string[]>>
  readonly sessions?: Readonly<Record<string, { readonly joined?: boolean; readonly title?: string; readonly titlePinned?: boolean; readonly seatName?: string }>>
  readonly nameOf?: (session: string) => string
}

const formatSettingValue = (key: string, s: NonNullable<DiffTeamState['settings']>): string => {
  if (key === 'sources') return JSON.stringify({ a2a: s.sources?.a2a === true })
  if (key === 'progressOff') return JSON.stringify(s.progressOff === true)
  if (key === 'decisionPush') return JSON.stringify(s.decisionPush === true)
  if (key === 'reviewer') return JSON.stringify(typeof s.reviewer === 'string' && s.reviewer !== '' ? s.reviewer : null)
  return '（未知）'
}

/** What a blueprint changes, in lines the owner reads before agreeing (TB3, #968 I2: current and proposed values). */
export function blueprintDiff(ops: StaffingChange['ops'], current: (team: string) => DiffTeamState | undefined, context?: DiffContext): string[] {
  const lines = blueprintOpLines(ops, current, context)
  return context?.targetHost !== undefined ? [`目标主机：${context.targetHost}（不是这台主机就不会执行）`, ...lines] : lines
}

/** The diff's wording for when a network op's keys take effect (`networkEffect` is what the executor reports). */
const networkEffectText = (keys: readonly string[]): string => {
  const effect = networkEffect(keys)
  return effect === 'at once' ? '热加载，立即生效，无需重启' : effect === 'after a restart' ? '重启后生效，重启由你做' : '其中 announce 重启后生效，其余热加载立即生效'
}

function blueprintOpLines(ops: StaffingChange['ops'], current: (team: string) => DiffTeamState | undefined, context?: DiffContext): string[] {
  const rules = (value: unknown): string => Array.isArray(value) ? value.map(r => `「${String((r as { name?: unknown }).name)}」${String((r as { text?: unknown }).text)}`).join('；') : String(value)
  const labelSession = (id: string): string => {
    const raw = context?.nameOf?.(id)
    const cleaned = raw === undefined ? undefined : cleanName(raw)
    return cleaned !== undefined && cleaned !== id ? `${id}（${cleaned}）` : id
  }
  const requesters = new Map<string, string[]>()
  const currentRequesters = (canvas: string): string[] => {
    const known = requesters.get(canvas)
    if (known !== undefined) return known
    const init = [...(context?.canvasRequesters?.(canvas) ?? [])]
    requesters.set(canvas, init)
    return init
  }
  return ops.map((input, index) => {
    const p = input.params as Record<string, unknown>
    const n = `${String(index + 1)}.`
    if (input.op === 'team.create') return `${n} 新建团队，画布 ${String(p.canvas)}，总工会话 ${String(p.router)}`
    if (input.op === 'member.add') return `${n} 团队 ${String(p.team)} 加成员 ${String(p.session)}${p.profile !== undefined ? `，档案：${JSON.stringify(p.profile)}` : ''}`
    if (input.op === 'member.retire') return `${n} 团队 ${String(p.team)} 请席位 ${String(p.seatId)} 离开`
    // #808 P4 / #968 I2: team A2A settings with current values when supplied.
    if (input.op === 'team.settings.set') {
      const entries = Object.entries(p).filter(([k]) => k !== 'team')
      const after = entries.map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join('；')
      const now = current(String(p.team))?.settings
      if (now !== undefined) {
        const before = entries.map(([k]) => `${k} = ${formatSettingValue(k, now)}`).join('；')
        return `${n} 团队 ${String(p.team)} 的设置\n   现在：${before}\n   改为：${after}`
      }
      return `${n} 团队 ${String(p.team)} 的设置改为：${after}`
    }
    // #808 P3 / #968 I2
    if (input.op === 'team.approvers.set') {
      const next = Array.isArray(p.approvers) ? (p.approvers as string[]) : []
      const now = current(String(p.team))?.approvers
      const head = next.length > 0 ? `${n} 把团队 ${String(p.team)} 的出站审批权交给：${next.join('、')}（他们可代你批准对外请求卡，不能批自己提的）` : `${n} 收回团队 ${String(p.team)} 的全部出站审批人`
      if (now !== undefined) {
        const before = now.length > 0 ? now.map(labelSession).join('、') : '（无）'
        const after = next.length > 0 ? next.map(labelSession).join('、') : '（无）'
        return `${head}\n   现在：${before}\n   改为：${after}`
      }
      return head
    }
    if (input.op === 'session.join') {
      const session = String(p.session)
      const head = `${n} 让本机会话 ${session} 入网`
      if (context?.sessions !== undefined) {
        const s = context.sessions[session]
        return `${head}\n   现在：${s?.joined === true ? '已入网' : '未入网'}\n   改为：已入网`
      }
      return head
    }
    if (input.op === 'session.title.set') {
      const session = String(p.session), title = String(p.title)
      const head = `${n} 把会话 ${session} 的标题改为「${title}」（工作台会话列表里的标题；改后固定，不再自动生成）`
      if (context?.sessions !== undefined) {
        const s = context.sessions[session]
        const before = s?.title !== undefined && s.title !== '' ? `「${s.title}」${s.titlePinned === undefined ? '' : `（${s.titlePinned ? '已固定' : '自动生成'}）`}` : '（未设）'
        return `${head}\n   现在：${before}\n   改为：「${title}」（已固定）`
      }
      return head
    }
    if (input.op === 'session.seatName.set') {
      const session = String(p.session), name = String(p.name)
      const head = name === '' ? `${n} 清除会话 ${session} 的席位名` : `${n} 把会话 ${session} 的席位名设为「${name}」（只是展示名）`
      if (context?.sessions !== undefined) {
        const s = context.sessions[session]
        const before = s?.seatName !== undefined && s.seatName !== '' ? `「${s.seatName}」` : '（未设）'
        return `${head}\n   现在：${before}\n   改为：${name === '' ? '（清除）' : `「${name}」`}`
      }
      return head
    }
    if (input.op === 'network.set') return `${n} 本机网络设置改为：${Object.entries(p).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join('；')}（${networkEffectText(Object.keys(p))}${'originClaimAudiences' in p ? '；整表替换会冲掉本机已有受众，请改用 network.audience.add / network.audience.remove，整表写入将在后续版本移除' : ''}）`
    if (input.op === 'network.peer.add') return `${n} 本机对等方加 ${String(p.url)}（${networkEffectText(['peers'])}）`
    if (input.op === 'network.peer.remove') return `${n} 本机对等方去掉 ${String(p.url)}（${networkEffectText(['peers'])}；已缓存的名片与签名发现项一并清掉）`
    if (input.op === 'network.originClaimByPeer.set') return p.url === '' ? `${n} 去掉对 ${String(p.peer)} 的单独回拨地址（${networkEffectText(['originClaimByPeer'])}）` : `${n} 对 ${String(p.peer)} 单独声明回拨地址 ${String(p.url)}（${networkEffectText(['originClaimByPeer'])}；键须与 peers 写法一致）`
    if (input.op === 'network.audience.add') return `${n} 本机受众加 ${String(p.url)}（${networkEffectText(['originClaimAudiences'])}；只加这一项，其余受众不动）`
    if (input.op === 'network.audience.remove') return `${n} 本机受众去掉 ${String(p.url)}（${networkEffectText(['originClaimAudiences'])}；只去这一项，其余受众不动）`
    if (input.op === 'canvas.create') {
      const canvas = String(p.canvas)
      const head = `${n} 新建普通画布 ${canvas}`
      if (context?.canvases !== undefined) {
        const existing = context.canvases[canvas]
        return `${head}\n   现在：${existing === undefined ? '（不存在）' : `已存在（成员：${existing.length > 0 ? existing.join('、') : '（无）'}）`}\n   改为：普通画布 ${canvas}`
      }
      return head
    }
    if (input.op === 'canvas.member.add') {
      const canvas = String(p.canvas), member = String(p.member)
      const head = `${n} 画布 ${canvas} 加成员 ${member}${member.includes('/') ? '（远端：此后它可经这个画布跨主机进门）' : ''}`
      if (context?.canvases !== undefined) {
        const existing = context.canvases[canvas]
        const before = existing === undefined ? '（新建或未登记画布）' : existing.length > 0 ? existing.join('、') : '（无）'
        const after = existing === undefined ? member : [...new Set([...existing, member])].join('、')
        return `${head}\n   现在：${before}\n   改为：${after}`
      }
      return head
    }
    if (input.op === 'canvas.member.remove') {
      const canvas = String(p.canvas), member = String(p.member)
      const head = `${n} 画布 ${canvas} 去掉成员 ${member}`
      if (context?.canvases !== undefined) {
        const existing = context.canvases[canvas]
        const before = existing === undefined ? '（未登记画布）' : existing.length > 0 ? existing.join('、') : '（无）'
        const afterList = existing === undefined ? [] : existing.filter(m => m !== member)
        return `${head}\n   现在：${before}\n   改为：${afterList.length > 0 ? afterList.join('、') : '（无）'}`
      }
      return head
    }
    if (input.op === 'canvas.requester.add' || input.op === 'canvas.requester.remove') {
      const canvas = String(p.canvas), handle = String(p.handle)
      const hostTag = context?.hostId !== undefined && context.hostId !== '' ? `主机 ${context.hostId}，` : ''
      const teamId = context?.teamOfCanvas?.(canvas)
      const teamTag = teamId !== undefined ? `（团队 ${teamId}）` : ''
      const before = [...currentRequesters(canvas)]
      const after = input.op === 'canvas.requester.add' ? (before.includes(handle) ? before : [...before, handle]) : before.filter(h => h !== handle)
      requesters.set(canvas, after)
      const other = (context?.canvasesOfHandle?.(handle) ?? []).filter(c => c !== canvas)
      const otherText = input.op === 'canvas.requester.add'
        ? (other.length > 0 ? `\n   该 handle 已登记在其他画布：${other.join('、')}` : '')
        : other.length > 0
          ? `\n   该 handle 仍登记在其他画布：${other.join('、')}（本次仅移除 ${canvas} 的这一条链接；其他画布的有效链接与 home 会继续保留，仍可能提供线上准入/结算资格）`
          : context?.canvasesOfHandle !== undefined
            ? `\n   撤销范围：仅移除 ${canvas} 的这一条链接（当前无其他已登记画布链接，移除后将清理 home 且线上准入/结算重检即刻失效）`
            : `\n   撤销范围：仅移除 ${canvas} 的这一条链接（若其他画布无剩余有效链接，线上准入/结算重检即刻失效；否则其他有效链接继续保留其资格）`
      const pinned = context?.cliHomeOf?.(handle)
      const homeText = input.op === 'canvas.requester.add'
        ? `（home：${typeof p.home === 'string' ? p.home : pinned ?? '由唯一已建联对等方自动绑定'}）`
        : (pinned !== undefined ? `（原 home：${pinned}）` : '')
      const sign = input.op === 'canvas.requester.add' ? '+' : '-'
      return `${n} ${hostTag}团队画布 ${canvas}${teamTag}：${sign} requester ${handle}${homeText}\n   之前：${requesterListText(before)}\n   之后：${requesterListText(after)}${otherText}\n   说明：bot 名单与规则不变（仅线上准入，不是团队成员）`
    }
    if (input.op === 'team.github.set') {
      // The builder's inventory leaves GitHub settings out (allow-lists are the owner's): the diff names the change only.
      return `${n} 团队 ${String(p.team)} 的 GitHub 来源改为：${githubLine(p)}（未提到的不变；现在的设置请在团队页查看）`
    }
    if (input.op === 'team.rules.set') {
      const now = current(String(p.team))
      const scope = String(p.scope)
      let before: string
      if (now === undefined) {
        before = '（新团队）'
      } else if (scope === 'team') {
        before = rules(now.rules) || '（空）'
      } else if (scope === 'dispatch') {
        before = now.dispatch || '（空）'
      } else if (scope.startsWith('member:') && now.memberRules !== undefined && Object.hasOwn(now.memberRules, scope.slice(7))) {
        before = rules(now.memberRules[scope.slice(7)]) || '（空）'
      } else {
        before = '（该席位当前规则）'
      }
      return `${n} 团队 ${String(p.team)} 的 ${scope} 规则\n   现在：${before}\n   改为：${scope === 'dispatch' ? String(p.value) : rules(p.value)}`
    }
    return `${n} ${input.op} ${JSON.stringify(p)}`
  })
}

/** What the blueprint tools need from the host: the executor, the owner's last typed message in a session, a team's rules. */
export interface BlueprintDeps {
  /** #838 A: this host's network doctor, with the double-sided check when one configured peer is named. */
  readonly netDoctor?: (peer?: string) => Promise<Record<string, unknown>>
  readonly staffing: () => StaffingExecutor | undefined
  readonly personMessage: (sessionId: string) => { id: string; atMs: number; text: string } | undefined
  readonly teamRules: (team: string) => DiffTeamState | undefined
  /** #968 I2: optional current plain canvases & session metadata so diff shows current vs proposed values. */
  readonly diffContext?: () => DiffContext
  /** Host-side hook invoked immediately after a blueprint is recorded so the host can immutably bind it to the active request thread. */
  readonly onProposed?: (blueprintId: string, builderSession: string) => void
  /** #967 G2/G3: opt-in content-hash-bound structured owner consent gate (default false). */
  readonly structuredConsent?: boolean
  readonly consentGate?: StructuredConsentGate
}

const entryView = (entry: StaffingEntry): Record<string, JsonValue> => JSON.parse(JSON.stringify({ id: entry.id, state: entry.state, cards: entry.cards, steps: entry.steps, ...(entry.reason !== undefined ? { reason: entry.reason } : {}) })) as Record<string, JsonValue>

/** Verbatim legacy full descriptions for the three `blueprint` tools (used by default when progressive disclosure is off). */
export const BLUEPRINT_LEGACY_FULL_DESCRIPTIONS = Object.freeze({
  propose: 'Team builder only: record a blueprint — one batch of staffing changes — as pending. Nothing changes yet. ops: team.create {canvas, router}, member.add {team, session, profile?: {role, rules[], repo}}, member.retire {team, seatId} (a local member leaves the team; not the router, not one working on a ticket), team.rules.set {team, scope: team | dispatch | member:<seatId>, value}, team.github.set {team, enabled?, allowed?: GitHub logins of people whose comments count, repos?: owner/name[], intake?: mention | all} (the GitHub Source of the team; keys left out stay). An observer is a member: member.add a session created under the superagent-observer preset. Plain canvases (#808, not a superagent team canvas): canvas.create {canvas}, canvas.member.add {canvas, member: a local session id, a zone-qualified remote session or a CLI handle such as superagent-team/<16 hex>, home?}, canvas.member.remove {canvas, member}; a remote member is the explicit record cross-host admission reads. External requesters on a superagent team canvas (#856, superagent team canvas only, CLI handles only, add/remove one at a time): canvas.requester.add {canvas, handle: <name>/<16 hex>, home?}, canvas.requester.remove {canvas, handle}; registers wire-level admission only, never adds a team member and never touches bots or rules. Network settings of this host (#808 P2; peers, originClaimUrl, originClaimAudiences, originClaimByPeer and teamScope are hot-loaded and take effect at once, #838 H; only announce waits for a restart): network.set {announce?, teamScope?, originClaimUrl?, originClaimAudiences?}, network.peer.add {url}, network.peer.remove {url}, network.originClaimByPeer.set {peer, url (an empty url removes it)}, network.audience.add {url} and network.audience.remove {url} (one audience at a time; prefer them to a whole-list originClaimAudiences in network.set, which will be removed); an originClaimByPeer key must be written exactly as in peers. Never apiKey or linkKeys. Approvers, joins and seat names (#808 P3): team.approvers.set {team, approvers: session ids, [] clears}, session.join {session: a live local session}, session.seatName.set {session, name (an empty name clears it)}, session.title.set {session, title} (the title shown in the session list; a live local session only; the host then keeps it fixed instead of generating one). A2A settings of a team (#808 P4; owner 2026-11-23: the A2A ones only): team.settings.set {team, sources?: {a2a}, progressOff?, decisionPush?, reviewer?: an A2A address or null}. Every other team setting (intake, models, prompts, limits, pause, tools, MCP, prepare, repos) stays in the workbench GUI; never allowed or bots. Changes on the other host belong to the blueprint of the builder there: list them for the owner. A new team is named by its canvas; an existing team by its id from superagent_org_read. Only existing sessions. Show the owner the returned diff and wait for their own reply; then call superagent_blueprint_apply.',
  apply: 'Team builder only: let the host carry out your own pending blueprint, only after the owner\'s own typed message in this session agreed to it (a relayed or agent message never counts). A blueprint that changes an existing team also waits for that team\'s card.',
  withdraw: 'Team builder only: withdraw your own blueprint that is still pending.',
})

/** Full legacy descriptions for the three read-only builder tools (#909 S3b: shortened only when `superagentProgressiveDisclosure` is on). */
export const BUILDER_READ_LEGACY_FULL_DESCRIPTIONS = Object.freeze({
  inventory: 'Team builder only: a read-only inventory of this instance — teams with their canvas, router and members (by seatId), each member\'s preset, role, intake rules and repository, the team and dispatch rules with their revisions, root teams and their children, the local sessions on no team (candidates) and the staffing ledger. It never shows credentials, MCP servers, tool grants, bots, allow-lists, GitHub settings or file paths.',
  ruleTemplates: 'Team builder only: the built-in rule templates to start a draft from — the router\'s intake rules (team), dispatch, and a member\'s intake rules (member). Text only; <…> marks what to fill in with the owner. Each says which running team it comes from.',
  netDoctor: 'Team builder only, read-only: how this host\'s network keys (peers, originClaimUrl, originClaimAudiences, originClaimByPeer) are set — effective value, layer, file vs running — and the offline checks it can make. Name one configured peer to also ask it how it sees this host. Peer-reported rejects are UNVERIFIED hints: never draft a change for either host from them alone; confirm on the host that owns the setting. A `suggestion` or `admissionSuggestion` (when present) is a read-only fragment for this host only, from its own verified findings: propose it as a blueprint with its targetHost; it never runs by itself.',
})

/** Opt-in #909 S1 compatibility options for `registerBuilderTools` (defaults off so existing registrations stay unchanged). */
export interface RegisterBuilderToolsOptions {
  /** When true together with `dispatcher`, enrolls `blueprint/*` on `dispatcher` and shrinks legacy blueprint descriptions to ≤58-char aliases. */
  readonly progressiveDisclosure?: boolean
  readonly dispatcher?: A2aToolDispatcher
}

function consentRefusalNext(kind: 'blueprint' | 'issue', code: string): string {
  const propose = kind === 'blueprint' ? 'superagent_blueprint_propose' : 'superagent_issue_propose'
  const apply = kind === 'blueprint' ? 'superagent_blueprint_apply' : 'superagent_issue_file'
  if (code === 'rejected') return `The owner rejected this ${kind}; discuss revisions with the owner and call \`${propose}\` afresh if they still want it.`
  if (code === 'not-confirmed' || code === 'pending') return `Wait for the owner to click confirm in the UI, then call \`${apply}\` again.`
  if (code === 'expired' || code === 'hash-mismatch') return `Call \`${propose}\` to register a fresh confirmation for the owner.`
  return `Check the confirmation state with the owner and retry \`${apply}\` or propose afresh with \`${propose}\`.`
}

/** Single canonical implementation of `blueprint/propose|apply|withdraw` shared by legacy tools and the #909 S1 dispatcher. */
export function createBlueprintHandlers(isBuilder: (sessionId: string) => boolean, blueprints: BlueprintDeps): BlueprintHandlers {
  const refused: Record<string, JsonValue> = { ok: false, code: 'not-builder', error: 'the team builder\'s tools serve only a session under the superagent-builder preset that holds no team role', next: 'Switch to a `superagent-builder` session (not holding a team role) to run blueprint or org-builder tools.' }
  const noExecutor: Record<string, JsonValue> = { ok: false, code: 'no-staffing', error: 'this host has no staffing executor', next: 'Ask the owner to enable superagent staffing on this host before proposing or applying blueprints.' }
  const me = (exec: { readonly agent?: { readonly id: unknown } }): string | undefined => exec.agent !== undefined && isBuilder(String(exec.agent.id)) ? String(exec.agent.id) : undefined

  return {
    propose: async (args, exec) => {
      const session = me(exec); if (session === undefined) return refused
      const staffing = blueprints.staffing(); if (staffing === undefined) return noExecutor
      const targetHost = typeof args.targetHost === 'string' && args.targetHost.trim() !== '' ? args.targetHost.trim() : undefined
      const ops = (Array.isArray(args.ops) ? args.ops : []) as StaffingChange['ops']
      const change: StaffingChange = { id: `bp-${randomBytes(4).toString('hex')}`, source: 'owner-local', by: { session, name: '组队顾问' }, summary: String(args.summary ?? '').slice(0, 500), ...(targetHost !== undefined ? { targetHost } : {}), ops }
      const out = await staffing.submit(change)
      if (!out.ok) return { ok: false, code: out.code, error: out.error, next: 'Inspect `superagent_org_read` (and `targetHost` / `ops` parameters), fix the blueprint error above, and call `superagent_blueprint_propose` again.' }
      blueprints.onProposed?.(out.entry.id, session)
      const cards = Object.keys(out.entry.cards)
      const diffText = blueprintDiff(ops, blueprints.teamRules, targetHost !== undefined ? { ...blueprints.diffContext?.(), targetHost } : blueprints.diffContext?.()).join('\n')
      let consentHash: string | undefined
      if (blueprints.structuredConsent === true && blueprints.consentGate !== undefined) {
        consentHash = consentPayloadHash('blueprint', out.entry.id, { summary: out.entry.summary ?? '', ops: out.entry.ops, ...(out.entry.targetHost !== undefined ? { targetHost: out.entry.targetHost } : {}) })
        blueprints.consentGate.register({ kind: 'blueprint', proposalId: out.entry.id, contentHash: consentHash, session, summary: out.entry.summary ?? out.entry.id, preview: diffText })
      }
      return { ok: true, ...entryView(out.entry), ...(consentHash !== undefined ? { consentHash } : {}), diff: diffText,
        next: consentHash !== undefined
          ? '已登记结构化确认（绑定内容哈希）：等主人在界面点击「同意执行」后，再调用 superagent_blueprint_apply。' + (cards.length > 0 ? `改动涉及已有团队 ${cards.join('、')}：还要在这些团队的页面上确认卡片。` : '')
          : cards.length > 0 ? `改动涉及已有团队 ${cards.join('、')}：主人同意后，还要在这些团队的页面上确认卡片。` : '主人在本会话里亲口同意后，调用 superagent_blueprint_apply。' }
    },
    apply: async (args, exec) => {
      const session = me(exec); if (session === undefined) return refused
      const staffing = blueprints.staffing(); if (staffing === undefined) return noExecutor
      const entry = staffing.get(String(args.id ?? ''))
      if (entry === undefined || entry.by.session !== session) return { ok: false, code: 'no-blueprint', error: 'there is no blueprint of yours with that id', next: 'Pass the blueprint `id` returned by `superagent_blueprint_propose` in this session (or propose a new blueprint).' }
      if (entry.state !== 'awaiting') return { ok: false, code: 'not-awaiting', error: `blueprint ${entry.id} is ${entry.state}`, next: 'Do not re-apply this blueprint; check `superagent_org_read` or call `superagent_blueprint_propose` if further changes are needed.', ...entryView(entry) }
      let agreedVia: string
      const useStructured = blueprints.structuredConsent === true && blueprints.consentGate !== undefined
      if (useStructured) {
        const currentHash = consentPayloadHash('blueprint', entry.id, { summary: entry.summary ?? '', ops: entry.ops, ...(entry.targetHost !== undefined ? { targetHost: entry.targetHost } : {}) })
        // #967 S1 review: a blueprint proposed while the gate was off (or whose record was lost) gets a pending record now,
        // so the owner can confirm it in the UI instead of it being stranded.
        blueprints.consentGate!.ensurePending({ kind: 'blueprint', proposalId: entry.id, contentHash: currentHash, session, summary: entry.summary ?? entry.id, preview: blueprintDiff(entry.ops, blueprints.teamRules, entry.targetHost !== undefined ? { ...blueprints.diffContext?.(), targetHost: entry.targetHost } : blueprints.diffContext?.()).join('\n') })
        const claimed = blueprints.consentGate!.claim('blueprint', entry.id, currentHash)
        if (!claimed.ok) {
          if (claimed.code === 'rejected') staffing.withdraw(entry.id, session)
          return { ok: false, code: claimed.code, error: claimed.error, next: consentRefusalNext('blueprint', claimed.code) }
        }
        if (exec.signal?.aborted === true) {
          blueprints.consentGate!.markCancelled('blueprint', entry.id, 'aborted before staffing.agree')
          return { ok: false, code: 'cancelled', error: 'blueprint execution was cancelled before starting', next: 'Nothing was applied; confirm with the owner and propose/apply a fresh blueprint if still needed.' }
        }
        agreedVia = `owner UI confirmation (${claimed.record.decidedBy ?? 'browser-owner'}) hash ${currentHash.slice(0, 12)}`
      } else {
        // D10: the owner's own typed message, newer than the proposal; a relayed or agent message never counts.
        const person = blueprints.personMessage(session)
        if (person === undefined) return { ok: false, code: 'not-the-owner', error: 'this applies only in a turn answering the owner\'s own message', next: 'Wait for the owner to reply directly in this builder session, then call `superagent_blueprint_apply`.' }
        if (person.atMs <= Date.parse(entry.at)) return { ok: false, code: 'not-yet', error: 'the owner has not replied since this blueprint: show it to them and wait', next: 'Show the blueprint diff to the owner and wait for their reply before calling `superagent_blueprint_apply`.' }
        agreedVia = `owner message ${person.id} in builder session ${session}`
      }
      let out: Awaited<ReturnType<StaffingExecutor['agree']>>
      try {
        out = await staffing.agree(entry.id, agreedVia)
      } catch (error) {
        if (useStructured) blueprints.consentGate!.markUncertain('blueprint', entry.id, String((error as Error)?.message ?? error))
        return { ok: false, code: useStructured ? 'uncertain-outcome' : 'agree-failed', error: String((error as Error)?.message ?? error), next: 'Call `superagent_org_read` to inspect what actually took effect before proposing any follow-up blueprint.' }
      }
      if (!out.ok) {
        if (useStructured) blueprints.consentGate!.markUncertain('blueprint', entry.id, out.error)
        return { ok: false, code: out.code, error: out.error, next: 'Inspect `superagent_org_read` and the error above, then adjust and propose a fresh blueprint if needed.' }
      }
      if (useStructured) blueprints.consentGate!.complete('blueprint', entry.id)
      const waiting = Object.entries(out.entry.cards).filter(([, card]) => card.state === 'open').map(([team]) => team)
      return { ok: true, ...entryView(out.entry), ...(out.entry.state === 'awaiting' && waiting.length > 0 ? { next: `已提交到团队 ${waiting.join('、')}，等主人在团队页确认卡片。` } : {}) }
    },
    withdraw: async (args, exec) => {
      const session = me(exec); if (session === undefined) return refused
      const staffing = blueprints.staffing(); if (staffing === undefined) return noExecutor
      const out = staffing.withdraw(String(args.id ?? ''), session)
      return out.ok ? { ok: true, id: String(args.id) } : { ok: false, code: out.code, error: out.error, next: 'Check the blueprint id and current state; only your own awaiting blueprints can be withdrawn.' }
    },
  }
}

function parseVerifiedUnadmittedRows(raw: unknown): VerifiedUnadmittedRow[] {
  if (!Array.isArray(raw)) return []
  const rows: VerifiedUnadmittedRow[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    if (
      typeof r.caller === 'string' && typeof r.callerOrigin === 'string'
      && typeof r.signerFp8 === 'string' && typeof r.targetTeam === 'string'
      && typeof r.isCli === 'boolean' && typeof r.count === 'number' && typeof r.lastAt === 'number'
    ) {
      rows.push({
        caller: r.caller,
        callerOrigin: r.callerOrigin,
        signerFp8: r.signerFp8,
        targetTeam: r.targetTeam,
        isCli: r.isCli,
        count: r.count,
        lastAt: r.lastAt,
      })
    }
  }
  return rows
}

function deriveAdmissionSuggestion(
  report: Readonly<Record<string, unknown>>,
  inventory: () => InventoryInput,
  diffContext?: () => DiffContext,
): AdmissionSuggestion | undefined {
  const verifiedUnadmitted = parseVerifiedUnadmittedRows(report.verifiedUnadmitted)
  if (verifiedUnadmitted.length === 0) return undefined
  try {
    const diffCtx = diffContext?.()
    const reportSuggestion = report.suggestion !== null && typeof report.suggestion === 'object'
      ? report.suggestion as { readonly targetHost?: unknown }
      : undefined
    const hostId = typeof diffCtx?.hostId === 'string' && diffCtx.hostId !== ''
      ? diffCtx.hostId
      : (typeof reportSuggestion?.targetHost === 'string' && reportSuggestion.targetHost !== '' ? reportSuggestion.targetHost : undefined)
    if (hostId === undefined) return undefined

    const inv = inventory()
    const teamCanvases = new Set<string>()
    const plainCanvases = new Set<string>()
    const existingMembers = new Map<string, Set<string>>()
    const existingRequesters = new Map<string, Set<string>>()

    if (Array.isArray(inv?.teams)) {
      for (const team of inv.teams) {
        const canvas = team?.settings?.canvas
        if (typeof canvas === 'string' && canvas !== '') teamCanvases.add(canvas)
      }
    }
    if (Array.isArray(inv?.canvases)) {
      for (const canvas of inv.canvases) {
        if (typeof canvas?.name !== 'string' || canvas.name === '') continue
        if (diffCtx?.teamOfCanvas?.(canvas.name) !== undefined) {
          teamCanvases.add(canvas.name)
          continue
        }
        if (teamCanvases.has(canvas.name)) continue
        plainCanvases.add(canvas.name)
        const members = new Set<string>()
        if (Array.isArray(canvas.members)) {
          for (const member of canvas.members) {
            if (typeof member?.ref === 'string' && member.ref !== '') members.add(member.ref)
          }
        }
        existingMembers.set(canvas.name, members)
      }
    }
    if (diffCtx?.canvases !== undefined) {
      for (const [name, list] of Object.entries(diffCtx.canvases)) {
        if (teamCanvases.has(name) || diffCtx.teamOfCanvas?.(name) !== undefined) {
          teamCanvases.add(name)
          plainCanvases.delete(name)
          continue
        }
        if (!Array.isArray(list)) continue
        const set = existingMembers.get(name) ?? new Set<string>()
        for (const member of list) if (typeof member === 'string' && member !== '') set.add(member)
        existingMembers.set(name, set)
      }
    }
    if (diffCtx?.teamOfCanvas !== undefined) {
      const ownSep = hostId.lastIndexOf('@')
      const ownTeam = ownSep > 0 ? hostId.slice(0, ownSep) : ''
      const prefix = ownTeam !== '' ? `${ownTeam}/canvas/` : ''
      if (prefix !== '') {
        for (const row of verifiedUnadmitted) {
          const base = splitCanvasOwner(row.targetTeam).team
          if (!base.startsWith(prefix)) continue
          const canvas = base.slice(prefix.length)
          if (canvas !== '' && diffCtx.teamOfCanvas(canvas) !== undefined) {
            teamCanvases.add(canvas)
            plainCanvases.delete(canvas)
          }
        }
      }
    }
    if (diffCtx?.canvasRequesters !== undefined) {
      for (const canvas of teamCanvases) {
        const list = diffCtx.canvasRequesters(canvas)
        if (Array.isArray(list)) {
          existingRequesters.set(canvas, new Set(list.filter((h): h is string => typeof h === 'string' && h !== '')))
        }
      }
    }
    return suggestAdmissionFixes({
      verifiedUnadmitted,
      hostId,
      teamCanvases,
      plainCanvases,
      existingRequesters,
      existingMembers,
    })
  } catch {
    return undefined
  }
}

/** Register the builder's tools; `isBuilder` says whether the calling session is a team builder. */
export function registerBuilderTools(ctx: Context, isBuilder: (sessionId: string) => boolean, inventory: () => InventoryInput, blueprints?: BlueprintDeps, options?: RegisterBuilderToolsOptions): void {
  const refused = { ok: false, code: 'not-builder', error: 'the team builder\'s tools serve only a session under the superagent-builder preset that holds no team role', next: 'Switch to a `superagent-builder` session (not holding a team role) to run builder tools.' }
  const said = (title: string, value: Record<string, unknown>) => [{ type: 'text' as const, text: `${title}: ${JSON.stringify(value)}` }]
  const caller = (exec: { agent?: { id: unknown } }): boolean => exec.agent !== undefined && isBuilder(String(exec.agent.id))
  const useProgressive = options?.progressiveDisclosure === true && options.dispatcher !== undefined
  ctx.tools.register(defineTool({
    name: 'superagent_org_read',
    description: useProgressive ? legacyAliasDescription('builder', 'inventory') : BUILDER_READ_LEGACY_FULL_DESCRIPTIONS.inventory,
    parameters: {},
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args: unknown, value: Record<string, unknown>) => said('organisation', value) },
    presentCall: () => ({ card: 'generic', title: 'organisation (read)', kind: 'other', rawInput: {} }),
    execute: async (_args: unknown, exec: { agent?: { id: unknown } }): Promise<Record<string, JsonValue>> => caller(exec) ? { ok: true, ...orgInventory(inventory()) } : refused,
  } as never))
  ctx.tools.register(defineTool({
    name: 'superagent_rule_templates',
    description: useProgressive ? legacyAliasDescription('builder', 'rule-templates') : BUILDER_READ_LEGACY_FULL_DESCRIPTIONS.ruleTemplates,
    parameters: { scope: { type: 'string', description: 'team, dispatch or member; empty for all.' } },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args: unknown, value: Record<string, unknown>) => said('rule templates', value) },
    presentCall: () => ({ card: 'generic', title: 'rule templates', kind: 'other', rawInput: {} }),
    execute: async (args: { scope?: string }, exec: { agent?: { id: unknown } }): Promise<Record<string, JsonValue>> => {
      if (!caller(exec)) return refused
      const scope = typeof args.scope === 'string' && args.scope !== '' ? args.scope : undefined
      return { ok: true, templates: JSON.parse(JSON.stringify(RULE_TEMPLATES.filter(t => scope === undefined || t.scope === scope))) as JsonValue }
    },
  } as never))
  if (blueprints === undefined) return
  const netDoctor = blueprints.netDoctor
  if (netDoctor !== undefined) ctx.tools.register(defineTool({
    name: 'superagent_net_doctor',
    description: useProgressive ? legacyAliasDescription('builder', 'net-doctor') : BUILDER_READ_LEGACY_FULL_DESCRIPTIONS.netDoctor,
    parameters: { peer: { type: 'string', description: 'A peer URL already in this host\'s peers; empty for this host only.' } },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args: unknown, value: Record<string, unknown>) => said('network doctor', value) },
    presentCall: () => ({ card: 'generic', title: 'network doctor (read)', kind: 'other', rawInput: {} }),
    execute: async (args: { peer?: string }, exec: { agent?: { id: unknown } }): Promise<Record<string, JsonValue>> => {
      if (!caller(exec)) return refused
      const report = await netDoctor(typeof args.peer === 'string' ? args.peer : undefined)
      const admissionSuggestion = deriveAdmissionSuggestion(report, inventory, blueprints.diffContext)
      return JSON.parse(JSON.stringify({ ok: true, ...report, ...(admissionSuggestion !== undefined ? { admissionSuggestion } : {}) })) as Record<string, JsonValue>
    },
  } as never))
  const handlers = createBlueprintHandlers(isBuilder, blueprints)
  if (useProgressive) enrollBlueprintPilot(options.dispatcher!, handlers)
  ctx.tools.register(defineTool({
    name: 'superagent_blueprint_propose',
    description: useProgressive ? legacyAliasDescription('blueprint', 'propose') : BLUEPRINT_LEGACY_FULL_DESCRIPTIONS.propose,
    parameters: {
      summary: { type: 'string', required: true, description: 'What the blueprint does, in the owner\'s language.' },
      targetHost: { type: 'string', description: 'Optional (#838 E): the host id this blueprint is written for, `<team>@<fingerprint>` as the host and the owner page show it. A host that is not it refuses the blueprint (`wrong-host`), at proposal and again when it would run. Name it whenever the blueprint changes the network settings of a host.' },
      ops: { type: 'array', required: true, items: { type: 'object', additionalProperties: true }, description: 'The operations, in order: { op, params }.' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args: unknown, value: Record<string, unknown>) => said('blueprint', value) },
    presentCall: () => ({ card: 'generic', title: 'blueprint (propose)', kind: 'other', rawInput: {} }),
    execute: (args: { summary?: string; ops?: unknown; targetHost?: unknown }, exec: { agent?: { id: unknown } }): Promise<Record<string, JsonValue>> => handlers.propose(args, exec) as Promise<Record<string, JsonValue>>,
  } as never))
  ctx.tools.register(defineTool({
    name: 'superagent_blueprint_apply',
    description: useProgressive ? legacyAliasDescription('blueprint', 'apply') : BLUEPRINT_LEGACY_FULL_DESCRIPTIONS.apply,
    parameters: { id: { type: 'string', required: true, description: 'The blueprint id from superagent_blueprint_propose.' } },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args: unknown, value: Record<string, unknown>) => said('blueprint', value) },
    presentCall: () => ({ card: 'generic', title: 'blueprint (apply)', kind: 'other', rawInput: {} }),
    execute: (args: { id?: string }, exec: { agent?: { id: unknown }; signal?: AbortSignal }): Promise<Record<string, JsonValue>> => handlers.apply(args, exec) as Promise<Record<string, JsonValue>>,
  } as never))
  ctx.tools.register(defineTool({
    name: 'superagent_blueprint_withdraw',
    description: useProgressive ? legacyAliasDescription('blueprint', 'withdraw') : BLUEPRINT_LEGACY_FULL_DESCRIPTIONS.withdraw,
    parameters: { id: { type: 'string', required: true, description: 'The blueprint id.' } },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args: unknown, value: Record<string, unknown>) => said('blueprint', value) },
    presentCall: () => ({ card: 'generic', title: 'blueprint (withdraw)', kind: 'other', rawInput: {} }),
    execute: (args: { id?: string }, exec: { agent?: { id: unknown } }): Promise<Record<string, JsonValue>> => handlers.withdraw(args, exec) as Promise<Record<string, JsonValue>>,
  } as never))
}

/**
 * #791: what the builder's issue tools need from the host. The host files with the `gh` its operator logged in; the builder
 * never sees a credential. Only repositories the owner already configured for a team may be filed to.
 */
export interface IssueDeps {
  readonly gh: (args: string[]) => Promise<string>
  /** Repositories named in the teams' settings (`repos`), owner/name. */
  readonly repos: () => readonly string[]
  readonly personMessage: (sessionId: string) => { id: string; atMs: number; text: string } | undefined
  readonly now?: () => number
  /** #967 G2/G3: opt-in content-hash-bound structured owner consent gate (default false). */
  readonly structuredConsent?: boolean
  readonly consentGate?: StructuredConsentGate
}

/** A builder's issue draft, kept in memory until filed (a restart drops pending drafts; nothing was sent). */
interface IssueDraft {
  readonly id: string
  readonly session: string
  readonly repo: string
  readonly title: string
  readonly body: string
  readonly atMs: number
  state: 'pending' | 'filing' | 'filed' | 'uncertain' | 'cancelled'
  filed?: { url: string; number: number }
  rejected?: boolean
}

const ISSUE_DRAFT_CAP = 20, ISSUE_TITLE_MAX = 200, ISSUE_BODY_MAX = 8000
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

/**
 * #791: the team builder files a problem it found as an issue — through the owner's gate, as with a blueprint (D10). Propose
 * records a draft and sends nothing; file lets the host submit it only after the owner's own typed message in this session,
 * newer than the draft. A filed draft is never filed again.
 */
export function registerBuilderIssueTools(ctx: Context, isBuilder: (sessionId: string) => boolean, deps: IssueDeps, alias: DescriptionAlias = (_id, full) => full): { readonly draftOpen: (id: string) => boolean } {
  const refused = { ok: false, code: 'not-builder', error: 'the team builder\'s tools serve only a session under the superagent-builder preset that holds no team role', next: 'Switch to a `superagent-builder` session (not holding a team role) to draft or file issues.' }
  const said = (title: string, value: Record<string, unknown>) => [{ type: 'text' as const, text: `${title}: ${JSON.stringify(value)}` }]
  const me = (exec: { agent?: { id: unknown } }): string | undefined => exec.agent !== undefined && isBuilder(String(exec.agent.id)) ? String(exec.agent.id) : undefined
  const now = deps.now ?? (() => Date.now())
  const drafts = new Map<string, IssueDraft>()
  const view = (d: IssueDraft): Record<string, JsonValue> => ({ id: d.id, repo: d.repo, title: d.title, body: d.body, ...(d.filed !== undefined ? { filed: d.filed } : {}) })
  ctx.tools.register(defineTool({
    name: 'superagent_issue_propose',
    description: alias('superagent_issue_propose', 'Team builder only: draft an issue about a problem you found (for example while the owner tests a team). Nothing is sent. repo must be one the owner configured for a team. Show the owner the returned draft and wait for their own reply; then call superagent_issue_file.'),
    parameters: {
      repo: { type: 'string', required: true, description: 'owner/name; one of the repositories configured for a team.' },
      title: { type: 'string', required: true, description: `The issue title, at most ${String(ISSUE_TITLE_MAX)} characters.` },
      body: { type: 'string', required: true, description: `What happened, how to reproduce, what was expected; at most ${String(ISSUE_BODY_MAX)} characters. No credentials, addresses or local paths.` },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args: unknown, value: Record<string, unknown>) => said('issue draft', value) },
    presentCall: () => ({ card: 'generic', title: 'issue (propose)', kind: 'other', rawInput: {} }),
    execute: async (args: { repo?: string; title?: string; body?: string }, exec: { agent?: { id: unknown } }): Promise<Record<string, JsonValue>> => {
      const session = me(exec); if (session === undefined) return refused
      const repo = String(args.repo ?? '').trim(), title = String(args.title ?? '').trim(), body = String(args.body ?? '').trim()
      const allowed = deps.repos()
      if (!REPO.test(repo) || !allowed.includes(repo)) return { ok: false, code: 'repo', error: allowed.length === 0 ? 'no team on this host has a repository configured; the owner sets one in the team settings' : `repo must be one of: ${allowed.join(', ')}`, next: allowed.length === 0 ? 'Ask the owner to add a repository in team settings (or propose a blueprint to configure `repos`) before drafting issues.' : `Call \`superagent_issue_propose\` again with \`repo\` set to one of: ${allowed.join(', ')}.` }
      if (title === '' || title.length > ISSUE_TITLE_MAX) return { ok: false, code: 'title', error: `title is 1..${String(ISSUE_TITLE_MAX)} characters`, next: `Provide a non-empty \`title\` of at most ${String(ISSUE_TITLE_MAX)} characters and call \`superagent_issue_propose\` again.` }
      if (body === '' || body.length > ISSUE_BODY_MAX) return { ok: false, code: 'body', error: `body is 1..${String(ISSUE_BODY_MAX)} characters`, next: `Provide a non-empty \`body\` of at most ${String(ISSUE_BODY_MAX)} characters and call \`superagent_issue_propose\` again.` }
      const pending = [...drafts.values()].filter(d => d.session === session && d.filed === undefined)
      if (pending.length >= ISSUE_DRAFT_CAP) return { ok: false, code: 'full', error: `you have ${String(ISSUE_DRAFT_CAP)} unfiled drafts; file or drop some first`, next: 'File existing drafts after owner approval via `superagent_issue_file` before drafting more.' }
      const draft: IssueDraft = { id: `is-${randomBytes(4).toString('hex')}`, session, repo, title, body, atMs: now(), state: 'pending' }
      drafts.set(draft.id, draft)
      let consentHash: string | undefined
      if (deps.structuredConsent === true && deps.consentGate !== undefined) {
        consentHash = consentPayloadHash('issue', draft.id, { repo: draft.repo, title: draft.title, body: draft.body })
        deps.consentGate.register({
          kind: 'issue',
          proposalId: draft.id,
          contentHash: consentHash,
          session,
          summary: `${draft.repo}: ${draft.title}`,
          preview: draft.body,
        })
      }
      return { ok: true, ...view(draft), ...(consentHash !== undefined ? { consentHash } : {}), next: consentHash !== undefined ? '已登记结构化确认（绑定内容哈希）：等主人在界面点击「同意执行」后，再调用 superagent_issue_file。' : '把草稿给主人看；主人在本会话里亲口同意后，调用 superagent_issue_file。' }
    },
  } as never))
  ctx.tools.register(defineTool({
    name: 'superagent_issue_file',
    description: alias('superagent_issue_file', 'Team builder only: let the host file your own issue draft, only after the owner\'s own typed message in this session agreed to it (a relayed or agent message never counts). A draft is filed once.'),
    parameters: { id: { type: 'string', required: true, description: 'The draft id from superagent_issue_propose.' } },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args: unknown, value: Record<string, unknown>) => said('issue', value) },
    presentCall: () => ({ card: 'generic', title: 'issue (file)', kind: 'other', rawInput: {} }),
    execute: async (args: { id?: string }, exec: { agent?: { id: unknown }; signal?: AbortSignal }): Promise<Record<string, JsonValue>> => {
      const session = me(exec); if (session === undefined) return refused
      const draft = drafts.get(String(args.id ?? ''))
      if (draft === undefined || draft.session !== session) return { ok: false, code: 'no-draft', error: 'there is no issue draft of yours with that id', next: 'Pass the draft `id` returned by `superagent_issue_propose` in this session (or propose a new draft).' }
      if (draft.filed !== undefined) return { ok: true, already: true, ...view(draft) }
      if (draft.rejected === true) return { ok: false, code: 'rejected', error: 'this issue draft was rejected by the owner', next: 'Do not file this draft; revise with the owner and call `superagent_issue_propose` afresh if needed.' }
      if (draft.state === 'filing') return { ok: false, code: 'in-flight', error: 'this issue draft is already being filed', next: 'Wait for the in-flight `superagent_issue_file` call to finish instead of retrying.' }
      if (draft.state === 'uncertain') return { ok: false, code: 'uncertain-outcome', error: 'previous filing attempt had an indeterminate outcome; check the repository and draft a fresh issue if needed', next: `Check ${draft.repo} issues first to avoid duplicates; if absent, call \`superagent_issue_propose\` afresh.` }
      if (draft.state === 'cancelled') return { ok: false, code: 'cancelled', error: 'this issue filing was cancelled; draft and confirm afresh to retry', next: 'Call `superagent_issue_propose` and get fresh owner confirmation if you still want to file it.' }
      const useStructured = deps.structuredConsent === true && deps.consentGate !== undefined
      if (!deps.repos().includes(draft.repo)) return { ok: false, code: 'repo', error: `${draft.repo} is no longer configured for a team`, next: 'Ask the owner to re-add this repository to team settings or draft against a configured repository.' }
      if (useStructured) {
        const currentHash = consentPayloadHash('issue', draft.id, { repo: draft.repo, title: draft.title, body: draft.body })
        // Atomically claim exclusive execution ownership BEFORE any external side effect runs.
        const claimed = deps.consentGate!.claim('issue', draft.id, currentHash)
        if (!claimed.ok) {
          if (claimed.code === 'rejected') draft.rejected = true
          return { ok: false, code: claimed.code, error: claimed.error, next: consentRefusalNext('issue', claimed.code) }
        }
        if (exec.signal?.aborted === true) {
          draft.state = 'cancelled'
          deps.consentGate!.markCancelled('issue', draft.id, 'aborted before external gh call')
          return { ok: false, code: 'cancelled', error: 'issue filing was cancelled before starting', next: 'Nothing was filed; call `superagent_issue_propose` and confirm afresh if still needed.' }
        }
      } else {
        // D10: the owner's own typed message, newer than the draft; a relayed or agent message never counts.
        const person = deps.personMessage(session)
        if (person === undefined) return { ok: false, code: 'not-the-owner', error: 'this files only in a turn answering the owner\'s own message', next: 'Wait for the owner to reply directly in this builder session, then call `superagent_issue_file`.' }
        if (person.atMs <= draft.atMs) return { ok: false, code: 'not-yet', error: 'the owner has not replied since this draft: show it to them and wait', next: 'Show the draft to the owner and wait for their reply before calling `superagent_issue_file`.' }
      }
      // Establish exclusive in-flight state synchronously before invoking the async external transport.
      draft.state = 'filing'
      const body = `${draft.body}\n\n---\n由 superagent 组队顾问起草，主人在会话中同意后由宿主提交。`
      let out: { html_url?: unknown; number?: unknown }
      try {
        const ghPromise = deps.gh(['api', '-X', 'POST', `repos/${draft.repo}/issues`, '-f', `title=${draft.title}`, '-f', `body=${body}`])
        const raw = exec.signal === undefined
          ? await ghPromise
          : await new Promise<string>((resolve, reject) => {
            const onAbort = (): void => { reject(Object.assign(new Error('issue filing cancelled'), { name: 'AbortError' })) }
            if (exec.signal!.aborted) { onAbort(); return }
            exec.signal!.addEventListener('abort', onAbort, { once: true })
            ghPromise.then(
              val => { exec.signal!.removeEventListener('abort', onAbort); resolve(val) },
              err => { exec.signal!.removeEventListener('abort', onAbort); reject(err) },
            )
          })
        out = JSON.parse(raw) as typeof out
      } catch (error) {
        const isAbort = (error as { name?: unknown } | null)?.name === 'AbortError' || exec.signal?.aborted === true
        const msg = String((error as Error)?.message ?? error).split('\n')[0]!.slice(0, 200)
        if (useStructured) {
          if (isAbort) {
            draft.state = 'cancelled'
            deps.consentGate!.markCancelled('issue', draft.id, `cancelled during gh call: ${msg}`)
            return { ok: false, code: 'cancelled', error: `issue filing was cancelled (${msg}); check external state before re-proposing`, next: `Check ${draft.repo} issues before re-proposing with \`superagent_issue_propose\`.` }
          }
          draft.state = 'uncertain'
          deps.consentGate!.markUncertain('issue', draft.id, `gh transport failed: ${msg}`)
          return { ok: false, code: 'uncertain-outcome', error: `external issue filing outcome is indeterminate (gh: ${msg}); check the repository before re-proposing`, next: `Check ${draft.repo} issues first; only call \`superagent_issue_propose\` afresh if it was not created.` }
        }
        draft.state = 'pending'
        return { ok: false, code: 'gh', error: `the host could not file it (gh: ${msg}); the draft is kept`, next: `Verify host \`gh auth status\` / network connectivity and retry \`superagent_issue_file\` with id "${draft.id}".` }
      }
      if (typeof out.html_url !== 'string' || typeof out.number !== 'number') {
        if (useStructured) {
          draft.state = 'uncertain'
          deps.consentGate!.markUncertain('issue', draft.id, 'gh answered without an issue url/number')
          return { ok: false, code: 'uncertain-outcome', error: 'gh answered without an issue; external outcome is indeterminate — check the repository before re-proposing', next: `Check ${draft.repo} issues first; only call \`superagent_issue_propose\` afresh if it was not created.` }
        }
        draft.state = 'pending'
        return { ok: false, code: 'gh', error: 'gh answered without an issue; the draft is kept', next: `Check ${draft.repo} issues and host \`gh\` auth before retrying \`superagent_issue_file\` with id "${draft.id}".` }
      }
      if (useStructured) deps.consentGate!.complete('issue', draft.id)
      draft.state = 'filed'
      draft.filed = { url: out.html_url, number: out.number }
      return { ok: true, ...view(draft) }
    },
  } as never))
  // #967: drafts live only in this process; one that is filed, rejected, failed for good or from before a restart is over.
  return { draftOpen: id => { const draft = drafts.get(id); return draft !== undefined && draft.state === 'pending' && draft.filed === undefined && draft.rejected !== true } }
}
