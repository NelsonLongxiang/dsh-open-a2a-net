// @vitest-environment node
/** Which session a CLI identity speaks for: its client tells its home host, signed, and nobody else learns it. */
import { generateKeyPairSync, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { sessionIn } from '../../cli/harness.mjs'
import { signCard } from '../../src/card.ts'
import { ADMISSION_QUERY_WINDOW_MS, CLI_DEPOSIT_TTL_MS, CliDepositStore, cliSessionPayload } from '../../src/cli-deposit.ts'

const HANDLE = 'seat/0123456789abcdef', OTHER = 'other/0123456789abcdef', ONE = 'claude-code:one'

describe('the session a CLI identity speaks for', () => {
  it.each([
    ['claude-code', { CLAUDE_CODE_SESSION_ID: 'a1-b2_c3', CODEX_THREAD_ID: 'two' }, 'claude-code:a1-b2_c3'], ['codex', { CLAUDE_CODE_SESSION_ID: 'one', CODEX_THREAD_ID: 'two' }, 'codex:two'],
    ['claude-code', { CODEX_THREAD_ID: 'two' }, undefined], ['claude-code', { CLAUDE_CODE_SESSION_ID: '' }, undefined], ['claude-code', {}, undefined],
    // Neither another harness, nor what names a property every object has, nor what is in no form a number has.
    ['antigravity', { CLAUDE_CODE_SESSION_ID: 'one' }, undefined], ['constructor', { CLAUDE_CODE_SESSION_ID: 'one' }, undefined], [undefined, { CLAUDE_CODE_SESSION_ID: 'one' }, undefined],
    ['codex', { CODEX_THREAD_ID: 'two words' }, undefined], ['codex', { CODEX_THREAD_ID: 'x'.repeat(129) }, undefined], ['codex', { CODEX_THREAD_ID: 'x'.repeat(128) }, `codex:${'x'.repeat(128)}`],
  ])('is told by the shell it is called in: %s, %j', (harness, env, session) => { expect(sessionIn(harness, env)).toBe(session) })

  it('is what its last publish said and signed; anything else leaves the identity where it is and names none', () => {
    const key = generateKeyPairSync('ed25519').privateKey, file = join(mkdtempSync(join(tmpdir(), 'seat-session-')), 'deposits.json'), at = { now: Date.now() }, open = (): CliDepositStore => new CliDepositStore(file, { now: () => at.now }); let store = open(); const spoken = (): string | undefined => store.seats().find(({ handle }) => handle === HANDLE)?.session
    const signs = (ts: number, session: string, by = key, handle = HANDLE): string => sign(null, Buffer.from(cliSessionPayload(handle, ts, session)), by).toString('base64')
    const card = (): string => JSON.stringify(signCard({ name: 'seat', session: 'cli-seat', team: HANDLE, capabilities: { route: true, harness: 'claude-code' }, expiresAt: at.now + 3_600_000 }, key))
    const says = (its?: { session?: unknown; sig?: unknown }, ts = at.now): string | undefined => { expect(store.deposit(card(), ts, its)).toMatchObject({ ok: true }); return spoken() }
    expect(spoken()).toBeUndefined(); expect(says()).toBeUndefined(); expect(says({ session: ONE, sig: signs(at.now, ONE) })).toBe(ONE)
    // It lasts over a restart of the host, and past the end of the deposit; it stands in no card and in no list others read.
    store = open(); expect(spoken()).toBe(ONE); expect(readFileSync(file, 'utf8')).toContain(ONE); expect(JSON.stringify([store.get(HANDLE)!.cardJson, store.directoryRows()])).not.toContain(ONE)
    const book = readFileSync(file, 'utf8'), is = { handle: HANDLE, name: 'seat', harness: 'claude-code', session: ONE }; expect(store.seats()).toEqual([{ ...is, offline: false }])
    // Who only looks marks nothing.
    at.now += CLI_DEPOSIT_TTL_MS + 1; expect(store.seats()).toEqual([{ ...is, offline: true }]); expect(readFileSync(file, 'utf8')).toBe(book)
    expect(store.list()).toEqual([]); expect(store.directoryRows()).toMatchObject([{ team: HANDLE, offline: true }]); expect(spoken()).toBe(ONE)
    // A later one, another session; one that says nothing takes it away.
    at.now += 1; expect(says({ session: 'codex:two', sig: signs(at.now, 'codex:two') })).toBe('codex:two'); at.now += 1; expect(says()).toBeUndefined()
    const good = { session: ONE, sig: signs(at.now, ONE) }, foreign = generateKeyPairSync('ed25519').privateKey, long = 'x'.repeat(201)
    for (const [what, its] of Object.entries({ 'without a signature': { session: ONE }, 'signed by another': { session: ONE, sig: signs(at.now, ONE, foreign) }, 'signed for another identity': { session: ONE, sig: signs(at.now, ONE, key, OTHER) }, 'signed at another time': { session: ONE, sig: signs(at.now - 1, ONE) }, 'signed for another session': { session: 'claude-code:two', sig: good.sig }, 'a signature that is none': { session: ONE, sig: 'x' }, 'no text': { session: 7, sig: good.sig }, 'too long': { session: long, sig: signs(at.now, long) } })) expect(says(its), what).toBeUndefined()
    expect(says(good)).toBe(ONE)
    // What was signed long ago, or before the last publish, says nothing of now.
    const old = at.now - ADMISSION_QUERY_WINDOW_MS - 1; expect(says({ session: ONE, sig: signs(old, ONE) }, old)).toBeUndefined(); expect(says({ session: ONE, sig: signs(at.now - 1, ONE) }, at.now - 1)).toBeUndefined()
    expect(says(good)).toBe(ONE); store.revoke(HANDLE); expect(spoken()).toBeUndefined()
  })
})
