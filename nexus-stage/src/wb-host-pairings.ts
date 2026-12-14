/**
 * #838 S2e: browser-owner host-pairing panel for `GET/POST /__dsh_a2a/pair`.
 *
 * Host pairing stays strictly browser-owner-only (`delegate: false` on the host): this panel shows the host's own
 * pairing identity, issues one-time invites, lets the owner inspect full 64-hex fingerprints and ops of pending
 * inbound proposals before confirming or rejecting, and runs bilateral link-check / unpair / revoke (with opt-in
 * network rollback) on paired hosts. Every string from the host is rendered strictly via `textContent`.
 * @module
 */

type Json = Record<string, unknown>

const PAIR_ID_RE = /^pair_[0-9a-f]{16}$/
const FP8_RE = /^[0-9a-f]{8}$/
const FP64_RE = /^[0-9a-f]{64}$/

export interface HostPairOp {
  readonly op: string
  readonly params: Readonly<Record<string, unknown>>
}

export interface PendingHostPairRow {
  readonly pairId: string
  readonly source: string
  readonly fromUrl: string
  readonly peer: {
    readonly id: string
    readonly name: string
    readonly team: string
    readonly fp8: string
    readonly fingerprint: string
  }
  readonly ops: readonly HostPairOp[]
  readonly receivedAt: number
  readonly expires: number
}

export interface PairedHostRow {
  readonly id: string
  readonly name: string
  readonly team: string
  readonly baseUrl: string
  readonly fingerprint: string
  readonly pairedAt: string
  readonly revokedAt: string | null
  readonly hasAppliedNetwork: boolean
}

export interface OwnHostPairInfo {
  readonly hostId: string
  readonly team: string
  readonly fp8: string
  readonly fingerprint: string
  readonly addresses: readonly string[]
}

export interface HostPairState {
  readonly own: OwnHostPairInfo
  readonly autoAdmit: boolean
  readonly canLinkCheck: boolean
  readonly pending: readonly PendingHostPairRow[]
  readonly paired: { readonly ok: true; readonly peers: readonly PairedHostRow[] } | { readonly ok: false; readonly code: string }
}

export interface HostPairingsDeps {
  /** GET /__dsh_a2a/pair */
  read(): Promise<{ readonly status: number; readonly body: Json }>
  /** POST /__dsh_a2a/pair */
  act(body: Json): Promise<{ readonly status: number; readonly body: Json }>
}

export interface HostPairingsPanel {
  readonly root: HTMLElement
  refresh(): Promise<void>
  /** How many inbound host-pairing proposals wait for the browser owner. */
  waiting(): number
}

function isRecord(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function safeHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return false
  try {
    const u = new URL(value)
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.username === '' && u.password === ''
  } catch {
    return false
  }
}

function nonEmptyText(value: unknown, max = 256): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= max
}

/** Validate one pending inbound host-pairing proposal row; malformed rows return undefined and are never rendered. */
export function pendingHostPairOf(raw: unknown): PendingHostPairRow | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.pairId !== 'string' || !PAIR_ID_RE.test(raw.pairId)) return undefined
  if (!safeHttpUrl(raw.fromUrl)) return undefined
  if (!isRecord(raw.peer)) return undefined
  const peer = raw.peer
  if (!nonEmptyText(peer.name) || !nonEmptyText(peer.team)) return undefined
  if (typeof peer.fp8 !== 'string' || !FP8_RE.test(peer.fp8)) return undefined
  if (typeof peer.fingerprint !== 'string' || !FP64_RE.test(peer.fingerprint)) return undefined
  if (!Array.isArray(raw.ops)) return undefined
  const ops: HostPairOp[] = []
  for (const item of raw.ops) {
    if (!isRecord(item) || !nonEmptyText(item.op, 64) || !isRecord(item.params)) return undefined
    ops.push({ op: item.op, params: item.params })
  }
  if (typeof raw.receivedAt !== 'number' || !Number.isFinite(raw.receivedAt)) return undefined
  if (typeof raw.expires !== 'number' || !Number.isFinite(raw.expires)) return undefined
  return {
    pairId: raw.pairId,
    source: typeof raw.source === 'string' ? raw.source : '',
    fromUrl: raw.fromUrl,
    peer: {
      id: typeof peer.id === 'string' ? peer.id : '',
      name: peer.name,
      team: peer.team,
      fp8: peer.fp8,
      fingerprint: peer.fingerprint,
    },
    ops,
    receivedAt: raw.receivedAt,
    expires: raw.expires,
  }
}

/** Validate one persisted paired-peer row; malformed rows return undefined and are never rendered. */
export function pairedHostOf(raw: unknown): PairedHostRow | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.id !== 'string' || !PAIR_ID_RE.test(raw.id)) return undefined
  if (!nonEmptyText(raw.name) || !nonEmptyText(raw.team)) return undefined
  if (!safeHttpUrl(raw.baseUrl)) return undefined
  if (typeof raw.fingerprint !== 'string' || !FP8_RE.test(raw.fingerprint)) return undefined
  if (typeof raw.pairedAt !== 'string' || Number.isNaN(Date.parse(raw.pairedAt))) return undefined
  if (raw.revokedAt !== null && (typeof raw.revokedAt !== 'string' || Number.isNaN(Date.parse(raw.revokedAt)))) return undefined
  const applied = isRecord(raw.appliedNetwork) ? raw.appliedNetwork : undefined
  const hasAppliedNetwork = applied !== undefined && (
    (Array.isArray(applied.addedPeers) && applied.addedPeers.length > 0)
    || (Array.isArray(applied.addedAudiences) && applied.addedAudiences.length > 0)
    || (Array.isArray(applied.claimByPeerChanges) && applied.claimByPeerChanges.length > 0)
  )
  return {
    id: raw.id,
    name: raw.name,
    team: raw.team,
    baseUrl: raw.baseUrl,
    fingerprint: raw.fingerprint,
    pairedAt: raw.pairedAt,
    revokedAt: raw.revokedAt,
    hasAppliedNetwork,
  }
}

/** Validate the `GET /__dsh_a2a/pair` snapshot; fails closed (`undefined`) if required structure is invalid. */
export function hostPairStateOf(raw: unknown): HostPairState | undefined {
  if (!isRecord(raw) || raw.ok !== true || !isRecord(raw.own) || !isRecord(raw.paired)) return undefined
  const own = raw.own
  if (!nonEmptyText(own.hostId) || !nonEmptyText(own.team)) return undefined
  if (typeof own.fp8 !== 'string' || !FP8_RE.test(own.fp8)) return undefined
  if (typeof own.fingerprint !== 'string' || !FP64_RE.test(own.fingerprint)) return undefined
  const addresses = Array.isArray(own.addresses) ? own.addresses.filter(safeHttpUrl) : []
  const pending = Array.isArray(raw.pending)
    ? raw.pending.map(pendingHostPairOf).filter((row): row is PendingHostPairRow => row !== undefined)
    : []
  let paired: HostPairState['paired']
  if (raw.paired.ok === true && Array.isArray(raw.paired.peers)) {
    paired = { ok: true, peers: raw.paired.peers.map(pairedHostOf).filter((row): row is PairedHostRow => row !== undefined) }
  } else {
    paired = { ok: false, code: typeof raw.paired.code === 'string' ? raw.paired.code : 'unreadable' }
  }
  return {
    own: { hostId: own.hostId, team: own.team, fp8: own.fp8, fingerprint: own.fingerprint, addresses },
    autoAdmit: raw.autoAdmit === true,
    canLinkCheck: raw.canLinkCheck === true,
    pending,
    paired,
  }
}

export interface SafeInviteSummary {
  readonly v?: number
  readonly fingerprint?: string
  readonly addresses: readonly string[]
  readonly expiresAt?: string
}

/**
 * Strict field allowlist for invite metadata rendered in the DOM: never copies or renders
 * one-time pairing `code`, `apiKey`, `secret`, `token`, `privateKey`, or arbitrary extra fields.
 */
export function safeInviteSummaryOf(raw: unknown): SafeInviteSummary | undefined {
  if (!isRecord(raw)) return undefined
  const v = typeof raw.v === 'number' && Number.isInteger(raw.v) && raw.v > 0 ? raw.v : undefined
  const fingerprint = typeof raw.fingerprint === 'string' && FP64_RE.test(raw.fingerprint) ? raw.fingerprint : undefined
  const addresses = Array.isArray(raw.addresses) ? raw.addresses.filter(safeHttpUrl) : []
  const expiresAt = typeof raw.expires === 'number' && Number.isFinite(raw.expires) ? new Date(raw.expires).toISOString() : undefined
  return {
    ...(v !== undefined ? { v } : {}),
    ...(fingerprint !== undefined ? { fingerprint } : {}),
    addresses,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className !== undefined) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function formatOp(op: HostPairOp): string {
  const parts = Object.entries(op.params).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
  return parts.length > 0 ? `${op.op}(${parts.join(', ')})` : op.op
}

function formatRefusal(status: number, body: Json): string {
  if (status === 401 || status === 403) {
    const detail = typeof body.error === 'string' && body.error.trim() !== '' ? `（${body.error.trim()}）` : ''
    const next = typeof body.next === 'string' && body.next.trim() !== '' ? ` · 下一步：${body.next.trim()}` : ''
    return `需要你在这台节点的浏览器里以属主身份登录后操作${detail}${next}`
  }
  const error = typeof body.error === 'string' && body.error.trim() !== '' ? body.error.trim() : `HTTP ${String(status)}`
  const next = typeof body.next === 'string' && body.next.trim() !== '' ? ` · 下一步：${body.next.trim()}` : ''
  return `${error}${next}`
}

function formatLinkCheck(raw: unknown): string {
  if (!isRecord(raw)) return '体检结果未知'
  const out = isRecord(raw.outbound) ? raw.outbound : undefined
  const inb = isRecord(raw.inbound) ? raw.inbound : undefined
  const side = (label: string, row: Json | undefined): string => {
    if (row === undefined) return `${label}: unknown`
    const st = typeof row.status === 'string' ? row.status : 'unknown'
    const reason = typeof row.reason === 'string' && row.reason !== '' ? `(${row.reason})` : ''
    return `${label}: ${st}${reason}`
  }
  return `${raw.ok === true ? '双向通过' : '双向未完全通过'} · ${side('出站', out)} · ${side('入站', inb)}`
}

export function createHostPairingsPanel(deps: HostPairingsDeps): HostPairingsPanel {
  const root = el('section', 'wb-led-group wb-host-pairings')
  root.dataset.group = 'host-pairings'
  const head = el('div', 'wb-led-group-head')
  head.append(el('span', undefined, '跨主机配对（#838）'))
  const hint = el('div', 'wb-sa-hint', '仅本机浏览器属主可生成一次性邀请码、确认待处理提议或解除/吊销已配对主机；请先核对完整 64 位公钥指纹再确认。')
  const ownBox = el('div', 'wb-host-pair-own')
  const inviteBar = el('div', 'wb-host-pair-invite-bar')
  const inviteBtn = el('button', 'wb-sa-btn', '生成一次性邀请码')
  inviteBtn.type = 'button'
  const inviteOut = el('pre', 'wb-host-pair-invite-out')
  inviteOut.hidden = true
  inviteBar.append(inviteBtn)
  const pendingSection = el('div', 'wb-host-pair-pending')
  const pairedSection = el('div', 'wb-host-pair-paired')
  const statusLine = el('div', 'wb-sa-status')
  root.append(head, hint, ownBox, inviteBar, inviteOut, pendingSection, pairedSection, statusLine)

  let waitingCount = 0
  let busy = false

  async function runAction(payload: Json, onOk: (body: Json) => void, refreshAfter = true): Promise<void> {
    if (busy) return
    busy = true
    statusLine.textContent = '正在提交…'
    try {
      const res = await deps.act(payload)
      if (res.status >= 200 && res.status < 300 && res.body.ok === true) {
        onOk(res.body)
        if (refreshAfter) await refresh()
      } else {
        statusLine.textContent = formatRefusal(res.status, res.body)
      }
    } catch (error) {
      statusLine.textContent = `请求失败：${error instanceof Error ? error.message : String(error)}`
    } finally {
      busy = false
    }
  }

  inviteBtn.addEventListener('click', () => {
    void runAction({ action: 'invite' }, body => {
      const summary = safeInviteSummaryOf(body.invite)
      if (summary !== undefined) {
        const lines: string[] = ['一次性邀请已创建（配对码与凭据不在页面明文渲染）。']
        if (summary.v !== undefined) lines.push(`版本：v${String(summary.v)}`)
        if (summary.fingerprint !== undefined) lines.push(`本机指纹：${summary.fingerprint}`)
        if (summary.addresses.length > 0) lines.push(`可连接地址：${summary.addresses.join(', ')}`)
        if (summary.expiresAt !== undefined) lines.push(`有效期至：${summary.expiresAt}`)
        inviteOut.hidden = false
        inviteOut.textContent = lines.join('\n')
        statusLine.textContent = summary.expiresAt !== undefined
          ? `已生成一次性邀请（有效期至 ${summary.expiresAt}）`
          : '已生成一次性邀请'
      } else {
        inviteOut.hidden = true
        inviteOut.textContent = ''
        statusLine.textContent = '已生成一次性邀请'
      }
    }, false)
  })

  function renderPending(state: HostPairState): void {
    pendingSection.replaceChildren()
    pendingSection.append(el('div', 'wb-host-pair-subhead', `待确认配对提议（${String(state.pending.length)}）`))
    if (state.pending.length === 0) {
      pendingSection.append(el('div', 'wb-sa-empty', '当前无待确认的跨主机配对提议。'))
      return
    }
    for (const item of state.pending) {
      const card = el('div', 'wb-host-pair-card')
      card.dataset.pairId = item.pairId
      card.append(
        el('div', 'wb-host-pair-title', `${item.peer.name} (${item.peer.team}@${item.peer.fp8}) · ${item.pairId}`),
        el('div', 'wb-host-pair-meta', `来源地址：${item.fromUrl}`),
        el('div', 'wb-host-pair-fp', `完整指纹：${item.peer.fingerprint}`),
        el('div', 'wb-host-pair-ops', `本机变更：${item.ops.length > 0 ? item.ops.map(formatOp).join(' ; ') : '无'}`),
        el('div', 'wb-host-pair-exp', `过期时间：${new Date(item.expires).toISOString()}`),
      )
      const actions = el('div', 'wb-host-pair-actions')
      const acceptBtn = el('button', 'wb-sa-btn is-primary', '同意配对')
      acceptBtn.type = 'button'
      acceptBtn.addEventListener('click', () => {
        const payload: Json = state.canLinkCheck
          ? { action: 'accept', pairId: item.pairId, verifyLink: true }
          : { action: 'accept', pairId: item.pairId }
        void runAction(payload, body => {
          const check = body.linkCheck !== undefined ? ` · ${formatLinkCheck(body.linkCheck)}` : ''
          statusLine.textContent = `已同意配对 ${item.pairId}（立即生效）${check}`
        })
      })
      const rejectBtn = el('button', 'wb-sa-btn', '拒绝')
      rejectBtn.type = 'button'
      rejectBtn.addEventListener('click', () => {
        void runAction({ action: 'reject', pairId: item.pairId }, () => {
          statusLine.textContent = `已拒绝配对提议 ${item.pairId}`
        })
      })
      actions.append(acceptBtn, rejectBtn)
      card.append(actions)
      pendingSection.append(card)
    }
  }

  function renderPaired(state: HostPairState): void {
    pairedSection.replaceChildren()
    if (!state.paired.ok) {
      pairedSection.append(
        el('div', 'wb-host-pair-subhead', '已配对主机'),
        el('div', 'wb-sa-warn', `配对记录文件不可读（${state.paired.code}），已拒绝静默视为空列表；请修复 paired-peers.json 后刷新。`),
      )
      return
    }
    pairedSection.append(el('div', 'wb-host-pair-subhead', `已配对主机（${String(state.paired.peers.length)}）`))
    if (state.paired.peers.length === 0) {
      pairedSection.append(el('div', 'wb-sa-empty', '尚无已配对主机。'))
      return
    }
    for (const peer of state.paired.peers) {
      const card = el('div', 'wb-host-pair-card')
      card.dataset.pairedId = peer.id
      const stateLabel = peer.revokedAt === null ? '已配对' : `已吊销（${peer.revokedAt}）`
      card.append(
        el('div', 'wb-host-pair-title', `${peer.name} (${peer.team}@${peer.fingerprint}) · ${stateLabel}`),
        el('div', 'wb-host-pair-meta', `地址：${peer.baseUrl} · 配对号：${peer.id}`),
      )
      if (peer.revokedAt === null) {
        const actions = el('div', 'wb-host-pair-actions')
        let rollbackBox: HTMLInputElement | undefined
        if (peer.hasAppliedNetwork) {
          const label = el('label', 'wb-host-pair-rollback')
          rollbackBox = document.createElement('input')
          rollbackBox.type = 'checkbox'
          label.append(rollbackBox, document.createTextNode('同时回滚本次配对写入的网络配置'))
          actions.append(label)
        }
        if (state.canLinkCheck) {
          const checkBtn = el('button', 'wb-sa-btn', '双向体检')
          checkBtn.type = 'button'
          checkBtn.addEventListener('click', () => {
            void runAction({ action: 'link-check', id: peer.id }, body => {
              statusLine.textContent = `${peer.name}：${formatLinkCheck(body.linkCheck)}`
            }, false)
          })
          actions.append(checkBtn)
        }
        const unpairBtn = el('button', 'wb-sa-btn', '解除配对')
        unpairBtn.type = 'button'
        unpairBtn.addEventListener('click', () => {
          const payload: Json = rollbackBox?.checked === true
            ? { action: 'unpair', id: peer.id, rollbackNetwork: true }
            : { action: 'unpair', id: peer.id }
          void runAction(payload, () => {
            statusLine.textContent = `已解除配对 ${peer.id}`
          })
        })
        const revokeBtn = el('button', 'wb-sa-btn is-danger', '吊销')
        revokeBtn.type = 'button'
        revokeBtn.addEventListener('click', () => {
          const payload: Json = rollbackBox?.checked === true
            ? { action: 'revoke', id: peer.id, rollbackNetwork: true }
            : { action: 'revoke', id: peer.id }
          void runAction(payload, () => {
            statusLine.textContent = `已吊销配对 ${peer.id}`
          })
        })
        actions.append(unpairBtn, revokeBtn)
        card.append(actions)
      }
      pairedSection.append(card)
    }
  }

  async function refresh(): Promise<void> {
    try {
      const res = await deps.read()
      if (res.status < 200 || res.status >= 300 || res.body.ok !== true) {
        waitingCount = 0
        ownBox.replaceChildren()
        pendingSection.replaceChildren()
        pairedSection.replaceChildren()
        statusLine.textContent = formatRefusal(res.status, res.body)
        return
      }
      const state = hostPairStateOf(res.body)
      if (state === undefined) {
        waitingCount = 0
        statusLine.textContent = '宿主的配对状态格式异常，未渲染。'
        return
      }
      waitingCount = state.pending.length
      ownBox.replaceChildren(
        el('div', 'wb-host-pair-own-id', `本机身份：${state.own.hostId} · 指纹：${state.own.fingerprint}`),
        el('div', 'wb-host-pair-own-addr', `已确认地址：${state.own.addresses.length > 0 ? state.own.addresses.join(', ') : '（无）'} · 自动准入：${state.autoAdmit ? '开' : '关'}`),
      )
      renderPending(state)
      renderPaired(state)
    } catch (error) {
      waitingCount = 0
      statusLine.textContent = `读取配对状态失败：${error instanceof Error ? error.message : String(error)}`
    }
  }

  return { root, refresh, waiting: () => waitingCount }
}
