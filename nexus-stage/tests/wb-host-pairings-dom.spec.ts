// @vitest-environment jsdom
/**
 * #838 S2e: browser-owner host-pairing panel DOM & strict parser tests.
 * Verifies XSS-safe text rendering, malformed-row fail-closed filtering, invite generation,
 * pending accept/reject, bilateral link-check, unpair/revoke with opt-in rollback, and refusal display.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  createHostPairingsPanel,
  hostPairStateOf,
  issuedInviteOf,
  pairedHostOf,
  pendingHostPairOf,
  safeInviteSummaryOf,
} from '../src/wb-host-pairings.ts'

const XSS = '<img src=x onerror="window.__pwned=1">'
const FP64_OWN = 'a'.repeat(64)
const FP64_PEER = 'b'.repeat(64)
const flush = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve() }
const button = (root: Element, text: string): HTMLButtonElement =>
  Array.from(root.querySelectorAll('button')).find(b => (b.textContent ?? '') === text)!

function pendingRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pairId: 'pair_0123456789abcdef',
    source: '10.0.0.2',
    fromUrl: 'http://10.0.0.2:3080',
    peer: {
      id: 'peer@bbbbbbbb',
      name: `peer-host${XSS}`,
      team: 'peer',
      fp8: 'bbbbbbbb',
      fingerprint: FP64_PEER,
    },
    ops: [{ op: 'network.peer.add', params: { url: 'http://10.0.0.2:3080' } }],
    receivedAt: Date.parse('2026-12-14T10:00:00.000Z'),
    expires: Date.parse('2026-12-15T10:00:00.000Z'),
    ...over,
  }
}

function pairedRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'pair_fedcba9876543210',
    name: `paired-host${XSS}`,
    team: 'ops',
    baseUrl: 'http://10.0.0.3:3080',
    fingerprint: 'cccccccc',
    pairedAt: '2026-12-14T08:00:00.000Z',
    revokedAt: null,
    appliedNetwork: { addedPeers: ['http://10.0.0.3:3080'] },
    ...over,
  }
}

function snapshot(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    own: {
      hostId: 'dsh@aaaaaaaa',
      team: 'dsh',
      fp8: 'aaaaaaaa',
      fingerprint: FP64_OWN,
      addresses: ['http://10.0.0.1:3080'],
    },
    autoAdmit: false,
    canLinkCheck: true,
    pending: [],
    paired: { ok: true, peers: [] },
    ...over,
  }
}

describe('#838 S2e host pairings panel', () => {
  it('strict parsers reject malformed rows, unsafe URLs, and invalid fingerprints', () => {
    expect(pendingHostPairOf(pendingRow())).toMatchObject({ pairId: 'pair_0123456789abcdef' })
    expect(pendingHostPairOf(pendingRow({ pairId: 'bad-id' }))).toBeUndefined()
    expect(pendingHostPairOf(pendingRow({ fromUrl: 'javascript:alert(1)' }))).toBeUndefined()
    expect(pendingHostPairOf(pendingRow({ fromUrl: 'http://user:pass@10.0.0.2:3080' }))).toBeUndefined()
    expect(pendingHostPairOf(pendingRow({ peer: { name: 'p', team: 't', fp8: 'bbbbbbbb', fingerprint: 'short' } }))).toBeUndefined()
    expect(pendingHostPairOf(pendingRow({ ops: 'not-an-array' }))).toBeUndefined()

    expect(pairedHostOf(pairedRow())).toMatchObject({ id: 'pair_fedcba9876543210', hasAppliedNetwork: true })
    expect(pairedHostOf(pairedRow({ id: 'bad' }))).toBeUndefined()
    expect(pairedHostOf(pairedRow({ baseUrl: 'ftp://10.0.0.3' }))).toBeUndefined()
    expect(pairedHostOf(pairedRow({ fingerprint: 'zzzzzzzz' }))).toBeUndefined()
    expect(pairedHostOf(pairedRow({ appliedNetwork: {} }))).toMatchObject({ hasAppliedNetwork: false })

    const unreadable = hostPairStateOf(snapshot({ paired: { ok: false, code: 'unreadable' } }))
    expect(unreadable?.paired).toEqual({ ok: false, code: 'unreadable' })
    expect(hostPairStateOf({ ok: false })).toBeUndefined()

    const invite = safeInviteSummaryOf({
      v: 1,
      code: 'PAIR-CODE-SECRET',
      apiKey: 'API-KEY-SECRET',
      secret: 'RAW-SECRET',
      fingerprint: FP64_OWN,
      addresses: ['http://10.0.0.1:3080', 'http://u:p@10.0.0.1:3080', 'javascript:alert(1)'],
      expires: Date.parse('2026-12-14T12:15:00.000Z'),
    })
    expect(invite).toEqual({
      v: 1,
      fingerprint: FP64_OWN,
      addresses: ['http://10.0.0.1:3080'],
      expiresAt: '2026-12-14T12:15:00.000Z',
    })
    expect(safeInviteSummaryOf('bad')).toBeUndefined()

    expect(issuedInviteOf({
      v: 1,
      nonce: 'nonce-abc',
      code: 'DROP-ME',
      apiKey: 'DROP-ME',
      fingerprint: FP64_OWN,
      addresses: ['http://10.0.0.1:3080', 'http://u:p@10.0.0.1:3080'],
      expires: Date.parse('2026-12-14T12:15:00.000Z'),
    })).toEqual({
      v: 1,
      nonce: 'nonce-abc',
      fingerprint: FP64_OWN,
      addresses: ['http://10.0.0.1:3080'],
      expires: Date.parse('2026-12-14T12:15:00.000Z'),
    })
    expect(issuedInviteOf({ v: 1, fingerprint: FP64_OWN, addresses: [], expires: Date.parse('2026-12-14T12:15:00.000Z') })).toBeUndefined()
  })

  it('renders both empty-state messages when pending and paired lists are both empty', async () => {
    const panel = createHostPairingsPanel({
      read: async () => ({ status: 200, body: snapshot({ pending: [], paired: { ok: true, peers: [] } }) }),
      act: async () => ({ status: 200, body: { ok: true } }),
    })
    document.body.replaceChildren(panel.root)
    await panel.refresh(); await flush()

    expect(panel.waiting()).toBe(0)
    const pendingBox = panel.root.querySelector('.wb-host-pair-pending')
    const pairedBox = panel.root.querySelector('.wb-host-pair-paired')
    expect(pendingBox?.textContent).toContain('待确认配对提议（0）')
    expect(pendingBox?.textContent).toContain('当前无待确认的跨主机配对提议。')
    expect(pairedBox?.textContent).toContain('已配对主机（0）')
    expect(pairedBox?.textContent).toContain('尚无已配对主机。')
  })

  it('renders host identity, full fingerprints, ops, and paired hosts as safe text (zero HTML injection)', async () => {
    const panel = createHostPairingsPanel({
      read: async () => ({ status: 200, body: snapshot({ pending: [pendingRow()], paired: { ok: true, peers: [pairedRow()] } }) }),
      act: async () => ({ status: 200, body: { ok: true } }),
    })
    document.body.replaceChildren(panel.root)
    await panel.refresh(); await flush()

    expect(panel.waiting()).toBe(1)
    expect(panel.root.querySelector('img')).toBeNull()
    expect(panel.root.textContent).toContain(XSS)
    expect(panel.root.textContent).toContain(FP64_OWN)
    expect(panel.root.textContent).toContain(FP64_PEER)
    expect(panel.root.textContent).toContain('network.peer.add(url=http://10.0.0.2:3080)')
    expect(panel.root.textContent).toContain('http://10.0.0.3:3080')
  })

  it('surfaces unreadable paired-peers.json explicitly instead of rendering an empty list', async () => {
    const panel = createHostPairingsPanel({
      read: async () => ({ status: 200, body: snapshot({ paired: { ok: false, code: 'unreadable' } }) }),
      act: async () => ({ status: 200, body: { ok: true } }),
    })
    document.body.replaceChildren(panel.root)
    await panel.refresh(); await flush()
    expect(panel.root.textContent).toContain('配对记录文件不可读（unreadable）')
  })

  it('dispatches invite (clipboard handoff without DOM nonce + anti-duplicate guard), accept, reject, link-check, unpair, and revoke', async () => {
    let clock = Date.parse('2026-12-14T12:00:00.000Z')
    const inviteExp = Date.parse('2026-12-14T12:15:00.000Z')
    let state = snapshot({ pending: [pendingRow()], paired: { ok: true, peers: [pairedRow()] } })
    const copy = vi.fn(async (_text: string) => {})
    const act = vi.fn(async (body: Record<string, unknown>) => {
      if (body.action === 'invite') {
        return {
          status: 200,
          body: {
            ok: true,
            invite: {
              v: 1,
              nonce: 'NONCE-LIVE-123456',
              code: 'PAIR-CODE-SECRET-9999',
              apiKey: 'API-KEY-SECRET-8888',
              secret: 'RAW-SECRET-7777',
              privateKey: 'PRIV-KEY-6666',
              token: 'BEARER-TOKEN-5555',
              fingerprint: FP64_OWN,
              addresses: ['http://10.0.0.1:3080', 'http://u:LEAKPASS@10.0.0.1:3080'],
              expires: inviteExp,
            },
          },
        }
      }
      if (body.action === 'accept') {
        state = snapshot({ pending: [], paired: { ok: true, peers: [pairedRow()] } })
        return { status: 200, body: { ok: true, linkCheck: { ok: true, outbound: { status: 'ok' }, inbound: { status: 'ok' } } } }
      }
      if (body.action === 'link-check') {
        return { status: 200, body: { ok: true, linkCheck: { ok: false, outbound: { status: 'ok' }, inbound: { status: 'degraded', reason: 'audience-miss' } } } }
      }
      return { status: 200, body: { ok: true } }
    })
    const panel = createHostPairingsPanel({ read: async () => ({ status: 200, body: state }), act, copy, now: () => clock })
    document.body.replaceChildren(panel.root)
    await panel.refresh(); await flush()

    const issueBtn = button(panel.root, '生成一次性邀请码')
    const copyBtn = button(panel.root, '复制完整邀请给对端')
    expect(copyBtn.hidden).toBe(true)

    issueBtn.click(); await flush()
    expect(act).toHaveBeenCalledWith({ action: 'invite' })
    expect(issueBtn.disabled).toBe(true)
    expect(copyBtn.hidden).toBe(false)

    // Allowlisted metadata renders safely; nonce, pairing code, apiKey, and secret fields NEVER enter the DOM.
    expect(panel.root.textContent).toContain('2026-12-14T12:15:00.000Z')
    expect(panel.root.textContent).toContain('http://10.0.0.1:3080')
    for (const secret of ['NONCE-LIVE-123456', 'PAIR-CODE-SECRET-9999', 'API-KEY-SECRET-8888', 'RAW-SECRET-7777', 'PRIV-KEY-6666', 'BEARER-TOKEN-5555', 'LEAKPASS']) {
      expect(panel.root.textContent, secret).not.toContain(secret)
      expect(panel.root.innerHTML, secret).not.toContain(secret)
    }

    // Clipboard handoff delivers the exact parseInviteInput-compatible payload (with nonce) and strips extra secrets.
    copyBtn.click(); await flush()
    expect(copy).toHaveBeenCalledTimes(1)
    const copiedText = copy.mock.calls[0]![0]!
    expect(JSON.parse(copiedText)).toEqual({
      v: 1,
      nonce: 'NONCE-LIVE-123456',
      fingerprint: FP64_OWN,
      addresses: ['http://10.0.0.1:3080'],
      expires: inviteExp,
    })
    for (const extra of ['PAIR-CODE-SECRET-9999', 'API-KEY-SECRET-8888', 'RAW-SECRET-7777', 'PRIV-KEY-6666', 'BEARER-TOKEN-5555', 'LEAKPASS']) {
      expect(copiedText, extra).not.toContain(extra)
    }
    // DOM still never holds the nonce even after copying.
    expect(panel.root.textContent).not.toContain('NONCE-LIVE-123456')

    // Anti-duplicate guard: re-clicking while the active invite is unexpired does NOT mint another live invite on the host.
    issueBtn.disabled = false
    issueBtn.click(); await flush()
    expect(act.mock.calls.filter(c => c[0]?.action === 'invite')).toHaveLength(1)
    expect(issueBtn.disabled).toBe(true)

    // Once the invite expires, refresh clears the stale handoff and re-enables issuing a fresh invite.
    clock = inviteExp + 1_000
    await panel.refresh(); await flush()
    expect(issueBtn.disabled).toBe(false)
    expect(copyBtn.hidden).toBe(true)

    button(panel.root, '同意配对').click(); await flush(); await flush()
    expect(act).toHaveBeenCalledWith({ action: 'accept', pairId: 'pair_0123456789abcdef', verifyLink: true })
    expect(panel.root.textContent).toContain('双向通过')
    expect(panel.waiting()).toBe(0)

    button(panel.root, '双向体检').click(); await flush()
    expect(act).toHaveBeenCalledWith({ action: 'link-check', id: 'pair_fedcba9876543210' })
    expect(panel.root.textContent).toContain('degraded(audience-miss)')

    const checkbox = panel.root.querySelector('input[type="checkbox"]') as HTMLInputElement
    checkbox.checked = true
    button(panel.root, '解除配对').click(); await flush(); await flush()
    expect(act).toHaveBeenCalledWith({ action: 'unpair', id: 'pair_fedcba9876543210', rollbackNetwork: true })

    button(panel.root, '吊销').click(); await flush(); await flush()
    expect(act).toHaveBeenCalledWith({ action: 'revoke', id: 'pair_fedcba9876543210' })

    const checkboxAfterRefresh = panel.root.querySelector('input[type="checkbox"]') as HTMLInputElement
    checkboxAfterRefresh.checked = true
    button(panel.root, '吊销').click(); await flush(); await flush()
    expect(act).toHaveBeenCalledWith({ action: 'revoke', id: 'pair_fedcba9876543210', rollbackNetwork: true })

    // Verify reject path on a fresh pending proposal.
    state = snapshot({ pending: [pendingRow({ pairId: 'pair_1111222233334444' })] })
    await panel.refresh(); await flush()
    button(panel.root, '拒绝').click(); await flush(); await flush()
    expect(act).toHaveBeenCalledWith({ action: 'reject', pairId: 'pair_1111222233334444' })
  })

  it('#1477 3b-5: a proposal through a relay is marked with its offer, and accepted only on the fingerprint and address the owner gives', async () => {
    const period = ['2026-12-20T00:00:00.000Z', '2027-01-20T00:00:00.000Z']
    const text = JSON.stringify(['a2a-relay-offer/1', 'f'.repeat(64), '1766275200000',
      ['grant_00000000000000c3', '1', ['direct', 'pair'], ...period], ['grant_00000000000000d4', '2', ['direct'], period[0], '2027-01-10T00:00:00.000Z'],
      FP64_PEER, 'http://10.0.0.2:3080', FP64_OWN, 'http://10.0.0.1:3080'])
    const relay = { pairId: 'pair_00000000000000b2', offer: { text, signature: 'c2ln' } }
    expect(pendingHostPairOf(pendingRow({ ops: [], relay }))?.relay).toEqual({
      pairId: 'pair_00000000000000b2', sourceUrl: 'http://10.0.0.2:3080',
      grant: { scope: ['direct', 'pair'], notBefore: period[0], expiresAt: period[1], generation: '1' },
      back: { scope: ['direct'], notBefore: period[0], expiresAt: '2027-01-10T00:00:00.000Z', generation: '2' },
    })
    expect(pendingHostPairOf(pendingRow())).not.toHaveProperty('relay')
    // A relay mark the page cannot read drops the row, so it is never offered as a direct proposal.
    for (const bad of [null, {}, { ...relay, pairId: 'nope' }, { ...relay, offer: { text: '[' } }, { ...relay, offer: { text: JSON.stringify([1, 2]) } }, { ...relay, offer: { text: JSON.stringify([...JSON.parse(text), 'x']) } }]) {
      expect(pendingHostPairOf(pendingRow({ relay: bad }))).toBeUndefined()
    }

    let state = snapshot({ pending: [pendingRow({ ops: [], relay })] })
    const act = vi.fn(async (body: Record<string, unknown>) => {
      if (body.action === 'accept') state = snapshot()
      return { status: 200, body: { ok: true } }
    })
    const panel = createHostPairingsPanel({ read: async () => ({ status: 200, body: state }), act, copy: async () => {}, now: () => Date.parse('2026-12-14T12:00:00.000Z') })
    document.body.replaceChildren(panel.root)
    await panel.refresh(); await flush()
    const card = panel.root.querySelector('[data-pair-id="pair_0123456789abcdef"]')!
    expect(card.querySelector('.wb-host-pair-relay')?.textContent).toBe('经中继，须独立核对指纹和地址')
    // Both grants the owner confirms on accept, each with its own faces and period (#1612 review).
    expect(card.querySelector('.wb-host-pair-offer')?.textContent).toBe(`中继配对：pair_00000000000000b2 · 对端到本机：作用面 direct, pair，期限 ${period[0]} 至 ${period[1]}，代次 1 · 本机到对端：作用面 direct，期限 ${period[0]} 至 2027-01-10T00:00:00.000Z，代次 2 · 中继认得的对端地址：http://10.0.0.2:3080`)
    // The full fingerprint the owner is to type is nowhere on the card; a direct proposal's card shows it (#1612 review).
    expect(card.querySelector('.wb-host-pair-fp')).toBeNull()
    expect(card.textContent).not.toContain(FP64_PEER)
    // The page never fills the fingerprint in from the proposal, and asks for both checks before it sends anything.
    const fingerprint = card.querySelector<HTMLInputElement>('.wb-host-pair-fp-input')!
    expect(fingerprint.value).toBe('')
    const accept = button(panel.root, '同意配对')
    accept.click(); await flush()
    expect(panel.root.querySelector('.wb-sa-status')?.textContent).toBe('请填入从对端本机或线下得到的完整 64 位指纹')
    fingerprint.value = ` ${FP64_PEER.toUpperCase()} `
    accept.click(); await flush()
    expect(panel.root.querySelector('.wb-sa-status')?.textContent).toBe('请先独立核对对端地址，再勾选')
    expect(act).not.toHaveBeenCalled()
    const address = card.querySelector<HTMLInputElement>('.wb-host-pair-address input')!
    expect(address.parentElement?.textContent).toBe('已独立核对对端地址：http://10.0.0.2:3080')
    address.checked = true
    card.querySelector<HTMLSelectElement>('.wb-host-pair-basis')!.value = 'offline'
    card.querySelector<HTMLInputElement>('.wb-host-pair-note')!.value = '  电话核对  '
    accept.click(); await flush(); await flush()
    // No verifyLink: the direct link check is not how a relayed pairing is checked.
    expect(act.mock.calls).toEqual([[{ action: 'accept', pairId: 'pair_0123456789abcdef', basis: 'offline', fingerprint: FP64_PEER, addresses: ['http://10.0.0.2:3080'], note: '电话核对' }]])
    expect(panel.waiting()).toBe(0)
  })

  it('displays browser-owner 401/403 and host refusal error + next step honestly', async () => {
    const read403 = createHostPairingsPanel({
      read: async () => ({ status: 403, body: { ok: false, code: 'owner-proof', error: 'browser owner login required', next: 'sign in as the host owner in the browser' } }),
      act: async () => ({ status: 403, body: { ok: false } }),
    })
    document.body.replaceChildren(read403.root)
    await read403.refresh(); await flush()
    expect(read403.root.textContent).toContain('需要你在这台节点的浏览器里以属主身份登录')
    expect(read403.root.textContent).toContain('sign in as the host owner in the browser')

    const act409 = createHostPairingsPanel({
      read: async () => ({ status: 200, body: snapshot({ pending: [pendingRow()] }) }),
      act: async () => ({ status: 409, body: { ok: false, code: 'exists', error: 'host already paired', next: 'unpair the existing record first' } }),
    })
    document.body.replaceChildren(act409.root)
    await act409.refresh(); await flush()
    button(act409.root, '同意配对').click(); await flush()
    expect(act409.root.textContent).toContain('host already paired')
    expect(act409.root.textContent).toContain('unpair the existing record first')
  })
})
