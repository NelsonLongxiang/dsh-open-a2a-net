// @vitest-environment jsdom
/**
 * #838 S2e-2: wiring `createHostPairingsPanel` into `createWorkbench` (`主机` tab):
 * - optional mount (omitted when `hostPairings` dep absent)
 * - survives repeated `/state` polls without losing DOM or in-memory invite state
 * - refreshes on switching to `主机` tab and updates the `主机` tab badge (`待确认 N`, `is-warn`)
 * - full accept/reject flow updates the badge and never leaks invite `nonce` into the workbench DOM.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createWorkbench, type StateBody } from '../src/workbench'
import type { HostPairingsDeps } from '../src/wb-host-pairings'

const NOW = 1_760_000_000_000
const FP_OWN = 'a'.repeat(64)
const FP_PEER = 'b'.repeat(64)
const PAIR_ID = 'pair_0123456789abcdef'

const BASE_STATE: StateBody = {
  zone: 'alpha',
  version: '0.8.7',
  sessions: [],
  peers: [
    { url: 'http://10.0.0.2:3081', score: 100, link: 'linked', verified: true, name: 'peer-b', version: '0.8.7', lastContactAt: NOW - 5_000, lastContactOk: true },
  ],
  remote: [],
  activity: [],
  inFlight: [],
  tasks: [],
  tasksDead: [],
  archived: [],
}

function pairPayload(opts: { readonly pending?: boolean } = {}) {
  return {
    ok: true,
    own: { hostId: 'alpha@aaaaaaaa', team: 'alpha', fp8: 'aaaaaaaa', fingerprint: FP_OWN, addresses: ['https://alpha.lan:3081'] },
    autoAdmit: false,
    canLinkCheck: true,
    pending: opts.pending
      ? [{
          pairId: PAIR_ID,
          source: '10.0.0.2',
          fromUrl: 'https://peer-b.lan:3082',
          peer: { id: 'beta@bbbbbbbb', name: 'peer-b', team: 'beta', fp8: 'bbbbbbbb', fingerprint: FP_PEER },
          ops: [{ op: 'network.peer.add', params: { url: 'https://peer-b.lan:3082' } }],
          receivedAt: NOW - 10_000,
          expires: NOW + 600_000,
        }]
      : [],
    paired: {
      ok: true,
      peers: [{
        id: 'pair_fedcba9876543210',
        name: 'peer-old',
        team: 'gamma',
        baseUrl: 'https://gamma.lan:3083',
        fingerprint: 'c'.repeat(64),
        pairedAt: '2026-12-14T10:00:00.000Z',
        revokedAt: null,
        hasAppliedNetwork: true,
      }],
    },
  }
}

beforeEach(() => {
  try { window.localStorage.clear() } catch { /* noop */ }
  document.body.innerHTML = ''
})

describe('#838 S2e-2: host-pairings panel wired into workbench 主机 tab', () => {
  it('omits the host-pairings panel when hostPairings dep is not provided', () => {
    const v = createWorkbench({
      now: () => NOW,
      abandon: async () => true,
      canvasOp: async () => true,
      copy: async () => true,
    })
    v.update(BASE_STATE)
    expect(v.root.querySelector('.wb-host-pairings')).toBeNull()
    expect(v.root.querySelector('#wb-tab-hosts .wb-tab-badge')?.textContent).toBe('1/1')
    v.dispose()
  })

  it('mounts below tracked peers in 主机 tab, refreshes on tab selection, surfaces pending badge, and clears badge after accept', async () => {
    let hasPending = true
    const read = vi.fn(async () => ({ status: 200, body: pairPayload({ pending: hasPending }) }))
    const act = vi.fn(async (body: Record<string, unknown>) => {
      if (body.action === 'accept') hasPending = false
      return { status: 200, body: { ok: true, pairId: PAIR_ID } }
    })
    const hostPairings: HostPairingsDeps = { read, act, now: () => NOW }

    const v = createWorkbench({
      now: () => NOW,
      abandon: async () => true,
      canvasOp: async () => true,
      copy: async () => true,
      board: { root: document.createElement('div'), activate: () => {}, deactivate: () => {}, available: () => true },
      hostPairings,
    })
    v.update(BASE_STATE)

    const panel = v.root.querySelector<HTMLElement>('.wb-host-pairings')
    expect(panel).not.toBeNull()
    expect(v.root.querySelector('#wb-panel-hosts .wb-host-pairings')).toBe(panel)
    expect(read).not.toHaveBeenCalled()

    // Selecting the 主机 tab triggers GET /__dsh_a2a/pair and lights up the warn badge.
    v.selectTab('hosts')
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => {
      const badge = v.root.querySelector<HTMLElement>('#wb-tab-hosts .wb-tab-badge')!
      expect(badge.textContent).toBe('1/1 · 待确认 1')
      expect(badge.classList.contains('is-warn')).toBe(true)
    })
    expect(panel!.textContent).toContain('alpha@aaaaaaaa')
    expect(panel!.textContent).toContain(FP_PEER)
    expect(v.root.querySelectorAll('.wb-host-row')).toHaveLength(1)

    // Accepting the pending proposal updates the panel AND clears the warn badge without losing tracked peer rows.
    const acceptBtn = Array.from(panel!.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === '同意配对')!
    acceptBtn.click()
    await vi.waitFor(() => expect(act).toHaveBeenCalledWith({ action: 'accept', pairId: PAIR_ID, verifyLink: true }))
    await vi.waitFor(() => {
      const badge = v.root.querySelector<HTMLElement>('#wb-tab-hosts .wb-tab-badge')!
      expect(badge.textContent).toBe('1/1')
      expect(badge.classList.contains('is-warn')).toBe(false)
    })
    expect(v.root.querySelectorAll('.wb-host-row')).toHaveLength(1)
    v.dispose()
  })

  it('survives repeated /state polls without wiping host-pairings DOM or issued invite clipboard state, and keeps nonce out of DOM', async () => {
    const copied: string[] = []
    const inviteNonce = 'secret-nonce-998877665544'
    const read = vi.fn(async () => ({ status: 200, body: pairPayload({ pending: false }) }))
    const act = vi.fn(async () => ({
      status: 200,
      body: {
        ok: true,
        invite: { v: 1, nonce: inviteNonce, fingerprint: FP_OWN, addresses: ['https://alpha.lan:3081'], expires: NOW + 900_000 },
      },
    }))

    const v = createWorkbench({
      now: () => NOW,
      abandon: async () => true,
      canvasOp: async () => true,
      copy: async text => { copied.push(text); return copied.length === 1 },
      hostPairings: { read, act, now: () => NOW },
    })
    v.update(BASE_STATE)
    await v.refreshHostPairings()

    const panel = v.root.querySelector<HTMLElement>('.wb-host-pairings')!
    const issueBtn = Array.from(panel.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === '生成一次性邀请码')!
    issueBtn.click()
    await vi.waitFor(() => expect(act).toHaveBeenCalledWith({ action: 'invite' }))

    // Multiple /state polls arrive (including changing peer lists); the host-pairings panel and issued invite survive intact.
    v.update({ ...BASE_STATE, peers: [] })
    v.update(BASE_STATE)
    expect(v.root.querySelector('.wb-host-pairings')).toBe(panel)
    expect(v.root.innerHTML).not.toContain(inviteNonce)

    const copyBtn = Array.from(panel.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === '复制完整邀请给对端')!
    expect(copyBtn.hidden).toBe(false)
    copyBtn.click()
    await vi.waitFor(() => expect(copied).toHaveLength(1))
    expect(JSON.parse(copied[0]!)).toEqual({
      v: 1,
      nonce: inviteNonce,
      fingerprint: FP_OWN,
      addresses: ['https://alpha.lan:3081'],
      expires: NOW + 900_000,
    })
    expect(v.root.innerHTML).not.toContain(inviteNonce)
    const status = panel.querySelector('.wb-sa-status')!
    expect([status.getAttribute('role'), status.textContent]).toEqual(['status', '已复制整段一次性邀请，请发给对端用来提出配对。'])
    copyBtn.click() // the browser refuses this one
    await vi.waitFor(() => expect([status.getAttribute('role'), status.textContent]).toEqual(['alert', '没有复制成：浏览器不允许写剪贴板']))
    v.dispose()
  })

  it('an invite read with Enter is still there when the key is held down', async () => {
    const v = createWorkbench({
      now: () => NOW,
      abandon: async () => true,
      canvasOp: async () => true,
      copy: async () => true,
      hostPairings: { read: async () => ({ status: 200, body: pairPayload() }), act: async () => ({ status: 200, body: { ok: true } }), now: () => NOW },
    })
    document.body.appendChild(v.root)
    v.update(BASE_STATE)
    await v.refreshHostPairings()
    const box = v.root.querySelector<HTMLInputElement>('.wb-host-pair-invite-input')!
    const said = (): string => v.root.querySelector('.wb-host-pairings .wb-sa-status')!.textContent!
    const enter = (repeat: boolean): void => { box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true })) }
    box.value = JSON.stringify({ v: 1, nonce: 'n'.repeat(24), fingerprint: FP_PEER, addresses: ['https://peer-b.lan:3082'], expires: NOW + 900_000 })
    enter(false)
    const read = said()
    expect(read).not.toBe('')
    expect(read).not.toContain('读不出')
    enter(true) // the box is empty by now
    expect(said()).toBe(read)
    v.dispose()
  })
})
