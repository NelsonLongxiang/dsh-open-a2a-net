// @vitest-environment node
/**
 * The audit's length cap: a shell command or a program longer than ANALYSIS_CAP is not analyzed. It counts as every kind
 * and raises the card, which says so. At the cap and under it the analysis is what it was.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ANALYSIS_CAP, credentialVerdict } from '../../src/superagent/host/credential-audit.ts'

const EVERY = ['credential-file', 'authorization-header', 'other-session']
const of = (length: number, head = 'echo '): string => head + 'x'.repeat(length - head.length)

const SHAPES: ReadonlyArray<[string, (text: string) => Record<string, string>]> = [
  ['bash', command => ({ command })],
  ['Bash', command => ({ command })],
  ['run_command', CommandLine => ({ CommandLine })],
  ['run_code', code => ({ code })],
]

describe('the analysis length cap', () => {
  it('over the cap: every kind, a card, and no word of the text decides it', () => {
    for (const [tool, args] of SHAPES) {
      expect(credentialVerdict(tool, args(of(ANALYSIS_CAP + 1))), tool).toEqual({ kinds: EVERY, card: EVERY, overCap: true })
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
    const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
    const h = new SuperagentHost({ canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-m', 'session-n'], remote: [] } : undefined,
      home: mkdtempSync(join(tmpdir(), 'sa-cred-cap-')), logger: { info: () => {}, warn: () => {} }, deliverToSession: () => true, interval: () => () => {} } as never)
    expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true)).toMatchObject({ ok: true })
    expect(h.auditCall('session-m', 'member', 'run_code', { code: of(ANALYSIS_CAP + 1, '// ') })).toEqual(EVERY)
    h.auditCall('session-n', 'member', 'bash', { command: 'cat ~/.netrc' })
    const card = (session: string) => JSON.stringify(h.decisionCards().find(c => c.by === `credential:${session}`))
    expect(card('session-m')).toContain(`超过分析长度上限（${ANALYSIS_CAP} 字符）`)
    expect(card('session-n')).toContain('命令预览')
    expect(card('session-n')).not.toContain('超过分析长度上限')
    await h.stop()
  })
})
