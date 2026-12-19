// @vitest-environment node
/**
 * The audit's length cap: a shell command or a program longer than ANALYSIS_CAP is not analyzed. It counts as every kind
 * and raises a card of its own for each text, which says so. At the cap and under it the analysis is what it was.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ANALYSIS_CAP, credentialVerdict, overCapPreview, redactedPreview } from '../../src/superagent/host/credential-audit.ts'

const EVERY = ['credential-file', 'authorization-header', 'other-session']
const of = (length: number, head = 'echo '): string => head + 'x'.repeat(length - head.length)

const SHAPES: ReadonlyArray<[string, (text: string) => Record<string, string>]> = [
  ['bash', command => ({ command })],
  ['Bash', command => ({ command })],
  ['run_command', CommandLine => ({ CommandLine })],
  ['run_code', code => ({ code })],
]

async function host(home = mkdtempSync(join(tmpdir(), 'sa-cred-cap-'))) {
  const { SuperagentHost, CREDENTIAL_BLOCK, CREDENTIAL_PATH_CARD_GAP_MS } = await import('../../src/superagent/host/index.ts')
  const clock = { now: Date.parse('2026-12-08T10:00:00.000Z') }
  const h = new SuperagentHost({ canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-m', 'session-n'], remote: [] } : undefined,
    home, logger: { info: () => {}, warn: () => {} }, deliverToSession: () => true, interval: () => () => {}, presetOf: () => undefined,
    now: () => new Date(clock.now).toISOString() } as never)
  const cards = (session: string) => h.decisionCards().filter(c => c.by === `credential:${session}`)
  return { h, home, clock, cards, CREDENTIAL_BLOCK, CREDENTIAL_PATH_CARD_GAP_MS }
}
async function team() {
  const m = await host()
  expect(m.h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true)).toMatchObject({ ok: true })
  return m
}
const hits = (h: { state(): unknown }) => (h.state() as { credentialAudit: Array<{ card?: string; dedupedCard?: string; preview: string }> }).credentialAudit

describe('the analysis length cap', () => {
  it('is 16,000 characters: raising it takes the timing of the analysis at the new length', () => {
    expect(ANALYSIS_CAP).toBe(16_000)
  })

  it('over the cap: every kind, a card, and no word of the text decides it', () => {
    for (const [tool, args] of SHAPES) {
      expect(credentialVerdict(tool, args(of(ANALYSIS_CAP + 1))), tool).toMatchObject({ kinds: EVERY, card: EVERY, overCap: true })
    }
  })

  it('at the cap the call is analyzed as before', () => {
    for (const [tool, args] of SHAPES) {
      expect(credentialVerdict(tool, args(of(ANALYSIS_CAP))), tool).toEqual({ kinds: [], card: [] })
    }
  })

  it('only a command or a program is capped: a long write body is not', () => {
    expect(credentialVerdict('write', { file_path: 'notes.md', content: of(ANALYSIS_CAP * 2) })).toEqual({ kinds: [], card: [] })
    expect(credentialVerdict('run_code', { description: of(ANALYSIS_CAP * 2), code: 'return 1' })).toEqual({ kinds: [], card: [] })
  })

  it('a very long program is answered at once, without being analyzed', () => {
    const code = `const name = '.netrc'\n${'const value = name\n'.repeat(40_000)}`
    const from = performance.now()
    expect(credentialVerdict('run_code', { code })).toMatchObject({ overCap: true })
    expect(performance.now() - from).toBeLessThan(500)
  })

  it('the card says the call was not analyzed; a card for an analyzed call does not', async () => {
    const { h, cards } = await team()
    expect(h.auditCall('session-m', 'member', 'run_code', { code: `${of(ANALYSIS_CAP, '// ')} the-last-words` })).toEqual(EVERY)
    h.auditCall('session-n', 'member', 'bash', { command: 'cat ~/.netrc' })
    const [long] = cards('session-m'), [short] = cards('session-n')
    expect(long!.question).toContain('的 run_code 调用过长未分析')
    expect(long!.question).not.toContain('触及')
    expect(JSON.stringify(long)).toContain(`超过分析长度上限（${ANALYSIS_CAP} 字符）`)
    expect(JSON.stringify(long)).toContain('the-last-words')
    expect(hits(h)[0]!.preview).toContain('the-last-words')
    expect(short!.question).toContain('触及')
    expect(JSON.stringify(short)).not.toContain('超过分析长度上限')
    await h.stop()
  })

  it('each text has its own card; only the same text again within 24 hours shares one', async () => {
    const { h, clock, cards, CREDENTIAL_PATH_CARD_GAP_MS } = await team()
    const first = { command: of(ANALYSIS_CAP + 1) }, other = { command: of(ANALYSIS_CAP + 1, 'printf ') }
    h.auditCall('session-m', 'member', 'bash', first)
    clock.now += 5 * 60_000
    h.auditCall('session-m', 'member', 'bash', other)
    expect(cards('session-m')).toHaveLength(2)
    h.auditCall('session-m', 'member', 'bash', first)
    expect(cards('session-m')).toHaveLength(2)
    expect(hits(h).at(-1)).toMatchObject({ dedupedCard: cards('session-m')[0]!.id })
    // The same text as a program is another call.
    h.auditCall('session-m', 'member', 'run_code', { code: first.command })
    expect(cards('session-m')).toHaveLength(3)
    // A card without paths still has its own 10 minutes: a long call neither uses nor holds them.
    h.auditCall('session-m', 'member', 'bash', { command: 'curl -H "x-api-key: abc" http://127.0.0.1:1' })
    expect(cards('session-m')).toHaveLength(4)
    clock.now += CREDENTIAL_PATH_CARD_GAP_MS
    h.auditCall('session-m', 'member', 'bash', first)
    expect(cards('session-m')).toHaveLength(5)
    await h.stop()
  })

  it('after a restart the card still names its tool, so blocking it works', async () => {
    const m = await team()
    m.h.auditCall('session-m', 'member', 'bash', { command: of(ANALYSIS_CAP + 1) })
    const id = m.cards('session-m')[0]!.id
    await m.h.stop()
    const n = await host(m.home)
    expect(n.h.decide(id, 'choose', n.CREDENTIAL_BLOCK)).toMatchObject({ ok: true, action: 'block-tool', tool: 'bash', blocked: true })
    await n.h.stop()
  })

  it('millions of characters are recorded and carded like any long call', async () => {
    const { h, cards } = await team()
    expect(h.auditCall('session-m', 'member', 'bash', { command: 'x'.repeat(8_000_000) })).toEqual(EVERY)
    expect(cards('session-m')).toHaveLength(1)
    expect(() => redactedPreview({ content: 'x'.repeat(8_000_000) })).not.toThrow()
    await h.stop()
  })

  it('the preview of a long call shows its start and its end, blanked', () => {
    const command = `echo start ${'a '.repeat(ANALYSIS_CAP)}finish password=hunter2hunter2`
    const preview = overCapPreview('bash', { command, description: 'not shown' })
    expect(preview.startsWith('echo start a a')).toBe(true)
    expect(preview.endsWith('finish password=<redacted>')).toBe(true)
    expect(preview).not.toContain('hunter2')
    expect(preview).not.toContain('not shown')
    expect(preview.length).toBeLessThanOrEqual(210)
  })

  it('a value the preview window ends or starts in is left out whole', () => {
    // The blanked run before it is short, so the end of the window would otherwise show.
    const atTheEnd = redactedPreview({ command: `${'a'.repeat(7_980)} password=hunter2hunter2` })
    expect(atTheEnd).not.toContain('password=h')
    const atTheStart = overCapPreview('bash', { command: `${'b '.repeat(8_000)}hunter2hunter2 ${'a'.repeat(7_990)}` })
    expect(atTheStart).not.toContain('ter2')
  })
})
