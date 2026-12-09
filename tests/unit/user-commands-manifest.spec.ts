// @vitest-environment node
/** #931 R2a: every `a2a-net user` command is filed in the manifest, and nothing unfiled is ever allowed. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { USER_COMMAND_SPECS, userCommandCategory } from '../../src/user-commands-manifest.ts'

const SOURCE = readFileSync(join(import.meta.dirname, '../../cli/a2a.mjs'), 'utf8')

/** From a top-level function's first line to the line before the next one. */
function body(name: string): string {
  const from = SOURCE.indexOf(`\nasync function ${name}(`)
  expect(from, name).toBeGreaterThan(0)
  const to = SOURCE.indexOf('\nasync function ', from + 1)
  return SOURCE.slice(from, to < 0 ? SOURCE.length : to)
}

const verbs = (text: string, variable: string): string[] => [...text.matchAll(new RegExp(`\\b${variable} (?:===|!==) '([a-z][a-z-]*)'`, 'g'))].map(m => m[1]!)

/** The commands cli/a2a.mjs dispatches under `a2a user`, read from its own comparisons. */
function cliCommands(source: { user: string; node: string; builder: string }): string[] {
  const found = new Set<string>()
  // `cmdUser` may be split by helpers declared as top-level functions: take each `if (sub === …)` block up to the next one.
  const starts = [...source.user.matchAll(/^ {2}if \(sub === '([a-z-]+)'/gm)]
  const blocks = new Map<string, string>()
  starts.forEach((m, i) => blocks.set(m[1]!, (blocks.get(m[1]!) ?? '') + source.user.slice(m.index, starts[i + 1]?.index ?? source.user.length)))
  for (const [sub, text] of blocks) {
    if (sub === 'node') verbs(source.node, 'op').forEach(op => found.add(`node ${op}`))
    else if (sub === 'builder') verbs(source.builder, 'op').forEach(op => found.add(`builder ${op}`))
    else if (sub === 'request') { found.add('request'); if (/words\[0\] === 'status'/.test(text)) found.add('request status') }
    else if (sub === 'session') {
      for (const op of verbs(text, 'op')) {
        if (op === 'release') verbs(text, 'sub2').forEach(verb => found.add(`session release ${verb}`))
        else found.add(`session ${op}`)
      }
    } else {
      const ops = verbs(text, 'op')
      if (ops.length === 0) found.add(sub)
      else ops.forEach(op => found.add(`${sub} ${op}`))
    }
  }
  return [...found].sort()
}

const real = (): { user: string; node: string; builder: string } => {
  const from = SOURCE.indexOf('\nasync function cmdUser()')
  const to = SOURCE.indexOf('\nasync function cmdSuperagent(')
  expect(from).toBeGreaterThan(0)
  expect(to).toBeGreaterThan(from)
  return { user: SOURCE.slice(from, to), node: body('cmdUserNode'), builder: body('cmdUserBuilder') }
}

describe('user command manifest (#931 R2a)', () => {
  it('files exactly the commands the CLI takes', () => {
    const listed = USER_COMMAND_SPECS.filter(spec => spec.cliCommand !== null).map(spec => spec.cliCommand!).sort()
    expect(cliCommands(real())).toEqual(listed)
  })

  it('would notice a new command at every level', () => {
    const base = real()
    const grown = {
      user: base.user.replace("\n  if (sub === 'teams')", "\n  if (sub === 'brand-new') { return }\n  if (sub === 'teams')").replace("if (op === 'stop') {", "if (op === 'freeze') {}\n    if (op === 'stop') {").replace("if (sub2 === 'list') {", "if (sub2 === 'purge') {}\n      if (sub2 === 'list') {"),
      node: base.node + "\n  if (op === 'wipe') {}",
      builder: base.builder + "\n  if (op === 'clone') {}",
    }
    const added = cliCommands(grown).filter(command => !cliCommands(base).includes(command))
    expect(added).toEqual(expect.arrayContaining(['brand-new', 'builder clone', 'node wipe']))
    expect(added.some(command => command.endsWith(' freeze'))).toBe(true)
    expect(added).toContain('session release purge')
    for (const command of added) expect(userCommandCategory(command), command).toBe('admin-forbidden')
  })

  it('names each command once, and a command with no team binding is never allowed', () => {
    const names = USER_COMMAND_SPECS.map(spec => spec.command)
    expect(new Set(names).size).toBe(names.length)
    for (const spec of USER_COMMAND_SPECS) {
      if (!spec.teamScoped) expect(spec.category, spec.command).toBe('admin-forbidden')
      expect(spec.cliCommand === null, spec.command).toBe(spec.toolOnly === true)
    }
  })

  it('what a team may ever allow is this list and no more', () => {
    const open = USER_COMMAND_SPECS.filter(spec => spec.category !== 'admin-forbidden').map(spec => `${spec.command}:${spec.category}`)
    expect(open).toEqual(['teams:read', 'state:read', 'decisions:read', 'decide:decide', 'request status:read', 'request:ticket', 'answer:ticket', 'sessions:read', 'session read:read', 'session prompt:session', 'api:api', 'help:read', 'context:read'])
    expect(userCommandCategory('anything else')).toBe('admin-forbidden')
    expect(userCommandCategory('')).toBe('admin-forbidden')
  })
})
