/**
 * Every identity says which harness it runs in. The client finds it out by what a harness gives the commands it runs, and says
 * so when it cannot tell; a reader takes only what has the form of an id.
 */
import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { ALSO as CLIENT_ALSO, harnessesIn, harnessId, HARNESS_IDS } from '../../cli/harness.mjs'
import { harnessName } from '../../nexus-stage/src/harness-names.ts'
import { signCard, verifyCard } from '../../src/card.ts'
import { ALSO, harnessOf, meansHarness } from '../../src/harness.ts'

describe('the harness of an identity', () => {
  it.each([
    [{ CLAUDECODE: '1', AI_AGENT: 'claude-code_2-1-355_agent' }, ['claude-code']],
    [{ CODEX_THREAD_ID: 't' }, ['codex']], [{ CODEX_CI: '1' }, ['codex']], [{ CODEX_SANDBOX: 'seatbelt' }, ['codex']],
    [{ ANTIGRAVITY_AGENT: '1' }, ['antigravity']], [{ GEMINI_CLI: '1' }, ['gemini-cli']], [{ CURSOR_AGENT: '1' }, ['cursor']],
    [{ OPENCODE: '1' }, ['opencode']], [{ COPILOT_CLI: '1' }, ['copilot']], [{ PI_CODING_AGENT: 'true', AI_AGENT: 'pi' }, ['pi']],
    [{ DSH_SESSION_ID: 's' }, ['dsh']],
    // Copilot names the place it runs in as well.
    [{ AI_AGENT: 'github_copilot_vscode_agent' }, ['copilot']], [{ COPILOT_CLI: '1', AI_AGENT: 'github_copilot_cli' }, ['copilot']],
    // One this client has not heard of, by the common variable; what is in no known form is no name.
    [{ AI_AGENT: 'newone@1.2' }, ['newone']], [{ AI_AGENT: 'new-one v3 beta' }, ['new-one']], [{ AI_AGENT: 'newone' }, ['newone']], [{ AI_AGENT: 'some_agent' }, []], [{ AI_AGENT: 'agy' }, ['antigravity']], [{ AI_AGENT: '?' }, []], [{ AI_AGENT: '1' }, []], [{ AI_AGENT: 'true', OPENCODE: '1' }, ['opencode']],
    ...['TRUE', 'yes', 'false', 'no', 'none', 'agent'].map(word => [{ AI_AGENT: word }, []] as [Record<string, string>, string[]]), [{ AI_AGENT: ' Claude-Code_2-1-355_agent' }, ['claude-code']],
    [{}, []], [{ CLAUDECODE: '', AI_AGENT: '' }, []], [{ PATH: '/bin', TERM: 'x' }, []],
    // Codex started from the shell of Claude Code.
    [{ CLAUDECODE: '1', AI_AGENT: 'claude-code_2-1-355_agent', CODEX_THREAD_ID: 't' }, ['claude-code', 'codex']],
  ])('is told by what it gives its commands: %j', (env, ids) => { expect(harnessesIn(env)).toEqual(ids) })

  it('has one id, whatever name it is called by', () => {
    for (const [id, names] of [['claude-code', ['claude', 'Claude-Code']], ['antigravity', [' agy ']], ['gemini-cli', ['gemini']], ['cursor', ['cursor-cli']], ['copilot', ['copilot-cli', 'github-copilot', 'github-copilot-cli']], ['dsh', ['deepseek-harness']], ['kimi-cli', ['kimi-cli']], ['script', ['script']], ['constructor', ['constructor']]] as const) {
      for (const name of names) expect(harnessId(name), name).toBe(id)
    }
    expect(['', 'two words', '-x', 'x'.repeat(33), 'ü', undefined].map(harnessId)).toEqual(Array(6).fill(undefined))
  })

  it('is found by its id, by its name in words and by the first of them', () => {
    for (const words of ['claude-code', 'Claude Code', 'claude']) expect(meansHarness(words, 'claude-code'), words).toBe(true)
    for (const [words, id] of [['GitHub Copilot', 'copilot'], ['agy', 'antigravity'], [' AGY ', 'antigravity'], ['roo', 'roo-code']] as const) expect(meansHarness(words, id), words).toBe(true)
    expect(Object.fromEntries(ALSO)).toEqual(CLIENT_ALSO)
    for (const [words, id] of [['pi', 'copilot'], ['agy', 'agy'], ['code', 'claude-code'], ['clau', 'claude-code'], ['', 'codex'], ['codex', undefined]] as const) expect(meansHarness(words, id), words).toBe(false)
  })

  it('is read from a card only as an id', () => {
    expect(harnessOf({ capabilities: { route: true, harness: 'codex' } })).toBe('codex')
    for (const harness of [undefined, '', 'Codex', 'a b', '<b>', 7, true, ['codex'], 'x'.repeat(33)]) expect(harnessOf({ capabilities: { harness } })).toBeUndefined()
    for (const card of [undefined, null, {}, { capabilities: null }, { capabilities: 'codex' }]) expect(harnessOf(card)).toBeUndefined()
    // Another host's card lists its clients with theirs.
    const { privateKey } = generateKeyPairSync('ed25519')
    const card = signCard({ name: 'n', session: 's', team: 'far', capabilities: { route: true }, expiresAt: Date.now() + 60_000 } as never, privateKey)
    const listed = (harness: unknown): unknown => (verifyCard({ ...card, sessionTeams: [{ team: 'seat/0123456789abcdef', name: 'seat', description: '', harness }] }, Date.now()) as any).card.sessionTeams[0]
    expect(listed('codex')).toMatchObject({ harness: 'codex' })
    for (const harness of ['<b>', 'x'.repeat(5000), 7, {}]) { expect(listed(harness)).toMatchObject({ name: 'seat' }); expect(listed(harness)).not.toHaveProperty('harness') }
  })

  it('has a name on the page; only a client that names none is told of', () => {
    for (const id of [...HARNESS_IDS, 'a2a-net']) expect(harnessName({ team: 'x/1', harness: id }), id).not.toBe(id)
    expect(harnessName({ team: 'x/1', harness: 'newone' })).toBe('newone')
    expect(harnessName({ team: 'seat/0123456789abcdef' })).toBe('harness 未知')
    expect(harnessName({ team: 'dsh/01234567' })).toBeUndefined()
  })
})
