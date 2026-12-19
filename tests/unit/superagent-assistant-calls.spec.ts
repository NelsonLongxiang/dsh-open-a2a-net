// @vitest-environment node
/** #931 R2c: which audit rows are a team's `a2a_user` calls, what the panel is shown of one, and the audit reader's `match`. */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { ASSISTANT_AUDIT_NAME, ASSISTANT_AUDIT_PATH, assistantAuditMatch, projectAssistantCall } from '../../src/superagent/host/assistant-user.ts'
import { OwnerDelegates, readOwnerDelegateAudit } from '../../src/superagent/host/owner-delegate.ts'
import { USER_COMMAND_SPECS } from '../../src/user-commands-manifest.ts'

const DIGEST = '0123456789abcdef0123456789abcdef'
const good = { name: ASSISTANT_AUDIT_NAME, method: 'TOOL', path: ASSISTANT_AUDIT_PATH, caller: 'a2a_user:team-a:session-1' }
const call = { at: '2026-12-10T10:00:00.000Z', caller: 'a2a_user:team-a:session-1', action: 'a2a_user.state', target: 'tk-1', argsDigest: DIGEST }

describe('which audit rows are a team\'s assistant calls', () => {
  const match = assistantAuditMatch('team-a')
  it('keeps a row written as the assistant, on the tool\'s path, by a caller of that team', () => {
    expect(match(good)).toBe(true)
    expect(match({ ...good, caller: 'a2a_user:team-a:session-A.b_c-9' })).toBe(true)
  })
  it.each([
    ['another name', { name: 'browser-owner' }], ['another method', { method: 'POST' }], ['another path', { path: '/__dsh_a2a/superagent' }],
    ['another team', { caller: 'a2a_user:team-b:session-1' }], ['a longer team name', { caller: 'a2a_user:team-a-x:session-1' }],
    ['a team name that only contains it', { caller: 'a2a_user:xteam-a:session-1' }], ['no session', { caller: 'a2a_user:team-a:' }],
    ['a session of several parts', { caller: 'a2a_user:team-a:session-1:more' }], ['a session with a space', { caller: 'a2a_user:team-a:session 1' }],
    ['no caller', { caller: undefined }], ['a caller that is not text', { caller: 7 }], ['a caller of no tool', { caller: 'team-a:session-1' }],
    ['the team name somewhere in a prefix of the right length', { caller: 'xxteam-axxxxxxxxsession-1' }],
  ])('leaves out a row with %s', (_name, over) => { expect(match({ ...good, ...over })).toBe(false) })
})

describe('what the panel is shown of one call', () => {
  it('is the time, the seat, the command, what it named and the digest of the arguments, and nothing else', () => {
    expect(projectAssistantCall({ ...call, secret: 'MARKER', args: { text: 'MARKER' } } as never, 'team-a')).toEqual({ at: call.at, session: 'session-1', command: 'state', target: 'tk-1', argsDigest: DIGEST })
  })
  it('shows every command an assistant may use, those of several words too', () => {
    const open = USER_COMMAND_SPECS.filter(spec => spec.category !== 'admin-forbidden').map(spec => spec.command)
    expect(open).toEqual(expect.arrayContaining(['request status', 'session read', 'session prompt']))
    for (const command of open) expect(projectAssistantCall({ ...call, action: `a2a_user.${command}` }, 'team-a')?.command, command).toBe(command)
  })
  it('shows a call that named nothing with an empty target', () => {
    const { target: _target, ...without } = call
    expect(projectAssistantCall(without, 'team-a')?.target).toBe('')
    expect(projectAssistantCall({ ...call, target: '' }, 'team-a')?.target).toBe('')
  })
  it.each([
    ['another team', { caller: 'a2a_user:team-b:session-1' }], ['no caller', { caller: undefined }], ['a caller that is not text', { caller: 7 }],
    ['a session that is not one', { caller: 'a2a_user:team-a:session 1' }], ['no session', { caller: 'a2a_user:team-a:' }],
    ['an action of another tool', { action: 'a2a_route.send' }], ['an action with another prefix of the same length', { action: 'xxxxxxxxxstate' }], ['no action', { action: undefined }], ['an action that is not text', { action: 5 }],
    ['an upper-case command', { action: 'a2a_user.State' }], ['an empty command', { action: 'a2a_user.' }], ['a command with two spaces', { action: 'a2a_user.a  b' }], ['a command that ends in a space', { action: 'a2a_user.state ' }], ['a command that starts with one', { action: 'a2a_user. state' }], ['a command too long', { action: `a2a_user.${'a'.repeat(33)}` }],
    ['a target with markup', { target: '<b>x</b>' }], ['a target that is not text', { target: 7 }], ['a target that is too long', { target: 'a'.repeat(121) }],
    ['no digest', { argsDigest: undefined }], ['a digest that is not hex', { argsDigest: 'zz'.repeat(16) }], ['a digest of the wrong length', { argsDigest: 'ab' }], ['a digest that is not text', { argsDigest: 7 }],
  ])('shows nothing for a row with %s', (_name, over) => { expect(projectAssistantCall({ ...call, ...over } as never, 'team-a')).toBeUndefined() })
})

describe('the audit reader\'s match', () => {
  const dir = (): string => { const path = mkdtempSync(join(tmpdir(), 'assistant-calls-')); mkdirSync(path, { recursive: true }); return join(path, 'audit.jsonl') }
  const fill = (path: string, count: number): void => {
    const owner = new OwnerDelegates(join(path, '..', 'delegates.json'), path)
    for (let i = 0; i < count; i++) owner.audit({ id: null, name: i % 3 === 0 ? ASSISTANT_AUDIT_NAME : 'someone' }, { method: 'TOOL', url: ASSISTANT_AUDIT_PATH }, { caller: `a2a_user:team-a:session-${String(i)}`, action: 'a2a_user.teams', target: '', argsDigest: DIGEST })
  }
  it('keeps only the rows it accepts, and the limit counts the rows kept', () => {
    const path = dir(); fill(path, 12)
    const rows = readOwnerDelegateAudit(path, { limit: 3, match: row => row.name === ASSISTANT_AUDIT_NAME })
    expect(rows.map(row => row.caller)).toEqual(['a2a_user:team-a:session-9', 'a2a_user:team-a:session-6', 'a2a_user:team-a:session-3'])
    expect(readOwnerDelegateAudit(path, { match: row => row.name === ASSISTANT_AUDIT_NAME })).toHaveLength(4)
  })
  it('reads every row when there is no match, as before', () => {
    const path = dir(); fill(path, 5)
    expect(readOwnerDelegateAudit(path, { limit: 50 })).toHaveLength(5)
  })
  it('drops a row for which the match throws, and keeps reading', () => {
    const path = dir(); fill(path, 6)
    appendFileSync(path, '\n')
    const rows = readOwnerDelegateAudit(path, { match: row => { if (row.caller === 'a2a_user:team-a:session-2') throw new Error('boom'); return true } })
    expect(rows).toHaveLength(5)
    expect(rows.map(row => row.caller)).not.toContain('a2a_user:team-a:session-2')
  })
  it('treats a match that answers something other than true as a no', () => {
    const path = dir(); fill(path, 3)
    expect(readOwnerDelegateAudit(path, { match: (() => 1) as never })).toEqual([])
    writeFileSync(path, '')
    expect(readOwnerDelegateAudit(path, { match: () => true })).toEqual([])
  })
})
