// @vitest-environment node
/**
 * #57 S1: unit tests for `preflightDirectForward` covering all 7 gate scenarios,
 * zero dispatch/ledger side effects, and zero peer-URL / peer-list leakage.
 */
import { describe, expect, it, vi } from 'vitest'
import { preflightDirectForward, type ForwardPreflightDeps } from '../../src/direct-forward.ts'
import type { A2aPeerCard } from '../../src/types.ts'

const CALLER = 'check57-cli/0123456789abcdef'
const SECRET_PEER_A = 'http://10.99.88.77:13080'
const SECRET_PEER_B = 'http://10.99.88.78:13080'

function canvasCard(team: string, members: string[]): A2aPeerCard {
  return {
    name: 'beta',
    session: 'beta-host',
    team: 'beta',
    publicKey: 'pk-beta',
    signature: 'sig',
    expiresAt: Date.now() + 60_000,
    canvasOrg: [{ name: team.split('/').pop()!, team, members }],
  } as unknown as A2aPeerCard
}

function makeDeps(overrides: Partial<ForwardPreflightDeps> = {}): ForwardPreflightDeps {
  return {
    enabled: () => true,
    isolated: () => false,
    deposited: () => true,
    localMatch: () => false,
    scope: async () => ({ ok: true }),
    candidates: async () => ({
      urls: [SECRET_PEER_A],
      card: async () => canvasCard('beta/canvas/ops', [CALLER, 'beta/aabbccdd']),
    }),
    ...overrides,
  }
}

describe('#57 S1 preflightDirectForward (7 scenarios + zero peer leakage)', () => {
  it('1. local match: succeeds without forwarding even when forwardDirect is off or host is isolated', async () => {
    const candidates = vi.fn()
    const scope = vi.fn()
    const out = await preflightDirectForward(makeDeps({
      enabled: () => false,
      isolated: () => true,
      localMatch: team => team === 'alpha/11223344',
      scope,
      candidates,
    }), { team: 'alpha/11223344', caller: CALLER, localCliProof: true })

    expect(out.ok).toBe(true)
    expect(out.localMatch).toBe(true)
    expect(out.willForward).toBe(false)
    expect(out.checks).toEqual([
      { id: 'local', ok: true, detail: 'target is served locally on this host' },
      { id: 'localCliProof', ok: true },
      { id: 'deposit', ok: true },
    ])
    expect(scope).not.toHaveBeenCalled()
    expect(candidates).not.toHaveBeenCalled()

    // Local match still refuses when deposit expired or bound proof is missing.
    const expiredLocal = await preflightDirectForward(makeDeps({
      deposited: () => false,
      localMatch: () => true,
    }), { team: 'alpha/11223344', caller: CALLER, localCliProof: true })
    expect(expiredLocal.ok).toBe(false)
    expect(expiredLocal.localMatch).toBe(true)
    expect(expiredLocal.willForward).toBe(false)
    expect(expiredLocal.checks.at(-1)).toMatchObject({ id: 'deposit', ok: false })
  })

  it('2. cross-host forwardable: succeeds with willForward=true and leaks zero peer URLs', async () => {
    const out = await preflightDirectForward(makeDeps({
      candidates: async () => ({
        urls: [SECRET_PEER_A, SECRET_PEER_B],
        card: async () => canvasCard('beta/canvas/ops', [CALLER, 'beta/aabbccdd']),
      }),
    }), { team: 'beta/canvas/ops', caller: CALLER, localCliProof: true })

    expect(out).toEqual({
      ok: true,
      handle: CALLER,
      team: 'beta/canvas/ops',
      localMatch: false,
      willForward: true,
      checks: [
        { id: 'forwardDirect', ok: true },
        { id: 'isolated', ok: true },
        { id: 'localCliProof', ok: true },
        { id: 'deposit', ok: true },
        { id: 'senderScope', ok: true },
        { id: 'candidate', ok: true },
      ],
    })
    const raw = JSON.stringify(out)
    expect(raw).not.toContain(SECRET_PEER_A)
    expect(raw).not.toContain(SECRET_PEER_B)
    expect(raw).not.toContain('10.99.88')
  })

  it('3. forwardDirect=false: stops at forwardDirect without consulting scope or candidates', async () => {
    const scope = vi.fn()
    const candidates = vi.fn()
    const out = await preflightDirectForward(makeDeps({
      enabled: () => false,
      scope,
      candidates,
    }), { team: 'beta/canvas/ops', caller: CALLER, localCliProof: true })

    expect(out.ok).toBe(false)
    expect(out.willForward).toBe(false)
    expect(out.reason).toContain('forwardDirect is off')
    expect(out.next).toContain('forwardDirect: true')
    expect(out.checks).toEqual([{ id: 'forwardDirect', ok: false, detail: 'forwardDirect is off' }])
    expect(scope).not.toHaveBeenCalled()
    expect(candidates).not.toHaveBeenCalled()
  })

  it('4. isolated=true: stops at isolated without consulting scope or candidates', async () => {
    const candidates = vi.fn()
    const out = await preflightDirectForward(makeDeps({
      isolated: () => true,
      candidates,
    }), { team: 'beta/canvas/ops', caller: CALLER, localCliProof: true })

    expect(out.ok).toBe(false)
    expect(out.willForward).toBe(false)
    expect(out.reason).toContain('host is isolated')
    expect(out.checks.at(-1)).toMatchObject({ id: 'isolated', ok: false })
    expect(candidates).not.toHaveBeenCalled()
  })

  it('5. deposit expired and missing localCliProof: fails closed with distinct repair hints', async () => {
    const noProof = await preflightDirectForward(makeDeps(), { team: 'beta/canvas/ops', caller: CALLER, localCliProof: false })
    expect(noProof.ok).toBe(false)
    expect(noProof.checks.at(-1)).toMatchObject({ id: 'localCliProof', ok: false })
    expect(noProof.next).toContain('originClaimAudiences')

    const expired = await preflightDirectForward(makeDeps({ deposited: () => false }), { team: 'beta/canvas/ops', caller: CALLER, localCliProof: true })
    expect(expired.ok).toBe(false)
    expect(expired.checks.at(-1)).toMatchObject({ id: 'deposit', ok: false })
    expect(expired.reason).toContain('caller is not an online local CLI deposit')
    expect(expired.next).toContain('a2a-net publish')
  })

  it('6. outboundScope refused: fails at senderScope with matching hint and never queries candidates', async () => {
    const candidates = vi.fn()
    for (const scopeHint of [false, true]) {
      const out = await preflightDirectForward(makeDeps({
        scope: async () => ({ ok: false, error: 'no shared canvas' }),
        scopeHint,
        candidates,
      }), { team: 'beta/canvas/ops', caller: CALLER, localCliProof: true })

      expect(out.ok).toBe(false)
      expect(out.willForward).toBe(false)
      expect(out.reason).toContain('target is outside sender scope: no shared canvas')
      expect(out.checks.at(-1)).toMatchObject({ id: 'senderScope', ok: false })
      expect(out.next).toContain(scopeHint ? CALLER : 'drag it')
    }
    expect(candidates).not.toHaveBeenCalled()
  })

  it('7. candidate missing, ambiguous owners, or empty canvas receivers: fails closed with zero peer URL leakage', async () => {
    const empty = await preflightDirectForward(makeDeps({
      candidates: async () => ({ urls: [], card: async () => undefined }),
    }), { team: 'beta/canvas/ops', caller: CALLER, localCliProof: true })
    expect(empty.ok).toBe(false)
    expect(empty.checks.at(-1)).toMatchObject({ id: 'candidate', ok: false })
    expect(empty.reason).toContain('no eligible peer candidate')
    expect(JSON.stringify(empty)).not.toContain('http://')

    const ambiguousCanvas = await preflightDirectForward(makeDeps({
      candidates: async (_team, failures) => {
        failures.push(`ambiguous: ${SECRET_PEER_A} and ${SECRET_PEER_B}`)
        return { urls: [], card: async () => undefined }
      },
    }), { team: 'beta/canvas/ops', caller: CALLER, localCliProof: true })
    expect(ambiguousCanvas.ok).toBe(false)
    expect(ambiguousCanvas.checks.at(-1)).toMatchObject({ id: 'candidate', ok: false })
    expect(ambiguousCanvas.next).toContain('@<fp8>')
    expect(JSON.stringify(ambiguousCanvas)).not.toContain(SECRET_PEER_A)
    expect(JSON.stringify(ambiguousCanvas)).not.toContain(SECRET_PEER_B)

    const ambiguousMember = await preflightDirectForward(makeDeps({
      candidates: async (_team, failures) => {
        failures.push('ambiguous member owners; select an owner-qualified handle')
        return { urls: [], card: async () => undefined }
      },
    }), { team: 'beta/11223344', caller: CALLER, localCliProof: true })
    expect(ambiguousMember.ok).toBe(false)
    expect(ambiguousMember.reason).toContain('ambiguous member owners')

    const noReceivers = await preflightDirectForward(makeDeps({
      candidates: async () => ({
        urls: [SECRET_PEER_A],
        card: async () => canvasCard('beta/canvas/ops', [CALLER]),
      }),
    }), { team: 'beta/canvas/ops', caller: CALLER, localCliProof: true })
    expect(noReceivers.ok).toBe(false)
    expect(noReceivers.reason).toContain('canvas lists no receiving member')
    expect(noReceivers.next).toContain('lists no member besides you')
    expect(JSON.stringify(noReceivers)).not.toContain(SECRET_PEER_A)
  })
})
