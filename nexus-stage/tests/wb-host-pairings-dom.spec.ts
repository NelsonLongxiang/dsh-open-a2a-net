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
  relayOffersOf,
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

    // Read as the host reads it (src/faces/pair.ts normalizeAddresses): one to eight distinct addresses of at most 200
    // characters; one it cannot take makes the whole invite unreadable.
    const issued = { v: 1, nonce: 'nonce-abc', code: 'DROP-ME', apiKey: 'DROP-ME', fingerprint: FP64_OWN, expires: Date.parse('2026-12-14T12:15:00.000Z') }
    const longest = `http://10.0.0.1:3080/${'a'.repeat(179)}`
    const eight = Array.from({ length: 8 }, (_, i) => `http://10.0.0.${String(i + 1)}:3080`)
    expect(issuedInviteOf({ ...issued, addresses: ['http://10.0.0.1:3080', 'http://10.0.0.1:3080', longest] })).toEqual({
      v: 1,
      nonce: 'nonce-abc',
      fingerprint: FP64_OWN,
      addresses: ['http://10.0.0.1:3080', longest],
      expires: Date.parse('2026-12-14T12:15:00.000Z'),
    })
    expect(issuedInviteOf({ ...issued, addresses: eight })?.addresses).toEqual(eight)
    // Counted once they are deduplicated, as the host counts them.
    expect(issuedInviteOf({ ...issued, addresses: [...eight, eight[0]] })?.addresses).toEqual(eight)
    for (const addresses of [[], ['http://10.0.0.1:3080', 'http://u:p@10.0.0.1:3080'], [`${longest}a`], [...eight, 'http://10.0.0.9:3080'], 'http://10.0.0.1:3080']) {
      expect(issuedInviteOf({ ...issued, addresses }), JSON.stringify(addresses)).toBeUndefined()
    }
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
              // An address with a password makes the whole invite unreadable (the parser test above); here it rides in a
              // field the allowlist drops.
              proxy: 'http://u:LEAKPASS@10.0.0.1:3080',
              addresses: ['http://10.0.0.1:3080'],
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
    expect(panel.root.textContent).not.toContain('转述')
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
    const leg = { status: 'ok', via: 'relay', relay: { relayPairId: 'pair_00000000000000b2', grantId: 'grant_00000000000000d4' } }
    const act = vi.fn(async (body: Record<string, unknown>) => {
      if (body.action === 'accept') state = snapshot()
      return { status: 200, body: { ok: true, ...(body.action === 'accept' ? { linkCheck: { ok: true, status: 'ok', bilateral: true, outbound: leg, inbound: leg } } : {}) } }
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
    // Checked the way any check goes: through the relay a grant open to check names, else straight (slice 5c).
    expect(act.mock.calls).toEqual([[{ action: 'accept', pairId: 'pair_0123456789abcdef', basis: 'offline', fingerprint: FP64_PEER, addresses: ['http://10.0.0.2:3080'], note: '电话核对', verifyLink: true }]])
    expect(panel.root.querySelector('.wb-sa-status')?.textContent).toBe('已同意配对 pair_0123456789abcdef（立即生效） · 双向通过 · 出站: ok（经中继转述） · 入站: ok（经中继转述）')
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

describe('#1477 3b-5 slice 4: the owner proposes to a peer with the invite its owner gave', () => {
  const NOW = Date.parse('2026-12-14T12:00:00.000Z')
  const RELAY = 'pair_00000000000000a2'
  const PEER_INVITE = { v: 1, nonce: 'NONCE-PEER-424242', fingerprint: FP64_PEER, addresses: ['http://10.0.0.2:3080'], expires: Date.parse('2026-12-14T12:15:00.000Z') }
  const period = ['2026-12-14T00:00:00.000Z', '2027-01-14T00:00:00.000Z'] as const
  const OFFER = {
    relayKeyFp: 'd'.repeat(64), ts: String(NOW),
    grant: ['grant_00000000000000c3', '1', ['direct', 'pair'], ...period], reverse: ['grant_00000000000000d4', '2', ['direct'], period[0], '2027-01-10T00:00:00.000Z'],
    sourceKeyFp: FP64_OWN, sourceUrl: 'http://10.0.0.1:3080', targetKeyFp: FP64_PEER, targetUrl: 'http://10.0.0.2:3080',
  }
  const OFFERS = { ok: true, relayPairId: RELAY, offers: [OFFER], peer: { team: 'peer', name: `peer-host${XSS}`, fingerprint: FP64_PEER } }
  type Answer = { status: number; body: Record<string, unknown> }

  /** The panel, with a relay pairing in force and a revoked one; `clock.at` is the page's time. */
  async function mount(act: (body: Record<string, unknown>) => Promise<Answer>, peers = [pairedRow({ id: RELAY, name: 'relay-r', team: 'relay', baseUrl: 'http://10.0.0.9:3080' }), pairedRow({ id: 'pair_00000000000000e1', revokedAt: '2026-12-13T00:00:00.000Z' })]) {
    const clock = { at: NOW }
    const panel = createHostPairingsPanel({ read: async () => ({ status: 200, body: snapshot({ paired: { ok: true, peers } }) }), act, now: () => clock.at })
    document.body.replaceChildren(panel.root)
    await panel.refresh(); await flush()
    const route = panel.root.querySelector<HTMLSelectElement>('.wb-host-pair-route')!
    const choose = async (value: string) => { route.value = value; route.dispatchEvent(new Event('change')); await flush(); await flush() }
    const paste = async (text: string) => {
      const input = panel.root.querySelector<HTMLInputElement>('.wb-host-pair-invite-input')!
      input.value = text
      button(panel.root, '读取对端邀请').click(); await flush(); await flush()
      return input
    }
    const propose = async () => { button(panel.root, '提出配对').click(); await flush(); await flush() }
    const status = () => panel.root.querySelector('.wb-sa-status')?.textContent
    return { panel, clock, route, choose, paste, propose, status }
  }

  it('reads relay-offers strictly', () => {
    expect(relayOffersOf(OFFERS)).toEqual({
      relayPairId: RELAY, peer: { name: `peer-host${XSS}`, team: 'peer', fingerprint: FP64_PEER },
      offers: [{
        grantId: 'grant_00000000000000c3', reverseId: 'grant_00000000000000d4',
        grant: { scope: ['direct', 'pair'], notBefore: period[0], expiresAt: period[1], generation: '1' },
        back: { scope: ['direct'], notBefore: period[0], expiresAt: '2027-01-10T00:00:00.000Z', generation: '2' },
        sourceUrl: 'http://10.0.0.1:3080', targetUrl: 'http://10.0.0.2:3080',
      }],
    })
    for (const bad of [
      null, { ...OFFERS, relayPairId: 'nope' }, { ...OFFERS, offers: 'none' }, { ...OFFERS, peer: { team: 'peer' } },
      { ...OFFERS, offers: [{ ...OFFER, grant: ['grant_00000000000000c3', '1', 'direct', ...period] }] }, { ...OFFERS, offers: [{ ...OFFER, reverse: [] }] },
      { ...OFFERS, offers: [{ ...OFFER, targetUrl: 'javascript:alert(1)' }] }, { ...OFFERS, offers: [{ ...OFFER, sourceUrl: 'http://u:p@10.0.0.1:3080' }] },
      { ...OFFERS, peer: { ...OFFERS.peer, fingerprint: 'beef' } }, { ...OFFERS, offers: [{ ...OFFER, grant: ['g1', ...OFFER.grant.slice(1)] }] },
      { ...OFFERS, offers: [{ ...OFFER, grant: [OFFER.grant[0], '01', ...OFFER.grant.slice(2)] }] }, { ...OFFERS, offers: [{ ...OFFER, reverse: [OFFER.reverse[0], 'two', ...OFFER.reverse.slice(2)] }] },
      { ...OFFERS, offers: [{ ...OFFER, reverse: ['g2', ...OFFER.reverse.slice(1)] }] },
    ]) expect(relayOffersOf(bad)).toBeUndefined()
    // A card's blank name or team is a card's still, as the host reads it.
    expect(relayOffersOf({ ...OFFERS, peer: { ...OFFERS.peer, name: '', team: ' ' } })?.peer).toEqual({ name: '', team: ' ', fingerprint: FP64_PEER })
    // Of any length too: the page cuts what it shows.
    expect(relayOffersOf({ ...OFFERS, peer: { ...OFFERS.peer, name: 'n'.repeat(300) } })?.peer.name).toHaveLength(300)
  })

  it('holds the peer\'s invite in memory only, proposes directly with it, and forgets it once spent or expired', async () => {
    const act = vi.fn(async (_body: Record<string, unknown>): Promise<Answer> => ({ status: 200, body: { ok: true, pairId: 'pair_0000000000000001', state: 'proposed' } }))
    const m = await mount(act)
    // Directly, or through each pairing in force; a revoked one is no route.
    expect(Array.from(m.route.options).map(option => [option.value, option.textContent])).toEqual([['', '直连（邀请里的地址）'], [RELAY, `经中继 relay-r（${RELAY}）`]])
    await m.propose()
    expect(m.status()).toBe('请先粘贴并读取对端的一次性邀请')
    // What is not a whole, unexpired invite is not read; the field is cleared either way.
    // Nor what the host would refuse: another version, or no address it reads.
    for (const bad of ['not json', JSON.stringify({ ...PEER_INVITE, nonce: undefined }), JSON.stringify({ ...PEER_INVITE, expires: NOW }), JSON.stringify({ ...PEER_INVITE, v: 2 }), JSON.stringify({ ...PEER_INVITE, addresses: ['javascript:alert(1)'] })]) {
      expect((await m.paste(bad)).value).toBe('')
      expect(m.status()).toBe('读不出对端邀请：请粘贴对端属主给的整段一次性邀请（未过期）')
    }
    expect((await m.paste(JSON.stringify({ ...PEER_INVITE, code: 'DROP-ME' }))).value).toBe('')
    expect(m.panel.root.querySelector('.wb-host-pair-propose-invite')?.textContent).toBe(`对端邀请：指纹 ${FP64_PEER} · 地址 http://10.0.0.2:3080 · 有效期至 2026-12-14T12:15:00.000Z`)
    // The nonce is a one-time credential: it stays in memory, out of the page.
    expect(document.body.innerHTML).not.toContain(PEER_INVITE.nonce)
    expect(m.panel.root.querySelector<HTMLElement>('.wb-host-pair-propose-relay')!.hidden).toBe(true)
    expect(act).not.toHaveBeenCalled()
    // A paste that does not read leaves no invite behind: the one read before is forgotten too.
    await m.paste('not json')
    expect(m.panel.root.querySelector('.wb-host-pair-propose-invite')?.textContent).toBe('')
    await m.propose()
    expect(m.status()).toBe('请先粘贴并读取对端的一次性邀请')
    expect(act).not.toHaveBeenCalled()
    await m.paste(JSON.stringify(PEER_INVITE))
    await m.propose()
    expect(act.mock.calls).toEqual([[{ action: 'propose', invite: PEER_INVITE }]])
    expect(m.status()).toBe('已向对端提出配对 pair_0000000000000001（立即生效）')
    expect(m.panel.root.querySelector('.wb-host-pair-propose-invite')?.textContent).toBe('')
    await m.propose()
    expect(m.status()).toBe('请先粘贴并读取对端的一次性邀请')
    // An invite that expires on the page is forgotten before anything is sent.
    await m.paste(JSON.stringify(PEER_INVITE))
    m.clock.at = PEER_INVITE.expires
    await m.propose()
    expect(m.status()).toBe('请先粘贴并读取对端的一次性邀请')
    expect(m.panel.root.querySelector('.wb-host-pair-propose-invite')?.textContent).toBe('对端邀请已过期，请对端属主重新签发')
    expect(act).toHaveBeenCalledTimes(1)
  })

  it('through a relay: shows the offer and the peer\'s card read through it, proposes with the owner\'s basis, and says whether the peer accepted', async () => {
    const act = vi.fn(async (body: Record<string, unknown>): Promise<Answer> => body.action === 'relay-offers'
      ? { status: 200, body: { ...OFFERS, offers: [OFFER, { ...OFFER, grant: ['grant_00000000000000e5', ...OFFER.grant.slice(1)] }] } }
      : { status: 200, body: { ok: true, pairId: 'pair_0000000000000002', state: 'proposed', peerState: 'pending' } })
    const m = await mount(act)
    // The relay chosen first: nothing is asked of it until there is an invite.
    await m.choose(RELAY)
    expect(act).not.toHaveBeenCalled()
    expect(m.panel.root.querySelector<HTMLElement>('.wb-host-pair-propose-relay')!.hidden).toBe(false)
    await m.paste(JSON.stringify(PEER_INVITE))
    expect(act.mock.calls).toEqual([[{ action: 'relay-offers', invite: PEER_INVITE, relayPairId: RELAY }]])
    const offer = m.panel.root.querySelector('.wb-host-pair-propose-offer')!
    expect(offer.querySelector('.wb-host-pair-offer')?.textContent).toBe(`中继配对：${RELAY} · 本机到对端：作用面 direct, pair，期限 ${period[0]} 至 ${period[1]}，代次 1 · 对端到本机：作用面 direct，期限 ${period[0]} 至 2027-01-10T00:00:00.000Z，代次 2 · 中继认得的本机地址：http://10.0.0.1:3080 · 对端地址：http://10.0.0.2:3080`)
    expect(offer.textContent).toContain(`对端名片（经中继读到，公钥指纹与邀请相符）：peer-host${XSS}（peer）`)
    expect(offer.textContent).toContain('中继给了 2 条要约，提出时用上面这一条')
    expect(offer.querySelector('img')).toBeNull()
    m.panel.root.querySelector<HTMLSelectElement>('.wb-host-pair-propose-relay .wb-host-pair-basis')!.value = 'offline'
    m.panel.root.querySelector<HTMLInputElement>('.wb-host-pair-propose-relay .wb-host-pair-note')!.value = '  电话核对  '
    await m.propose()
    // The proposal names the grant of the offer shown, the one the owner agreed to.
    // The two grants of the offer shown, at the generations shown.
    expect(act.mock.calls[1]).toEqual([{ action: 'propose', invite: PEER_INVITE, relayPairId: RELAY, grantId: 'grant_00000000000000c3', generation: 1, reverseId: 'grant_00000000000000d4', reverseGeneration: 2, basis: 'offline', note: '电话核对' }])
    expect(m.status()).toBe('已经中继提出配对 pair_0000000000000002：对端待接受')
    expect(offer.textContent).toBe('')
    expect(m.panel.root.querySelector<HTMLInputElement>('.wb-host-pair-propose-relay .wb-host-pair-note')!.value).toBe('')
  })

  it('shows a relay\'s refusal with its next step and proposes nothing until an offer is shown; a refused proposal keeps the invite and the offer for the same retry', async () => {
    let offers: Answer = { status: 502, body: { ok: false, code: 'relay-refused', error: `relay offers through ${RELAY}: refused`, next: 'this relay does not offer first contact yet' } }
    let proposed: Answer = { status: 502, body: { ok: false, code: 'receipt', error: 'not the peer\'s signed receipt', next: 'propose again with the same invite' } }
    const act = vi.fn(async (body: Record<string, unknown>): Promise<Answer> => body.action === 'relay-offers' ? offers : proposed)
    const m = await mount(act)
    await m.paste(JSON.stringify(PEER_INVITE))
    expect(act).not.toHaveBeenCalled()
    await m.choose(RELAY)
    expect(m.status()).toBe(`relay offers through ${RELAY}: refused · 下一步：this relay does not offer first contact yet`)
    await m.propose()
    expect(m.status()).toBe('请先读到这条中继的要约，核对后再提出')
    expect(act).toHaveBeenCalledTimes(1)
    // An answer that cannot be read shows nothing to propose under either.
    offers = { status: 200, body: { ...OFFERS, offers: [] } }
    await m.choose('')
    await m.choose(RELAY)
    expect(m.status()).toBe('中继的要约格式异常，未显示')
    await m.propose()
    expect(m.status()).toBe('请先读到这条中继的要约，核对后再提出')
    // Each time the relay is chosen again, it is asked again.
    offers = { status: 200, body: OFFERS }
    await m.choose('')
    await m.choose(RELAY)
    expect(act).toHaveBeenCalledTimes(3)
    expect(m.panel.root.querySelector('.wb-host-pair-propose-offer .wb-host-pair-offer')).not.toBeNull()
    // Leaving the relay drops the offer shown: back on it, a refusal leaves nothing to propose under.
    await m.choose('')
    expect(m.panel.root.querySelector('.wb-host-pair-propose-offer')?.textContent).toBe('')
    offers = { status: 502, body: { ok: false, code: 'relay-unreachable', error: 'relay down' } }
    await m.choose(RELAY)
    await m.propose()
    expect(m.status()).toBe('请先读到这条中继的要约，核对后再提出')
    expect(act).toHaveBeenCalledTimes(4)
    offers = { status: 200, body: OFFERS }
    await m.choose('')
    await m.choose(RELAY)
    await m.propose()
    expect(m.status()).toBe('not the peer\'s signed receipt · 下一步：propose again with the same invite')
    expect(m.panel.root.querySelector('.wb-host-pair-propose-offer .wb-host-pair-offer')).not.toBeNull()
    proposed = { status: 200, body: { ok: true, pairId: 'pair_0000000000000003', state: 'proposed', peerState: 'paired' } }
    await m.propose()
    expect(act.mock.calls[6]).toEqual(act.mock.calls[5])
    expect(act.mock.calls[6]).toEqual([{ action: 'propose', invite: PEER_INVITE, relayPairId: RELAY, grantId: 'grant_00000000000000c3', generation: 1, reverseId: 'grant_00000000000000d4', reverseGeneration: 2, basis: 'peer-host-ui' }])
    expect(m.status()).toBe('已经中继提出配对 pair_0000000000000003：对端已接受')
  })

  it('shows an offer only for the relay and invite chosen now, checked against the invite; reads the relay chosen once busy ends; drops it when that relay leaves the routes', async () => {
    const RELAY2 = 'pair_00000000000000a3'
    const held: Array<(answer: Answer) => void> = []
    let hold = false
    let answerFor = (body: Record<string, unknown>): Answer => ({ status: 200, body: { ...OFFERS, relayPairId: body.relayPairId } })
    const act = vi.fn(async (body: Record<string, unknown>): Promise<Answer> => hold ? await new Promise<Answer>(resolve => { held.push(resolve) }) : answerFor(body))
    const peers = [pairedRow({ id: RELAY, name: 'relay-r', team: 'relay', baseUrl: 'http://10.0.0.9:3080' }), pairedRow({ id: RELAY2, name: 'relay-s', team: 'relay', baseUrl: 'http://10.0.0.8:3080' })]
    const m = await mount(act, peers)
    const offerText = () => m.panel.root.querySelector('.wb-host-pair-propose-offer')?.textContent ?? ''
    await m.paste(JSON.stringify(PEER_INVITE))
    // The answer for a relay left while it was asked is not shown; the relay chosen meanwhile is asked once that ends.
    hold = true
    await m.choose(RELAY)
    await m.choose(RELAY2)
    hold = false
    held.shift()!(answerFor({ relayPairId: RELAY }))
    await flush(); await flush(); await flush()
    expect(act.mock.calls.map(([body]) => body.relayPairId)).toEqual([RELAY, RELAY2])
    expect(offerText()).toContain(`中继配对：${RELAY2}`)
    expect(m.status()).toBe('已读到中继的要约，核对后选依据再提出')
    // Left for the direct route while asked: the answer is not shown, and the page says so.
    hold = true
    await m.choose(RELAY)
    await m.choose('')
    hold = false
    held.shift()!(answerFor({ relayPairId: RELAY }))
    await flush(); await flush()
    expect(offerText()).toBe('')
    expect(m.status()).toBe('路线或邀请已换，先前那次中继的应答不再显示')
    expect(act).toHaveBeenCalledTimes(3)
    // A new invite drops the offer shown and asks again with it.
    await m.choose(RELAY2)
    expect(offerText()).toContain(`中继配对：${RELAY2}`)
    const second = { ...PEER_INVITE, nonce: 'NONCE-PEER-SECOND', expires: PEER_INVITE.expires + 60_000 }
    hold = true
    await m.paste(JSON.stringify(second))
    expect(offerText()).toBe('')
    hold = false
    held.shift()!(answerFor({ relayPairId: RELAY2 }))
    await flush(); await flush()
    expect(act.mock.calls[4]).toEqual([{ action: 'relay-offers', invite: second, relayPairId: RELAY2 }])
    expect(offerText()).toContain(`中继配对：${RELAY2}`)
    // An answer naming another relay, a card under another key, or an address the invite does not list is not shown.
    for (const wrong of [{ relayPairId: RELAY }, { peer: { ...OFFERS.peer, fingerprint: FP64_OWN } }, { offers: [{ ...OFFER, targetUrl: 'http://10.0.0.7:3080' }] }]) {
      answerFor = body => ({ status: 200, body: { ...OFFERS, relayPairId: body.relayPairId, ...wrong } })
      await m.choose(''); await m.choose(RELAY2)
      expect(offerText(), JSON.stringify(wrong)).toBe('')
      expect(m.status()).toBe('中继的要约格式异常，未显示')
    }
    answerFor = body => ({ status: 200, body: { ...OFFERS, relayPairId: body.relayPairId } })
    await m.choose(''); await m.choose(RELAY2)
    expect(offerText()).toContain(`中继配对：${RELAY2}`)
    // The relay chosen is revoked: the next refresh leaves the direct route and drops the offer.
    peers[1] = pairedRow({ id: RELAY2, name: 'relay-s', team: 'relay', revokedAt: '2026-12-14T11:00:00.000Z' })
    await m.panel.refresh(); await flush()
    expect(m.route.value).toBe('')
    // The direct route is the one selected, not a blank select.
    expect(m.route.selectedIndex).toBe(0)
    expect(offerText()).toBe('')
    expect(m.panel.root.querySelector<HTMLElement>('.wb-host-pair-propose-relay')!.hidden).toBe(true)
  })

  it('shows no refusal or failure that came for a route or invite the owner has left, and keeps what the page said since', async () => {
    const held: Array<{ readonly resolve: (answer: Answer) => void; readonly reject: (error: Error) => void }> = []
    const act = vi.fn(async (): Promise<Answer> => await new Promise<Answer>((resolve, reject) => { held.push({ resolve, reject }) }))
    const m = await mount(act)
    await m.paste(JSON.stringify(PEER_INVITE))
    // Left for the direct route while the relay was asked: neither its refusal nor a failure shows.
    await m.choose(RELAY)
    await m.choose('')
    held.shift()!.resolve({ status: 409, body: { ok: false, code: 'no-offer', error: 'no offer', next: 'read its offers again' } })
    await flush(); await flush()
    expect(m.status()).toBe('路线或邀请已换，先前那次中继的应答不再显示')
    await m.choose(RELAY)
    await m.choose('')
    held.shift()!.reject(new Error('network down'))
    await flush(); await flush()
    expect(m.status()).toBe('路线或邀请已换，先前那次中继的应答不再显示')
    // An unreadable paste meanwhile: what the page said of it stays.
    await m.choose(RELAY)
    await m.paste('not json')
    held.shift()!.resolve({ status: 502, body: { ok: false, code: 'relay-refused', error: 'refused', next: 'ask the relay owner' } })
    await flush(); await flush()
    expect(m.status()).toBe('读不出对端邀请：请粘贴对端属主给的整段一次性邀请（未过期）')
    expect(act).toHaveBeenCalledTimes(3)
  })

  it('shows a long card name cut, as the host keeps 128 characters of it', async () => {
    const act = vi.fn(async (body: Record<string, unknown>): Promise<Answer> => ({ status: 200, body: { ...OFFERS, relayPairId: body.relayPairId, peer: { ...OFFERS.peer, name: 'n'.repeat(300), team: 't'.repeat(300) } } }))
    const m = await mount(act)
    await m.paste(JSON.stringify(PEER_INVITE))
    await m.choose(RELAY)
    const shown = m.panel.root.querySelector('.wb-host-pair-propose-offer')?.textContent ?? ''
    expect(shown).toContain(`${'n'.repeat(128)}…`)
    expect(shown).not.toContain('n'.repeat(129))
    expect(shown).toContain(`${'t'.repeat(128)}…`)
    expect(shown).not.toContain('t'.repeat(129))
  })

  it('reads the offer again when the relay no longer offers the one shown, and proposes under the new one', async () => {
    const changedOffer = { ...OFFER, grant: [OFFER.grant[0], '2', ...OFFER.grant.slice(2)] }
    let offers: Answer = { status: 200, body: OFFERS }
    let proposed: Answer = { status: 409, body: { ok: false, code: 'no-offer', error: 'no such offer', next: 'read its offers again (relay-offers)' } }
    const act = vi.fn(async (body: Record<string, unknown>): Promise<Answer> => body.action === 'relay-offers' ? offers : proposed)
    const m = await mount(act)
    await m.paste(JSON.stringify(PEER_INVITE))
    await m.choose(RELAY)
    offers = { status: 200, body: { ...OFFERS, offers: [changedOffer] } }
    await m.propose()
    await flush(); await flush()
    // Refused under the offer shown: the page asks the relay again and shows what it offers now.
    expect(act.mock.calls.map(([body]) => body.action)).toEqual(['relay-offers', 'propose', 'relay-offers'])
    expect(m.panel.root.querySelector('.wb-host-pair-propose-offer')?.textContent).toContain(`本机到对端：作用面 direct, pair，期限 ${period[0]} 至 ${period[1]}，代次 2`)
    expect(m.status()).toBe('中继的要约变了：上面是它现在给的，核对新条款后再提出')
    proposed = { status: 200, body: { ok: true, pairId: 'pair_0000000000000003', state: 'proposed', peerState: 'pending' } }
    await m.propose()
    expect(act.mock.calls[3]).toEqual([{ action: 'propose', invite: PEER_INVITE, relayPairId: RELAY, grantId: 'grant_00000000000000c3', generation: 2, reverseId: 'grant_00000000000000d4', reverseGeneration: 2, basis: 'peer-host-ui' }])
    // A read after that says nothing of a change.
    await m.paste(JSON.stringify({ ...PEER_INVITE, nonce: 'NONCE-PEER-THIRD' }))
    expect(m.status()).toBe('已读到中继的要约，核对后选依据再提出')
  })

  it('drops the offer a relay no longer offers, so nothing goes out again until one is read', async () => {
    let offers: Answer = { status: 200, body: OFFERS }
    const act = vi.fn(async (body: Record<string, unknown>): Promise<Answer> => body.action === 'relay-offers'
      ? offers
      : { status: 409, body: { ok: false, code: 'no-offer', error: 'no such offer', next: 'read its offers again (relay-offers)' } })
    const m = await mount(act)
    await m.paste(JSON.stringify(PEER_INVITE))
    await m.choose(RELAY)
    // Refused under the offer shown, and the read again refused too: no offer is left to propose under.
    offers = { status: 409, body: { ok: false, code: 'no-offer', error: 'offers none', next: 'ask the relay owner to approve the pair' } }
    await m.propose()
    await flush(); await flush()
    expect(act.mock.calls.map(([body]) => body.action)).toEqual(['relay-offers', 'propose', 'relay-offers'])
    expect(m.panel.root.querySelector('.wb-host-pair-propose-offer')?.textContent).toBe('')
    await m.propose()
    expect(m.status()).toBe('请先读到这条中继的要约，核对后再提出')
    expect(act).toHaveBeenCalledTimes(3)
  })

  it('keeps the offer on a kept-grant refusal, shows the host\'s error and next step, and sends the same proposal again (#1619 review)', async () => {
    const KEPT = { status: 409, body: { ok: false, code: 'kept-grant', error: 'went out under grant_00000000000000aa, not grant_00000000000000c3', next: 'propose under that grant while the relay offers it, or else with a fresh invite from the peer\'s owner' } }
    const act = vi.fn(async (body: Record<string, unknown>): Promise<Answer> => body.action === 'relay-offers' ? { status: 200, body: OFFERS } : KEPT)
    const m = await mount(act)
    await m.paste(JSON.stringify(PEER_INVITE))
    await m.choose(RELAY)
    await m.propose()
    await flush(); await flush()
    expect(m.status()).toBe('went out under grant_00000000000000aa, not grant_00000000000000c3 · 下一步：propose under that grant while the relay offers it, or else with a fresh invite from the peer\'s owner')
    expect(m.panel.root.querySelector('.wb-host-pair-propose-offer .wb-host-pair-offer')).not.toBeNull()
    expect(act.mock.calls.map(([body]) => body.action)).toEqual(['relay-offers', 'propose'])
    await m.propose()
    await flush(); await flush()
    expect(act.mock.calls.map(([body]) => body.action)).toEqual(['relay-offers', 'propose', 'propose'])
    expect(act.mock.calls[2]).toEqual(act.mock.calls[1])
  })

  it('says the offer changed only on the route and invite a proposal was refused under', async () => {
    const RELAY2 = 'pair_00000000000000a3'
    const held: Array<(answer: Answer) => void> = []
    const act = vi.fn(async (body: Record<string, unknown>): Promise<Answer> => body.action === 'relay-offers'
      ? { status: 200, body: { ...OFFERS, relayPairId: body.relayPairId } }
      : await new Promise<Answer>(resolve => { held.push(resolve) }))
    const peers = [pairedRow({ id: RELAY, name: 'relay-r', team: 'relay', baseUrl: 'http://10.0.0.9:3080' }), pairedRow({ id: RELAY2, name: 'relay-s', team: 'relay', baseUrl: 'http://10.0.0.8:3080' })]
    const m = await mount(act, peers)
    await m.paste(JSON.stringify(PEER_INVITE))
    await m.choose(RELAY)
    await m.propose()
    // The owner went direct while the proposal was out: its no-offer reads nothing again and marks nothing.
    await m.choose('')
    held.shift()!({ status: 409, body: { ok: false, code: 'no-offer', error: 'no such offer', next: 'read its offers again (relay-offers)' } })
    await flush(); await flush()
    expect(act.mock.calls.map(([body]) => body.action)).toEqual(['relay-offers', 'propose'])
    await m.choose(RELAY2)
    await flush()
    expect(m.status()).toBe('已读到中继的要约，核对后选依据再提出')
    // The owner read another invite while a proposal was out on the same route: its no-offer reads nothing again and marks
    // nothing; the one read that follows is the new invite's own (#1619 review).
    await m.propose()
    await m.paste(JSON.stringify({ ...PEER_INVITE, nonce: 'NONCE-PEER-535353' }))
    const calls = act.mock.calls.length
    held.shift()!({ status: 409, body: { ok: false, code: 'no-offer', error: 'no such offer', next: 'read its offers again (relay-offers)' } })
    await flush(); await flush()
    expect(act.mock.calls.slice(calls).map(([body]) => [body.action, (body.invite as { nonce?: string } | undefined)?.nonce])).toEqual([['relay-offers', 'NONCE-PEER-535353']])
    expect(m.status()).toBe('已读到中继的要约，核对后选依据再提出')
  })
})
