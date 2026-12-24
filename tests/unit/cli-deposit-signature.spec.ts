// @vitest-environment node
/** Unit tests: cli-deposit inbox/revoke require handle signature. */
import { describe, expect, it } from 'vitest'
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync } from '../temp-dirs.ts'
import {
  ADMISSION_QUERY_WINDOW_MS,
  CliDepositStore,
  cliDepositActionPayload,
  cliDepositPublicKey,
  verifyCliDepositAction,
} from '../../src/cli-deposit.ts'
import { adminRefusalNext, registerAdminFaces } from '../../src/faces/admin.ts'
import { LayoutStore } from '../../src/layout-store.ts'
import { signCard } from '../../src/card.ts'

const HANDLE_A = 'alpha-cli/0123456789abcdef'
const HANDLE_B = 'beta-cli/fedcba9876543210'

function makeIdentity(handle: string, key = generateKeyPairSync('ed25519').privateKey) {
  const name = handle.split('/')[0]!
  const cardJson = JSON.stringify(signCard({
    name,
    session: `cli-${name}`,
    team: handle,
    capabilities: { route: true, async: true },
    expiresAt: Date.now() + 3_600_000,
  }, key))
  return { handle, key, cardJson }
}

function signAction(key: KeyObject, action: 'inbox' | 'revoke', handle: string, ts: number, afterSeq?: number): string {
  return sign(null, Buffer.from(cliDepositActionPayload(action, handle, ts, afterSeq)), key).toString('base64')
}

function mountAdminWithStore(cliDeposits: CliDepositStore) {
  type Handler = (req: unknown, res: unknown) => void
  const routes = new Map<string, Handler>()
  const layoutStore = new LayoutStore(join(mkdtempSync(join(tmpdir(), 'cli-sig-admin-')), 'canvas-layout.json'))
  registerAdminFaces({ register: (row: { path: string; handler: Handler }) => { routes.set(row.path, row.handler); return () => {} } } as never, {
    ctx: { effect: (fn: () => unknown) => fn(), get: () => undefined, on: () => () => {} },
    config: { team: 'zone' },
    logger: { info: () => {}, warn: () => {} },
    home: mkdtempSync(join(tmpdir(), 'cli-sig-home-')),
    controlRoute: (fn: Handler) => fn,
    readJsonBody: (req: { body?: unknown }, _res: unknown, use: (body: unknown) => void) => { use(req.body ?? {}) },
    liveRoots: new Map(),
    sessionNodes: new Map(),
    joinedSessions: { has: () => false, add: () => {}, remove: () => {} },
    canvasStore: { onChange: () => () => {}, hasTeam: () => false, clearCliHomeForLocal: () => false },
    peerStore: { list: () => [] },
    cardCache: new Map(),
    layoutStore,
    teamAuditRing: [],
    revokeCanvasMember: () => true,
    cliDeposits,
  } as never)
  return (body: Record<string, unknown>) => new Promise<{ status: number; body: Record<string, unknown> }>(resolve => {
    let status = 0
    routes.get('/__dsh_a2a/cli-deposit')!({ method: 'POST', url: '/__dsh_a2a/cli-deposit', headers: {}, body }, {
      writeHead: (s: number) => { status = s },
      end: (text: string) => { resolve({ status, body: JSON.parse(text) as Record<string, unknown> }) },
    })
  })
}

describe('cli-deposit inbox/revoke require handle signature', () => {
  it('verifyCliDepositAction accepts valid signatures and rejects unsigned, wrong sig, cross-handle, cross-action, and expired timestamps', () => {
    let now = Date.now()
    const store = new CliDepositStore(join(mkdtempSync(join(tmpdir(), 'cli-sig-store-')), 'deposits.json'), { now: () => now })
    const a = makeIdentity(HANDLE_A)
    const b = makeIdentity(HANDLE_B)
    expect(store.deposit(a.cardJson).ok).toBe(true)
    expect(store.deposit(b.cardJson).ok).toBe(true)

    const keyA = cliDepositPublicKey(store, HANDLE_A)
    const keyB = cliDepositPublicKey(store, HANDLE_B)
    expect(keyA).toBeDefined()
    expect(keyB).toBeDefined()

    for (const action of ['inbox', 'revoke'] as const) {
      // Valid signature passes.
      const validSig = signAction(a.key, action, HANDLE_A, now)
      expect(verifyCliDepositAction(keyA, { action, handle: HANDLE_A, ts: now, sig: validSig }, now)).toBe(true)

      // Unsigned (empty sig or non-finite ts) is refused.
      expect(verifyCliDepositAction(keyA, { action, handle: HANDLE_A, ts: now, sig: '' }, now)).toBe(false)
      expect(verifyCliDepositAction(keyA, { action, handle: HANDLE_A, ts: Number.NaN, sig: validSig }, now)).toBe(false)

      // Wrong signature is refused.
      expect(verifyCliDepositAction(keyA, { action, handle: HANDLE_A, ts: now, sig: 'not-a-valid-signature' }, now)).toBe(false)
      const wrongKey = generateKeyPairSync('ed25519').privateKey
      expect(verifyCliDepositAction(keyA, { action, handle: HANDLE_A, ts: now, sig: signAction(wrongKey, action, HANDLE_A, now) }, now)).toBe(false)

      // Cross-handle: B's key signing for A, or A's signature replayed against B, is refused.
      expect(verifyCliDepositAction(keyA, { action, handle: HANDLE_A, ts: now, sig: signAction(b.key, action, HANDLE_A, now) }, now)).toBe(false)
      expect(verifyCliDepositAction(keyB, { action, handle: HANDLE_B, ts: now, sig: validSig }, now)).toBe(false)

      // Cross-action replay (inbox sig used as revoke, or vice versa) is refused.
      const otherAction = action === 'inbox' ? 'revoke' : 'inbox'
      expect(verifyCliDepositAction(keyA, { action: otherAction, handle: HANDLE_A, ts: now, sig: validSig }, now)).toBe(false)

      // Expired / future timestamp outside ADMISSION_QUERY_WINDOW_MS is refused.
      expect(verifyCliDepositAction(keyA, { action, handle: HANDLE_A, ts: now, sig: validSig }, now + ADMISSION_QUERY_WINDOW_MS + 1)).toBe(false)
      expect(verifyCliDepositAction(keyA, { action, handle: HANDLE_A, ts: now, sig: validSig }, now - ADMISSION_QUERY_WINDOW_MS - 1)).toBe(false)
    }

    // `afterSeq` is bound into the signed inbox payload.
    const sigWithAfter = signAction(a.key, 'inbox', HANDLE_A, now, 3)
    expect(verifyCliDepositAction(keyA, { action: 'inbox', handle: HANDLE_A, ts: now, sig: sigWithAfter, afterSeq: 3 }, now)).toBe(true)
    expect(verifyCliDepositAction(keyA, { action: 'inbox', handle: HANDLE_A, ts: now, sig: sigWithAfter, afterSeq: 2 }, now)).toBe(false)
    expect(verifyCliDepositAction(keyA, { action: 'inbox', handle: HANDLE_A, ts: now, sig: sigWithAfter }, now)).toBe(false)

    // Expired tombstone retains its held key so the handle owner can still read mailbox or revoke.
    now += 5 * 60 * 60 * 1000
    expect(store.get(HANDLE_A)).toBeUndefined()
    const tombKey = cliDepositPublicKey(store, HANDLE_A)
    expect(tombKey).toBe(keyA)
    expect(verifyCliDepositAction(tombKey, { action: 'revoke', handle: HANDLE_A, ts: now, sig: signAction(a.key, 'revoke', HANDLE_A, now) }, now)).toBe(true)
  })

  it('admin /__dsh_a2a/cli-deposit enforces handle signature on inbox and revoke with explicit upgrade prompt for unsigned requests', async () => {
    const store = new CliDepositStore(join(mkdtempSync(join(tmpdir(), 'cli-sig-face-')), 'deposits.json'))
    const a = makeIdentity(HANDLE_A)
    const b = makeIdentity(HANDLE_B)
    expect(store.deposit(a.cardJson).ok).toBe(true)
    expect(store.deposit(b.cardJson).ok).toBe(true)
    store.mail(HANDLE_A, 'zone/11111111', 'message-for-alpha')
    store.mail(HANDLE_B, 'zone/22222222', 'message-for-beta')

    const call = mountAdminWithStore(store)
    const now = Date.now()

    // 1) Unsigned inbox / revoke -> refused with upgrade hint, no mail returned and deposit intact.
    const unsignedInbox = await call({ action: 'inbox', handle: HANDLE_A })
    expect(unsignedInbox.status).toBe(200)
    expect(unsignedInbox.body).toEqual({
      ok: false,
      code: 'cli-signature-required',
      error: 'cli-deposit inbox requires a handle signature — upgrade your a2a-net CLI',
      next: adminRefusalNext('cli-signature-required'),
    })
    const unsignedRevoke = await call({ action: 'revoke', handle: HANDLE_A })
    expect(unsignedRevoke.body).toEqual({
      ok: false,
      code: 'cli-signature-required',
      error: 'cli-deposit revoke requires a handle signature — upgrade your a2a-net CLI',
      next: adminRefusalNext('cli-signature-required'),
    })
    expect(store.get(HANDLE_A)).toBeDefined()

    // 2) Wrong signature -> refused.
    const badInbox = await call({ action: 'inbox', handle: HANDLE_A, ts: now, sig: 'invalid-sig' })
    expect(badInbox.body).toMatchObject({ ok: false, code: 'cli-signature-invalid', next: adminRefusalNext('cli-signature-invalid') })
    const badRevoke = await call({ action: 'revoke', handle: HANDLE_A, ts: now, sig: 'invalid-sig' })
    expect(badRevoke.body).toMatchObject({ ok: false, code: 'cli-signature-invalid', next: adminRefusalNext('cli-signature-invalid') })
    expect(store.get(HANDLE_A)).toBeDefined()

    // 3) Cross-handle (B signing for A) -> refused for both inbox and revoke.
    const crossInbox = await call({ action: 'inbox', handle: HANDLE_A, ts: now, sig: signAction(b.key, 'inbox', HANDLE_A, now) })
    expect(crossInbox.body).toMatchObject({ ok: false, code: 'cli-signature-invalid' })
    const crossRevoke = await call({ action: 'revoke', handle: HANDLE_A, ts: now, sig: signAction(b.key, 'revoke', HANDLE_A, now) })
    expect(crossRevoke.body).toMatchObject({ ok: false, code: 'cli-signature-invalid' })
    expect(store.get(HANDLE_A)).toBeDefined()

    // 4) Expired timestamp -> refused for both inbox and revoke.
    const staleTs = now - ADMISSION_QUERY_WINDOW_MS - 1_000
    const staleInbox = await call({ action: 'inbox', handle: HANDLE_A, ts: staleTs, sig: signAction(a.key, 'inbox', HANDLE_A, staleTs) })
    expect(staleInbox.body).toMatchObject({ ok: false, code: 'cli-signature-invalid' })
    const staleRevoke = await call({ action: 'revoke', handle: HANDLE_A, ts: staleTs, sig: signAction(a.key, 'revoke', HANDLE_A, staleTs) })
    expect(staleRevoke.body).toMatchObject({ ok: false, code: 'cli-signature-invalid' })
    expect(store.get(HANDLE_A)).toBeDefined()

    // 5) Valid signature -> admitted.
    const okInbox = await call({ action: 'inbox', handle: HANDLE_A, ts: now, sig: signAction(a.key, 'inbox', HANDLE_A, now) })
    expect(okInbox.body.ok).toBe(true)
    expect((okInbox.body.mail as Array<{ text: string }>).map(m => m.text)).toEqual(['message-for-alpha'])

    const okAfter = await call({ action: 'inbox', handle: HANDLE_A, after_seq: 1, ts: now, sig: signAction(a.key, 'inbox', HANDLE_A, now, 1) })
    expect(okAfter.body.ok).toBe(true)
    expect(okAfter.body.mail).toEqual([])

    const okRevoke = await call({ action: 'revoke', handle: HANDLE_A, ts: now, sig: signAction(a.key, 'revoke', HANDLE_A, now) })
    expect(okRevoke.body).toEqual({ ok: true })
    expect(store.get(HANDLE_A)).toBeUndefined()
    // Handle B remains untouched.
    expect(store.get(HANDLE_B)).toBeDefined()
  })

  it('the CLI signs the same inbox/revoke bytes the host verifies', () => {
    const cli = readFileSync(join(process.cwd(), 'cli/a2a.mjs'), 'utf8')
    expect(cli).toContain("['a2a-cli-inbox', handle, ts]")
    expect(cli).toContain("['a2a-cli-revoke', id.handle, ts]")
    expect(cli).toContain("['a2a-cli-publish', id.handle, ts]")
    expect(cliDepositActionPayload('inbox', 'h', 1)).toBe(JSON.stringify(['a2a-cli-inbox', 'h', 1]))
    expect(cliDepositActionPayload('inbox', 'h', 1, 2)).toBe(JSON.stringify(['a2a-cli-inbox/2', 'h', 1, 2]))
    expect(cliDepositActionPayload('revoke', 'h', 1)).toBe(JSON.stringify(['a2a-cli-revoke', 'h', 1]))
    expect(cliDepositActionPayload('publish', 'h', 1)).toBe(JSON.stringify(['a2a-cli-publish', 'h', 1]))
  })
})
